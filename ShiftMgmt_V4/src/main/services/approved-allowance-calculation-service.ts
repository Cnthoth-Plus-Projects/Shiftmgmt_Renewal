import { employeeMonth, retirementForWork, validPayoutDate, regularPayday } from "../../shared/domain/allowance-payout";
import { listStoredEmployees } from "./employee-storage-service";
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

export const approvalsInProgress = new Set<string>();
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

// A later early payment must never rename an older regular proposal on reprint.
const withSettledPayouts = (records: AllowanceCalculationResultRecord[]) => {
  const database = getSqliteDatabase();
  if (!database || !isSqliteStorageReady() ||
      !records.some(row => row.status === "proposal-approved" && row.earlyPayoutDate)) return records;
  const saved = database.prepare(`
    SELECT json_extract(line.value, '$.calculationId') AS id
    FROM allowance_proposal_approvals AS p,
      json_each(p.preview_snapshot_json, '$.rows') AS line
    WHERE instr(p.preview_snapshot_json, '"supplemental"') > 0
      AND json_extract(line.value, '$.supplemental') = 1
  `).all();
  const ids = new Set(saved.map(row => row.id));
  return records.map(row => ids.has(row.id) ? { ...row, supplemental: true } : row);
};

export const listAllowanceCalculationHistory = (): AllowanceCalculationResultRecord[] =>
  withSettledPayouts(listStoredCalculationRecords()).sort(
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
  supplemental?: boolean;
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
    if (input.supplemental) target.supplemental = true;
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
  const storedResults = withSettledPayouts(listStoredCalculationRecords());
  const resultsByApprovalId = new Map(
    storedResults.map((record) => [record.snapshot.performanceApprovalId, record] as const)
  );

  const employees = new Map(listStoredEmployees({ includeDeleted: true }).map(e => [e.employeeCode.trim(), e]));
  const previouslyAdvanced = new Set(storedResults
    .filter(row => row.status === "proposal-approved" && row.earlyPayoutDate)
    .map(employeeMonth));
  return listLatestApprovedPerformanceApprovalsByLogicalKey()
    .flatMap((approval) => {
      const snapshot = parsePerformanceApprovalSnapshot(approval.snapshotJson);

      if (!snapshot?.entry || isNonPayablePerformanceEntry(snapshot.entry)) {
        return [];
      }

      const record = resultsByApprovalId.get(approval.id);
      if (!record) return [];
      const retirementDue = retirementForWork(employees.get(record.employeeCode.trim()), record.workDate);
      const supplemental = record.status !== "proposal-approved" && !record.earlyPayoutDate && previouslyAdvanced.has(employeeMonth(record));
      return [{ ...record, ...(retirementDue ? { retirementDue } : {}), ...(supplemental ? { supplemental } : {}) }];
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
  const failure = (message: string, errorCode = "ALLOWANCE_EARLY_PAYOUT_CONFLICT") =>
    ({ ok: false as const, errorCode, message });
  const date = typeof input.earlyPayoutDate === "string" ? input.earlyPayoutDate.trim() : null;
  if (input.earlyPayoutDate != null && (!date || !validPayoutDate(date))) {
    return failure("달력에서 올바른 지급일을 선택하세요.", "ALLOWANCE_EARLY_PAYOUT_DATE_INVALID");
  }
  const targets = input.targets;
  if (targets !== undefined && (!Array.isArray(targets) || !targets.length || targets.some(t => !t?.id) || targets[0]?.id !== input.calculationId ||
      new Set(targets.map(t => t?.id)).size !== targets.length)) {
    return failure("대상 목록이 올바르지 않습니다. 다시 조회하세요.");
  }
  const latest = new Map(listApprovedAllowanceCalculationResults().map(row => [row.id, row]));
  const ids = targets?.map(t => t.id) ?? [input.calculationId];
  const rows: AllowanceCalculationResultRecord[] = [];
  for (const [i, id] of ids.entries()) {
    const row = latest.get(id);
    if (!row) return failure("최신 산출 내역에서 대상을 찾을 수 없습니다.", "ALLOWANCE_CALCULATION_NOT_FOUND");
    if (row.status === "proposal-approved" || approvalsInProgress.has(id)) {
      return failure("품의 중이거나 마감된 건은 지급일을 변경할 수 없습니다.");
    }
    const expected = targets?.[i];
    if (expected && (row.status !== "approved" || row.signature !== expected.signature ||
        row.earlyPayoutDate !== expected.earlyPayoutDate || expected.status !== row.status)) {
      return failure("조정 중 수당 상태나 지급일이 바뀌었습니다. 새로 조회해 주세요.");
    }
    if (targets && employeeMonth(row) !== employeeMonth(rows[0] ?? row)) {
      return failure("한 직원의 같은 근무월만 일괄 조정할 수 있습니다.");
    }
    if (date && (date.slice(0, 7) < row.workDate.slice(0, 7) || date >= regularPayday(row.workDate))) {
      return failure("근무월 1일부터 다음 달 24일까지 선택하세요. 정규 급여일로 돌리려면 지정 해제를 누르세요.", "ALLOWANCE_EARLY_PAYOUT_DATE_INVALID");
    }
    rows.push(row);
  }
  if (targets) {
    const key = employeeMonth(rows[0]);
    const selected = new Set(ids);
    for (const row of latest.values()) {
      if (row.status === "approved" && employeeMonth(row) === key && !selected.has(row.id)) {
        return failure("같은 직원의 승인 내역이 바뀌었습니다. 다시 조회한 뒤 일괄 조정하세요.");
      }
    }
  }
  const database = getSqliteDatabase();
  if (database && isSqliteStorageReady()) {
    database.exec("SAVEPOINT adjust_payout");
    try {
      const update = database.prepare(`UPDATE allowance_calculations SET early_payout_date = ?
        WHERE id = ? AND signature = ? AND status = ? AND early_payout_date IS ?`);
      for (const row of rows) {
        const result = update.run(date, row.id, row.signature, row.status, row.earlyPayoutDate ?? null);
        if (Number(result.changes) !== 1) throw new Error("수당 상태가 변경되었습니다.");
      }
      database.exec("RELEASE adjust_payout");
    } catch {
      database.exec("ROLLBACK TO adjust_payout; RELEASE adjust_payout");
      return failure("지급일을 변경하지 못해 모두 취소했습니다. 새로 조회하세요.");
    }
  } else {
    const selected = new Set(ids);
    for (const row of calculationResultsStore) if (selected.has(row.id)) row.earlyPayoutDate = date ?? undefined;
  }
  return { ok: true, data: { ...rows[0], earlyPayoutDate: date ?? undefined } };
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
