import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type {
  AllowanceApprovedCalculationInput,
  AllowanceEarlyPayoutInput,
  BridgeResult
} from "../../shared/bridge/contracts";
import {
  createAllowanceCalculationSignature,
  createAllowanceCalculationSnapshot,
  getAllowanceRateCoverageError,
  type AllowanceCalculationResultRecord,
  type AllowanceRateTable
} from "../../shared/domain/allowance-service";
import type { AllowanceCalculationStatus } from "../../shared/domain/allowance-workflow";
import { normalizeEmployeeRank } from "../../shared/domain/employee-rank";
import {
  buildAllowanceRateTable,
  resolveAllowanceRateCategoryCode,
  resolveAllowanceRateCategoryLabel
} from "../../shared/domain/allowance-rate-matrix";
import { selectApplicableAllowanceRateVersion } from "../../shared/domain/allowance-rate-service";
import type { AllowanceRateVersion, WorkType } from "../../shared/domain/model";
import {
  getNonPayablePerformanceReasonText,
  isNonPayablePerformanceEntry,
  isPayablePerformanceEntry
} from "../../shared/domain/performance-file";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import {
  getLatestPerformanceApprovalByEntryId,
  listLatestApprovedPerformanceApprovalsByLogicalKey
} from "./performance-approval-service";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import {
  listStoredAllowanceRateVersions,
  listStoredHolidayCalendars
} from "./operations-storage-service";
import { getSqliteDatabase, isSqliteStorageReady } from "./sqlite-storage-service";

const calculationResultsStore: AllowanceCalculationResultRecord[] = [];

const isAllowanceCalculationStatus = (value: unknown): value is AllowanceCalculationStatus =>
  value === "pending" ||
  value === "approved" ||
  value === "rejected" ||
  value === "proposal-approved";

const toCalculationResultRecord = (
  row: Record<string, unknown>,
  itemRows?: Array<Record<string, unknown>>
): AllowanceCalculationResultRecord => {
  const parsedSnapshot = JSON.parse(String(row.snapshot_json));

  if (itemRows && itemRows.length > 0) {
    parsedSnapshot.lines = itemRows.map((itemRow) => ({
      allowanceCode: String(itemRow.allowance_code),
      workMinutes: Number(itemRow.work_minutes),
      multiplier: Number(itemRow.multiplier),
      amount: Number(itemRow.amount)
    }));
  }

  if (typeof parsedSnapshot.businessCategoryCode !== "string") {
    const fallbackCategoryCode =
      Number(parsedSnapshot.breakdown?.substituteMinutes ?? 0) > 0
        ? "weekday-substitute"
        : Number(parsedSnapshot.breakdown?.holidayMinutes ?? 0) > 0
          ? "legal-holiday"
          : "weekday-overtime";
    parsedSnapshot.businessCategoryCode = fallbackCategoryCode;
  }

  if (typeof parsedSnapshot.businessCategoryLabel !== "string") {
    parsedSnapshot.businessCategoryLabel = resolveAllowanceRateCategoryLabel(
      parsedSnapshot.businessCategoryCode
    );
  }

  return {
    id: String(row.id),
    fileId: String(row.file_id),
    fileName: String(row.file_name),
    entryId: String(row.performance_entry_id ?? ""),
    employeeCode: String(row.employee_code ?? ""),
    employeeName: String(row.employee_name),
    employeeRank: normalizeEmployeeRank(
      row.employee_rank ? String(row.employee_rank) : undefined
    ),
    siteName: String(row.site_name ?? ""),
    workDate: String(row.work_date),
    workType: String(row.work_type ?? "overtime") as WorkType,
    hourlyRate: Number(row.hourly_rate ?? 0),
    rateVersionId: String(row.rate_version_id),
    rateVersionLabel: String(row.rate_version_label),
    status: isAllowanceCalculationStatus(row.status) ? row.status : "pending",
    earlyPayoutDate:
      typeof row.early_payout_date === "string" && row.early_payout_date.length > 0
        ? String(row.early_payout_date)
        : undefined,
    signature: String(row.signature),
    snapshot: parsedSnapshot
  };
};

// 현재 활성 표시에 끌려가지 않고 근무일에 유효했던 기간의 요율만 사용한다.
export const selectRateVersionForWorkDate = (
  versions: AllowanceRateVersion[],
  workDate: string
): AllowanceRateVersion | null => {
  return selectApplicableAllowanceRateVersion({targetDate: workDate, versions});
};

const toRateTable = (workDate: string): {
  versionId: string;
  versionLabel: string;
  rateTable: AllowanceRateTable;
} | null => {
  const version = selectRateVersionForWorkDate(listStoredAllowanceRateVersions(), workDate);

  if (!version) {
    return null;
  }

  return {
    versionId: version.id,
    versionLabel: version.versionLabel,
    rateTable: buildAllowanceRateTable(version)
  };
};

const resolveHolidayCalendarContext = (workDate: string) => {
  const year = Number(workDate.slice(0, 4));
  const calendar = listStoredHolidayCalendars(year)[0] ?? null;
  const isHoliday = calendar?.items.some((item) => item.holidayDate === workDate) ?? false;

  return {
    holidayCalendarId: calendar?.id ?? `holiday-calendar-${year}`,
    isHoliday
  };
};

const resolveRawCategory = (workType: WorkType) => {
  if (workType === "holiday") {
    return "법정휴일근무";
  }

  if (workType === "substitute") {
    return "대체근무";
  }

  return "연장근무";
};

const prepareCalculationItemsQuery = (database: DatabaseSync) => database.prepare(`
  SELECT allowance_code, work_minutes, multiplier, amount
  FROM allowance_calculation_items
  WHERE calculation_id = ?
  ORDER BY allowance_code ASC
`);

const listStoredCalculationRecords = (): AllowanceCalculationResultRecord[] => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    const rows = database.prepare(`
      SELECT *
      FROM allowance_calculations
      ORDER BY created_at DESC
    `).all() as Array<Record<string, unknown>>;

    const queryItems = prepareCalculationItemsQuery(database);
    return rows.map((row) => toCalculationResultRecord(row, queryItems.all(String(row.id))));
  }

  return [...calculationResultsStore];
};

export const listAllowanceCalculationHistory = (): AllowanceCalculationResultRecord[] =>
  listStoredCalculationRecords().sort(
    (left, right) =>
      right.snapshot.createdAt.localeCompare(left.snapshot.createdAt) ||
      right.workDate.localeCompare(left.workDate) ||
      left.siteName.localeCompare(right.siteName, "ko") ||
      left.employeeName.localeCompare(right.employeeName, "ko")
  );

export const getLatestAllowanceCalculationByApprovalId = (
  approvalId: string
): AllowanceCalculationResultRecord | null => {
  const database = getSqliteDatabase();
  if (database && isSqliteStorageReady()) {
    const row = database.prepare(`
      SELECT *
      FROM allowance_calculations
      WHERE performance_approval_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(approvalId);

    return row
      ? toCalculationResultRecord(row, prepareCalculationItemsQuery(database).all(String(row.id)))
      : null;
  }

  return calculationResultsStore.find(
    (record) => record.snapshot.performanceApprovalId === approvalId
  ) ?? null;
};

export const getAllowanceCalculationById = (
  calculationId: string
): AllowanceCalculationResultRecord | null =>
  listStoredCalculationRecords().find((record) => record.id === calculationId) ?? null;

export const listAllowanceCalculationsByIds = (
  calculationIds: string[]
): AllowanceCalculationResultRecord[] => {
  const calculationIdSet = new Set(calculationIds);

  return listStoredCalculationRecords().filter((record) => calculationIdSet.has(record.id));
};

export const deleteAllowanceCalculationByApprovalId = (approvalId: string) => {
  const database = getSqliteDatabase();
  const existing = getLatestAllowanceCalculationByApprovalId(approvalId);

  if (!existing) {
    return;
  }

  if (database && isSqliteStorageReady()) {
    database.prepare(`
      DELETE FROM allowance_calculation_items
      WHERE calculation_id IN (SELECT id FROM allowance_calculations WHERE performance_approval_id = ?)
    `).run(approvalId);
    database.prepare(`
      DELETE FROM allowance_calculations
      WHERE performance_approval_id = ?
    `).run(approvalId);
    return;
  }

  const index = calculationResultsStore.findIndex((record) => record.id === existing.id);

  if (index >= 0) {
    calculationResultsStore.splice(index, 1);
  }
};

export const updateAllowanceCalculationStatus = (input: {
  calculationId: string;
  status: AllowanceCalculationStatus;
}) => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    database.prepare(`
      UPDATE allowance_calculations
      SET status = ?
      WHERE id = ?
    `).run(input.status, input.calculationId);
    return;
  }

  const target = calculationResultsStore.find((record) => record.id === input.calculationId);

  if (target) {
    target.status = input.status;
  }
};

export const runApprovedAllowanceCalculationForApproval = async (
  latestApproval: {
    id: string;
    fileId: string;
    decision: string;
    processedAt: string;
    processedBy: string;
    snapshotJson?: string;
  }
): Promise<BridgeResult<AllowanceCalculationResultRecord>> => {
  if (latestApproval.decision !== "approved") {
    return {
      ok: false,
      errorCode: "ALLOWANCE_APPROVAL_REQUIRED",
      message: "승인 완료된 실적 행만 계산할 수 있습니다."
    };
  }

  const existingRecord = getLatestAllowanceCalculationByApprovalId(latestApproval.id);

  if (existingRecord) {
    return {
      ok: true,
      data: existingRecord
    };
  }

  const approvalSnapshot = parsePerformanceApprovalSnapshot(latestApproval.snapshotJson);
  const approvedEntry = approvalSnapshot?.entry;

  if (!approvalSnapshot || !approvedEntry) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_APPROVAL_SNAPSHOT_REQUIRED",
      message: "승인 시점 스냅샷이 없어 계산 기준을 복원할 수 없습니다."
    };
  }

  if (isNonPayablePerformanceEntry(approvedEntry)) {
    const reasonText =
      getNonPayablePerformanceReasonText(approvedEntry) ?? "수당 미지급 대상 실적입니다.";

    return {
      ok: false,
      errorCode: "ALLOWANCE_EXCLUDED_ENTRY",
      message: reasonText
    };
  }

  if (isLegacyUnknownCode(approvedEntry.employeeCode)) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_EXCLUDED_ENTRY",
      message:
        "실제 사번이 연결되지 않은 과거 임시 번호(LEGACY-UNKNOWN-...) 실적은 새 수당 계산을 생성할 수 없습니다. 관리 > 과거 사번 연결에서 실제 사번을 연결한 뒤 다시 시도해 주세요."
    };
  }

  if (!approvedEntry.startTime || !approvedEntry.endTime) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_WORK_TIME_REQUIRED",
      message: "근무 시작/종료 시간이 없어 수당 계산을 진행할 수 없습니다."
    };
  }

  const selectedRate = toRateTable(approvedEntry.workDate);
  const holidayContext = resolveHolidayCalendarContext(approvedEntry.workDate);

  if (!selectedRate) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_RATE_NOT_FOUND",
      message: "해당 날짜에 사용할 수당 요율 버전을 찾을 수 없습니다."
    };
  }

  if (!approvedEntry.hourlyRate || approvedEntry.hourlyRate <= 0) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_HOURLY_RATE_REQUIRED",
      message: "적용 시급이 없어 수당 계산을 진행할 수 없습니다."
    };
  }

  const allowanceCategoryCode = resolveAllowanceRateCategoryCode({
    rawCategory: resolveRawCategory(approvedEntry.workType),
    isHoliday: holidayContext.isHoliday,
    workType: approvedEntry.workType
  });
  const snapshot = createAllowanceCalculationSnapshot({
    calculationId: randomUUID(),
    performanceApprovalId: latestApproval.id,
    calculationVersion: 1,
    createdAt: new Date().toISOString(),
    approvedSnapshot: {
      performanceFileId: approvalSnapshot.fileId,
      performanceEntryId: approvedEntry.id,
      approvalStatus: "approved",
      approvedAt: latestApproval.processedAt,
      approvedBy: latestApproval.processedBy,
      holidayCalendarId: holidayContext.holidayCalendarId,
      allowanceRateVersionId: selectedRate.versionId,
      sourceFileChecksum: approvalSnapshot.duplicateKey
    },
    workDate: approvedEntry.workDate,
    timeRange: {
      startTime: approvedEntry.startTime,
      endTime: approvedEntry.endTime,
      breakMinutes: approvedEntry.breakMinutes
    },
    hourlyRate: approvedEntry.hourlyRate,
    isHoliday: holidayContext.isHoliday,
    workType: approvedEntry.workType,
    allowanceCategoryCode,
    rateTable: selectedRate.rateTable
  });
  const signature = createAllowanceCalculationSignature(snapshot);
  const coverageError = getAllowanceRateCoverageError(snapshot, selectedRate.rateTable);
  if (coverageError) return { ok: false, ...coverageError };
  if (snapshot.breakdown.totalWorkMinutes > 0 && snapshot.totalAllowanceAmount <= 0) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_RATE_ZERO_AMOUNT",
      message: "실제 근무시간에 적용할 요율이 모두 0입니다. 요율 관리에서 해당 근무일의 연장·야간 배율을 확인한 뒤 다시 승인해 주세요."
    };
  }
  const database = getSqliteDatabase();
  const record: AllowanceCalculationResultRecord = {
    id: snapshot.id,
    fileId: approvalSnapshot.fileId,
    fileName: approvalSnapshot.fileName,
    entryId: approvedEntry.id,
    employeeCode: approvedEntry.employeeCode,
    employeeName: approvedEntry.employeeName,
    employeeRank: approvedEntry.employeeRank,
    siteName: approvedEntry.siteName,
    workDate: approvedEntry.workDate,
    workType: approvedEntry.workType,
    hourlyRate: approvedEntry.hourlyRate,
    rateVersionId: selectedRate.versionId,
    rateVersionLabel: selectedRate.versionLabel,
    status: "pending",
    earlyPayoutDate: undefined,
    signature,
    snapshot
  };

  if (database && isSqliteStorageReady()) {
    database.prepare(`
      INSERT INTO allowance_calculations (
        id,
        performance_approval_id,
        performance_entry_id,
        calculation_version,
        status,
        file_id,
        file_name,
        site_name,
        employee_code,
        employee_name,
        employee_rank,
        work_date,
        work_type,
        hourly_rate,
        rate_version_id,
        rate_version_label,
        total_work_minutes,
        base_work_minutes,
        overtime_minutes,
        night_minutes,
        holiday_minutes,
        substitute_minutes,
        total_allowance_amount,
        early_payout_date,
        signature,
        snapshot_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      snapshot.performanceApprovalId,
      record.entryId,
      snapshot.calculationVersion,
      record.status,
      record.fileId,
      record.fileName,
      record.siteName,
      record.employeeCode,
      record.employeeName,
      record.employeeRank ?? null,
      record.workDate,
      record.workType,
      record.hourlyRate,
      record.rateVersionId,
      record.rateVersionLabel,
      snapshot.breakdown.totalWorkMinutes,
      snapshot.breakdown.baseWorkMinutes,
      snapshot.breakdown.overtimeMinutes,
      snapshot.breakdown.nightMinutes,
      snapshot.breakdown.holidayMinutes,
      snapshot.breakdown.substituteMinutes,
      snapshot.totalAllowanceAmount,
      record.earlyPayoutDate ?? null,
      record.signature,
      JSON.stringify(record.snapshot),
      record.snapshot.createdAt
    );

    const insertItem = database.prepare(`
      INSERT INTO allowance_calculation_items (
        id,
        calculation_id,
        allowance_code,
        work_minutes,
        multiplier,
        amount,
        detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    record.snapshot.lines.forEach((line) => {
      insertItem.run(
        randomUUID(),
        record.id,
        line.allowanceCode,
        line.workMinutes,
        line.multiplier,
        line.amount,
        JSON.stringify({
          fileId: record.fileId,
          rateVersionId: record.rateVersionId,
          entryId: record.entryId
        })
      );
    });

    return {
      ok: true,
      data: record
    };
  }

  calculationResultsStore.unshift(record);

  return {
    ok: true,
    data: record
  };
};

export const runApprovedAllowanceCalculation = async (
  input: AllowanceApprovedCalculationInput
): Promise<BridgeResult<AllowanceCalculationResultRecord>> => {
  const entryId = typeof input === "string" ? input : input.entryId;
  const latestApproval = getLatestPerformanceApprovalByEntryId(entryId);

  if (!latestApproval || latestApproval.decision !== "approved") {
    return {
      ok: false,
      errorCode: "ALLOWANCE_APPROVAL_REQUIRED",
      message: "승인 완료된 실적 행만 계산할 수 있습니다."
    };
  }

  return runApprovedAllowanceCalculationForApproval(latestApproval);
};

export const listApprovedAllowanceCalculationResults = (): AllowanceCalculationResultRecord[] => {
  const storedResults = listStoredCalculationRecords();
  const resultsByApprovalId = new Map(
    storedResults.map((record) => [record.snapshot.performanceApprovalId, record] as const)
  );

  return listLatestApprovedPerformanceApprovalsByLogicalKey()
    .flatMap((approval) => {
      const snapshot = parsePerformanceApprovalSnapshot(approval.snapshotJson);

      if (!snapshot?.entry || isNonPayablePerformanceEntry(snapshot.entry)) {
        return [];
      }

      const record = resultsByApprovalId.get(approval.id);
      return record ? [record] : [];
    })
    .sort(
      (left, right) =>
        right.workDate.localeCompare(left.workDate) ||
        left.siteName.localeCompare(right.siteName, "ko") ||
        left.employeeName.localeCompare(right.employeeName, "ko")
    );
};

export const setAllowanceCalculationEarlyPayout = (
  input: AllowanceEarlyPayoutInput
): BridgeResult<AllowanceCalculationResultRecord> => {
  const normalizedDate =
    typeof input.earlyPayoutDate === "string" && input.earlyPayoutDate.trim().length > 0
      ? input.earlyPayoutDate.trim()
      : null;

  if (normalizedDate && !/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_EARLY_PAYOUT_DATE_INVALID",
      message: "선지급 날짜 형식이 올바르지 않습니다."
    };
  }

  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    const existingRow = database.prepare(`
      SELECT *
      FROM allowance_calculations
      WHERE id = ?
    `).get(input.calculationId) as Record<string, unknown> | undefined;

    if (!existingRow) {
      return {
        ok: false,
        errorCode: "ALLOWANCE_CALCULATION_NOT_FOUND",
        message: "선지급 상태를 갱신할 수당 산출 결과를 찾을 수 없습니다."
      };
    }

    database.prepare(`
      UPDATE allowance_calculations
      SET early_payout_date = ?
      WHERE id = ?
    `).run(normalizedDate, input.calculationId);

    const updatedRow = database.prepare(`
      SELECT *
      FROM allowance_calculations
      WHERE id = ?
    `).get(input.calculationId) as Record<string, unknown>;
    const itemRows = database.prepare(`
      SELECT *
      FROM allowance_calculation_items
      WHERE calculation_id = ?
      ORDER BY allowance_code ASC
    `).all(input.calculationId) as Array<Record<string, unknown>>;

    return {
      ok: true,
      data: toCalculationResultRecord(updatedRow, itemRows)
    };
  }

  const target = calculationResultsStore.find((record) => record.id === input.calculationId);

  if (!target) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_CALCULATION_NOT_FOUND",
      message: "선지급 상태를 갱신할 수당 산출 결과를 찾을 수 없습니다."
    };
  }

  target.earlyPayoutDate = normalizedDate ?? undefined;

  return {
    ok: true,
    data: { ...target }
  };
};

export const listApprovedAllowanceTargets = () => {
  const calculatedApprovalIds = new Set(
    listStoredCalculationRecords().map((record) => record.snapshot.performanceApprovalId)
  );

  return listLatestApprovedPerformanceApprovalsByLogicalKey()
    .filter((approval) => !calculatedApprovalIds.has(approval.id))
    .flatMap((approval) => {
      const snapshot = parsePerformanceApprovalSnapshot(approval.snapshotJson);
      return snapshot?.entry && isPayablePerformanceEntry(snapshot.entry)
        ? [snapshot.entry]
        : [];
    })
    .sort(
      (left, right) =>
        left.workDate.localeCompare(right.workDate) ||
        left.siteName.localeCompare(right.siteName, "ko") ||
        left.employeeName.localeCompare(right.employeeName, "ko")
    );
};

export const resetApprovedAllowanceCalculationStateForTest = () => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    database.exec("DELETE FROM allowance_calculation_items;");
    database.exec("DELETE FROM allowance_calculations;");
  }

  calculationResultsStore.length = 0;
};
