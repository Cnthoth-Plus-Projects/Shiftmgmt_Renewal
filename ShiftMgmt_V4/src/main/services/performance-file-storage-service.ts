import { parsePolicyApplicationSnapshot } from "../../shared/domain/policy-history";
import type { ReturnedRoster } from "../../shared/domain/performance-distribution";
import path from "node:path";

import type {
  PerformanceAlert,
  PerformanceEntryRecord,
  PerformanceFileDetail,
  PerformanceFileMetadataRecord,
  PerformanceQueueItem
} from "../../shared/domain/performance-file";
import { normalizeEmployeeRank } from "../../shared/domain/employee-rank";
import { isPayablePerformanceEntry } from "../../shared/domain/performance-file";
import {
  getLatestPerformanceApprovalByFileId,
  getLatestPerformanceApprovalByEntryId,
  getPerformanceApprovalHistoryByFileId
} from "./performance-approval-service";
import { getSqliteDatabase, isSqliteStorageReady } from "./sqlite-storage-service";
import { hasPreservedLegacyIdentityFile } from "./legacy-identity-service";
import { RESTORED_PENDING_FILE_IDS_SETTING_KEY } from "./app-settings-storage-service";

const hasSavedCalculation = (approvalId: string) => Boolean(
  getSqliteDatabase()?.prepare(
    "SELECT 1 FROM allowance_calculations WHERE performance_approval_id = ? LIMIT 1"
  ).get(approvalId)
);

export const countApprovalBackedPerformanceEntries = (entries: readonly PerformanceEntryRecord[]) =>
  entries.filter(entry => {
    if (!isPayablePerformanceEntry(entry)) return false;
    const approval = getLatestPerformanceApprovalByEntryId(entry.id);
    return approval?.decision === "approved" && approval.fileId === entry.performanceFileId && hasSavedCalculation(approval.id);
  }).length;

export type StoredPerformanceFileReference = Pick<
  PerformanceFileDetail,
  "id" | "scheduleKey" | "directoryType" | "status"
>;

interface PerformanceFileDetailListFilter {
  directoryTypes?: PerformanceFileDetail["directoryType"][];
  scheduleMonth?: string;
  statuses?: PerformanceFileDetail["status"][];
}

interface PerformanceFileDetailReadOptions {
  resolveApprovalFields?: boolean;
  resolveEntryApprovalStatus?: boolean;
}

const toQueueItem = (detail: PerformanceFileDetail): PerformanceQueueItem => ({
  id: detail.id,
  fileName: detail.fileName,
  templateKind: detail.templateKind,
  status: detail.status,
  receivedAt: detail.receivedAt,
  fileSize: detail.fileSize,
  scheduleMonth: detail.scheduleMonth ?? "",
  siteName: detail.siteName ?? "",
  entryCount: detail.entryCount ?? 0,
  approvedEntryCount: detail.approvedEntryCount ?? 0,
  warningCount: detail.warningCount ?? 0,
  detailLabel: `${detail.scheduleMonth || "-"} / ${detail.siteName || "근무지 미확인"}`
});

const createProtectedSourceSignature = (
  detail: Pick<
    PerformanceFileDetail,
    | "templateKind"
    | "templateVariant"
    | "scheduleMonth"
    | "siteName"
    | "sheetName"
    | "rowCount"
    | "columnCount"
    | "fileSize"
    | "modifiedTimeMs"
    | "previewRows"
    | "entries"
  >
) =>
  JSON.stringify({
    templateKind: detail.templateKind,
    templateVariant: detail.templateVariant,
    scheduleMonth: detail.scheduleMonth,
    siteName: detail.siteName,
    sheetName: detail.sheetName,
    rowCount: detail.rowCount,
    columnCount: detail.columnCount,
    fileSize: detail.fileSize,
    modifiedTimeMs: detail.modifiedTimeMs,
    previewRows: detail.previewRows.map((row) =>
      Object.fromEntries(
        Object.entries(row).sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      )
    ),
    entries: [...detail.entries]
      .map((entry) => ({
        id: entry.id,
        logicalKey: entry.logicalKey,
        employeeCode: entry.employeeCode,
        employeeName: entry.employeeName,
        workDate: entry.workDate,
        workType: entry.workType,
        section: entry.section,
        dutyCode: entry.dutyCode,
        startTime: entry.startTime,
        endTime: entry.endTime,
        breakMinutes: entry.breakMinutes,
        totalWorkMinutes: entry.totalWorkMinutes,
        baseWorkMinutes: entry.baseWorkMinutes,
        overtimeMinutes: entry.overtimeMinutes,
        nightMinutes: entry.nightMinutes,
        reason: entry.reason,
        evidence: entry.evidence,
        teamLabel: entry.teamLabel,
        sortOrder: entry.sortOrder,
        isPoolWorker: Boolean(entry.isPoolWorker),
        alerts: entry.alerts.map((alert) => alert.message)
      }))
      .sort((left, right) => left.logicalKey.localeCompare(right.logicalKey))
  });

const parseAlerts = (value: unknown): PerformanceAlert[] => {
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }

  try {
    const parsed = JSON.parse(value);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.flatMap((alert) => {
      if (typeof alert?.message !== "string") {
        return [];
      }

      return [
        {
          severity: alert.severity === "error" ? "error" : "warning",
          message: alert.message
        } satisfies PerformanceAlert
      ];
    });
  } catch {
    return [];
  }
};

const resolveDuplicateAlerts = (
  database: NonNullable<ReturnType<typeof getSqliteDatabase>>,
  detail: Pick<PerformanceFileMetadataRecord, "id" | "scheduleKey" | "scheduleMonth" | "siteName">
) => {
  if (!detail.scheduleKey) {
    return [];
  }

  const rows = database.prepare(`
    SELECT file_name, status, directory_type
    FROM performance_files
    WHERE schedule_key = ?
      AND id <> ?
    ORDER BY received_at DESC
  `).all(detail.scheduleKey, detail.id) as Array<{
    file_name: string;
    status: string;
    directory_type: string;
  }>;

  if (rows.length === 0) {
    return [];
  }

  return [
    {
      severity: "warning" as const,
      message: `${detail.scheduleMonth} ${detail.siteName} 파일이 이미 ${rows.length}건 존재합니다. 최신본 여부를 확인하세요.`
    }
  ];
};

const toEntryRecord = (
  entryRow: Record<string, unknown>,
  _fallbackFileStatus?: PerformanceFileMetadataRecord["status"],
  options?: { resolveApprovalStatus?: boolean }
): PerformanceEntryRecord => {
  const latestApproval =
    options?.resolveApprovalStatus === false
      ? null
      : getLatestPerformanceApprovalByEntryId(String(entryRow.id));

  return {
    id: String(entryRow.id),
    performanceFileId: String(entryRow.performance_file_id),
    logicalKey: String(entryRow.logical_key ?? ""),
    scheduleMonth: String(entryRow.schedule_month ?? ""),
    scheduleKey: String(entryRow.schedule_key ?? ""),
    siteName: String(entryRow.site_name ?? ""),
    employeeCode: String(entryRow.employee_code ?? ""),
    employeeName: String(entryRow.employee_name ?? ""),
    workDate: String(entryRow.work_date ?? ""),
    workType: String(entryRow.work_type ?? "overtime") as PerformanceEntryRecord["workType"],
    section: String(entryRow.section ?? "overtime") as PerformanceEntryRecord["section"],
    dutyCode: entryRow.duty_code ? String(entryRow.duty_code) : undefined,
    startTime: entryRow.start_time ? String(entryRow.start_time) : undefined,
    endTime: entryRow.end_time ? String(entryRow.end_time) : undefined,
    breakMinutes: Number(entryRow.break_minutes ?? 0),
    totalWorkMinutes: Number(entryRow.total_work_minutes ?? 0),
    baseWorkMinutes: Number(entryRow.base_work_minutes ?? 0),
    overtimeMinutes: Number(entryRow.overtime_minutes ?? 0),
    nightMinutes: Number(entryRow.night_minutes ?? 0),
    reason: entryRow.reason_text ? String(entryRow.reason_text) : undefined,
    evidence: entryRow.evidence_text ? String(entryRow.evidence_text) : undefined,
    sourceSignature: entryRow.source_signature
      ? String(entryRow.source_signature)
      : undefined,
    sourceRowNumber: Number(entryRow.source_row_number ?? 0),
    sortOrder: Number(entryRow.sort_order ?? 0),
    teamLabel: entryRow.team_label ? String(entryRow.team_label) : undefined,
    alerts: parseAlerts(entryRow.alert_json),
    status:
      latestApproval?.decision === "approved" && hasSavedCalculation(latestApproval.id)
        ? "approved"
        : "pending",
    latestApprovalAt: latestApproval?.processedAt,
    latestApprovalByName: latestApproval?.processedByName,
    hourlyRate:
      entryRow.hourly_rate !== null && entryRow.hourly_rate !== undefined
        ? Number(entryRow.hourly_rate)
        : undefined,
    note: entryRow.note ? String(entryRow.note) : undefined,
    workHours: Number(entryRow.work_hours ?? 0),
    employeeRank: normalizeEmployeeRank(
      entryRow.employee_rank ? String(entryRow.employee_rank) : undefined
    ),
    department: entryRow.department ? String(entryRow.department) : undefined,
    category: entryRow.category ? String(entryRow.category) : undefined,
    isPoolWorker: Number(entryRow.is_pool_worker ?? 0) === 1,
    substituteWorkType: entryRow.substitute_work_type
      ? (String(entryRow.substitute_work_type) as PerformanceEntryRecord["substituteWorkType"])
      : undefined,
    targetWorkType: entryRow.target_work_type
      ? (String(entryRow.target_work_type) as PerformanceEntryRecord["targetWorkType"])
      : undefined,
    substituteAllowanceEligible:
      entryRow.substitute_allowance_eligible === null ||
      entryRow.substitute_allowance_eligible === undefined
        ? undefined
        : Number(entryRow.substitute_allowance_eligible) === 1,
    substituteAllowanceReasonCode: entryRow.substitute_allowance_reason_code
      ? (String(
          entryRow.substitute_allowance_reason_code
        ) as PerformanceEntryRecord["substituteAllowanceReasonCode"])
      : undefined,
    substituteAllowancePolicyVersion: entryRow.substitute_allowance_policy_version
      ? String(entryRow.substitute_allowance_policy_version)
      : undefined,
    appliedPolicies: entryRow.policy_snapshot_json
      ? (parsePolicyApplicationSnapshot(JSON.parse(String(entryRow.policy_snapshot_json))) ?? undefined)
      : undefined
  };
};

const toDetail = (
  row: Record<string, unknown>,
  options?: PerformanceFileDetailReadOptions
): PerformanceFileDetail => {
  const stableFileId = String(row.id);
  const database = getSqliteDatabase();
  const fileStatus = row.status as PerformanceFileMetadataRecord["status"];
  const resolveApprovalFields = options?.resolveApprovalFields ?? true;
  const resolveEntryApprovalStatus =
    options?.resolveEntryApprovalStatus ?? resolveApprovalFields;
  const entryRows =
    database && isSqliteStorageReady()
      ? (database.prepare(`
          SELECT *
          FROM performance_entries
          WHERE performance_file_id = ?
          ORDER BY sort_order ASC, work_date ASC, employee_name ASC
        `).all(stableFileId) as Array<Record<string, unknown>>)
      : [];
  const entries = entryRows.map((entryRow) =>
    toEntryRecord(entryRow, fileStatus, {
      resolveApprovalStatus: resolveEntryApprovalStatus
    })
  );
  const approvalHistory = resolveApprovalFields
    ? getPerformanceApprovalHistoryByFileId(stableFileId)
    : [];
  const payableEntryIds = new Set(
    entries.filter((entry) => isPayablePerformanceEntry(entry)).map((entry) => entry.id)
  );
  const resolvedApprovedEntryCount =
    resolveApprovalFields ? countApprovalBackedPerformanceEntries(entries) : Number(row.approved_entry_count ?? 0);
  const resolvedFileStatus = resolveApprovalFields && fileStatus === "approved" &&
    (resolvedApprovedEntryCount === 0 || resolvedApprovedEntryCount < payableEntryIds.size)
    ? "parsed" : fileStatus;
  const metadata: PerformanceFileMetadataRecord = {
    id: stableFileId,
    fileName: String(row.file_name),
    filePath: String(row.file_path),
    directoryType: row.directory_type as PerformanceFileMetadataRecord["directoryType"],
    templateKind: row.template_kind as PerformanceFileMetadataRecord["templateKind"],
    templateVariant: row.template_variant
      ? (String(row.template_variant) as PerformanceFileMetadataRecord["templateVariant"])
      : undefined,
    sheetName: String(row.sheet_name),
    rowCount: Number(row.row_count),
    columnCount: Number(row.column_count),
    fileSize: Number(row.file_size),
    modifiedTimeMs: Number(row.modified_time_ms),
    duplicateKey: String(row.duplicate_key),
    receivedAt: String(row.received_at),
    scheduleMonth: String(row.schedule_month ?? ""),
    siteName: String(row.site_name ?? ""),
    scheduleKey: String(row.schedule_key ?? ""),
    entryCount: Number(
      row.entry_count ?? entries.filter((entry) => isPayablePerformanceEntry(entry)).length
    ),
    approvedEntryCount: resolvedApprovedEntryCount,
    warningCount: 0,
    isEffective: Number(row.is_effective ?? 0) === 1,
    status: resolvedFileStatus,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    policyContextFingerprint: row.policy_context_fingerprint ? String(row.policy_context_fingerprint) : undefined
  };
  const review = metadata.directoryType === "pending" ? readIntakeReview(row.reparse_marker_snapshot_json) : undefined;
  const alerts = [
    ...(review?.warnings ?? []).map(message => ({ severity: "warning" as const, message })),
    ...(metadata.errorMessage
      ? [{ severity: "error" as const, message: metadata.errorMessage }]
      : []),
    ...(database && isSqliteStorageReady() ? resolveDuplicateAlerts(database, metadata) : [])
  ];

  return {
    ...metadata,
    intakeReview: review,
    warningCount:
      alerts.length +
      entries
        .filter((entry) => isPayablePerformanceEntry(entry))
        .reduce((sum, entry) => sum + entry.alerts.length, 0),
    alerts,
    previewRows: JSON.parse(String(row.preview_json ?? "[]")) as PerformanceFileDetail["previewRows"],
    entries,
    approvalHistory,
    latestApproval:
      [...approvalHistory].sort((left, right) => right.processedAt.localeCompare(left.processedAt))[0] ??
      null
  };
};

// 복원한 캐시의 손상이 수당 실적 조회까지 막지 않도록 비교용 자료만 따로 검사한다.
function validRoster(value: ReturnedRoster | null | undefined) {
  const text = (s: unknown) => typeof s === "string";
  return value && (value.reference === undefined || text(value.reference)) &&
    (value.parsedScheduleId === undefined || text(value.parsedScheduleId)) &&
    Array.isArray(value.dates) && value.dates.length >= 28 &&
    value.dates.every(day => text(day?.address) && text(day.date)) &&
    Array.isArray(value.columns) && value.columns.length > 0 &&
    value.columns.every(col => ["D", "E", "N"].includes(col?.duty) && text(col.regular) && text(col.changed)) &&
    Array.isArray(value.cells) && value.cells.every(cell =>
      Number.isInteger(cell?.day) && cell.day >= 0 && cell.day < value.dates.length &&
      Number.isInteger(cell.column) && cell.column >= 0 && cell.column < value.columns.length &&
      text(cell.regular) && text(cell.changed)) &&
    (value.unreadOvertime === undefined || (Array.isArray(value.unreadOvertime) && value.unreadOvertime.every(ot =>
      Number.isInteger(ot?.row) && ot.row > 0 && text(ot.date) && text(ot.worker)))) &&
    Array.isArray(value.substitutes) && value.substitutes.every(sub =>
      Number.isInteger(sub?.row) && sub.row > 0 && text(sub.date) && text(sub.original) && text(sub.worker));
}

// 구판은 이 열이 비어 있다. 인식하지 못하는 형식은 다음 대기 조회 때 원본을 다시 읽는다.
export function readIntakeReview(raw: unknown): PerformanceFileDetail["intakeReview"] {
  if (typeof raw !== "string") return;
  try {
    const review = JSON.parse(raw);
    if (typeof review?.key === "string" && Array.isArray(review.warnings)
        && review.warnings.every((text: unknown) => typeof text === "string")
        && typeof review.missingSubstitute === "boolean") {
      if (!validRoster(review.roster)) delete review.roster;
      return review;
    }
  } catch { return; }
}

const buildPerformanceFileWhere = (filter?: PerformanceFileDetailListFilter) => {
  const clauses: string[] = [];
  const params: string[] = [];

  if (filter?.directoryTypes?.length) {
    clauses.push(
      `directory_type IN (${filter.directoryTypes.map(() => "?").join(", ")})`
    );
    params.push(...filter.directoryTypes);
  }

  if (filter?.statuses?.length) {
    clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
    params.push(...filter.statuses);
  }

  if (filter?.scheduleMonth) {
    clauses.push("schedule_month = ?");
    params.push(filter.scheduleMonth);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params
  };
};

export const upsertPerformanceFileDetail = (
  detail: PerformanceFileDetail,
  options?: {
    allowApprovedSourceRebaseline?: boolean;
  }
) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return;
  }

  const existingRow = database.prepare(`
    SELECT *
    FROM performance_files
    WHERE id = ?
    LIMIT 1
  `).get(detail.id) as Record<string, unknown> | undefined;

  if (existingRow) {
    if (existingRow.directory_type === "approved" && detail.directoryType === "pending") {
      throw new Error("이미 승인 또는 반려된 실적 파일은 다른 원본으로 덮어쓸 수 없습니다.");
    }
    const existingDetail = toDetail(existingRow);
    const isProtectedStatus =
      existingDetail.directoryType === "approved" &&
      (existingDetail.status === "approved" ||
        getLatestPerformanceApprovalByFileId(detail.id)?.decision === "approved");
    const sourceChanged =
      createProtectedSourceSignature(existingDetail) !== createProtectedSourceSignature(detail);

    if (sourceChanged && hasPreservedLegacyIdentityFile(detail.id)) {
      throw new Error("이관한 과거 인력의 실적은 원본 재읽기로 덮어쓰지 않습니다. 실제 사번은 운영 관리의 백업·복원에서 연결해 주세요.");
    }

    if (isProtectedStatus && sourceChanged && !options?.allowApprovedSourceRebaseline) {
      throw new Error("이미 승인 또는 반려된 실적 파일은 다른 원본으로 덮어쓸 수 없습니다.");
    }
  }

  database.prepare(`
    INSERT INTO performance_files (
      id,
      file_name,
      file_path,
      directory_type,
      template_kind,
      template_variant,
      sheet_name,
      row_count,
      column_count,
      file_size,
      modified_time_ms,
      duplicate_key,
      received_at,
      schedule_month,
      site_name,
      schedule_key,
      entry_count,
      approved_entry_count,
      warning_count,
      is_effective,
      completed_at,
      status,
      error_message,
      preview_json,
      reparse_marker_snapshot_json,
      policy_context_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      file_name = excluded.file_name,
      file_path = excluded.file_path,
      directory_type = excluded.directory_type,
      template_kind = excluded.template_kind,
      template_variant = excluded.template_variant,
      sheet_name = excluded.sheet_name,
      row_count = excluded.row_count,
      column_count = excluded.column_count,
      file_size = excluded.file_size,
      modified_time_ms = excluded.modified_time_ms,
      duplicate_key = excluded.duplicate_key,
      received_at = excluded.received_at,
      schedule_month = excluded.schedule_month,
      site_name = excluded.site_name,
      schedule_key = excluded.schedule_key,
      entry_count = excluded.entry_count,
      approved_entry_count = excluded.approved_entry_count,
      warning_count = excluded.warning_count,
      is_effective = excluded.is_effective,
      completed_at = CASE WHEN performance_files.directory_type = 'approved' AND excluded.directory_type = 'approved'
        THEN performance_files.completed_at ELSE excluded.completed_at END,
      status = excluded.status,
      error_message = excluded.error_message,
      preview_json = excluded.preview_json,
      reparse_marker_snapshot_json = excluded.reparse_marker_snapshot_json,
      policy_context_fingerprint = excluded.policy_context_fingerprint
  `).run(
    detail.id,
    detail.fileName,
    detail.filePath,
    detail.directoryType,
    detail.templateKind,
    detail.templateVariant ?? null,
    detail.sheetName,
    detail.rowCount,
    detail.columnCount,
    detail.fileSize,
    detail.modifiedTimeMs,
    detail.duplicateKey,
    detail.receivedAt,
    detail.scheduleMonth ?? "",
    detail.siteName ?? "",
    detail.scheduleKey ?? "",
    detail.entryCount ?? detail.entries.length,
    detail.approvedEntryCount ?? 0,
    detail.warningCount ?? 0,
    detail.isEffective ? 1 : 0,
    null,
    detail.status,
    detail.errorMessage ?? null,
    JSON.stringify(detail.previewRows),
    detail.directoryType === "pending" && detail.intakeReview ? JSON.stringify(detail.intakeReview) : null,
    detail.policyContextFingerprint ?? null
  );

  database.prepare(`
    DELETE FROM performance_entries
    WHERE performance_file_id = ?
  `).run(detail.id);

  const insertEntry = database.prepare(`
    INSERT INTO performance_entries (
      id,
      performance_file_id,
      logical_key,
      employee_code,
      employee_name,
      employee_rank,
      work_date,
      work_hours,
      schedule_month,
      schedule_key,
      site_name,
      work_type,
      section,
      duty_code,
      start_time,
      end_time,
      break_minutes,
      total_work_minutes,
      base_work_minutes,
      overtime_minutes,
      night_minutes,
      department,
      category,
      reason_text,
      evidence_text,
      source_signature,
      source_row_number,
      sort_order,
      team_label,
      alert_json,
      hourly_rate,
      note,
      is_pool_worker,
      substitute_work_type,
      target_work_type,
      substitute_allowance_eligible,
      substitute_allowance_reason_code,
      substitute_allowance_policy_version,
      policy_snapshot_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  detail.entries.forEach((entry) => {
    insertEntry.run(
      entry.id,
      detail.id,
      entry.logicalKey,
      entry.employeeCode,
      entry.employeeName,
      entry.employeeRank ?? null,
      entry.workDate,
      entry.totalWorkMinutes / 60,
      entry.scheduleMonth,
      entry.scheduleKey,
      entry.siteName,
      entry.workType,
      entry.section,
      entry.dutyCode ?? null,
      entry.startTime ?? null,
      entry.endTime ?? null,
      entry.breakMinutes,
      entry.totalWorkMinutes,
      entry.baseWorkMinutes,
      entry.overtimeMinutes,
      entry.nightMinutes,
      entry.siteName || null,
      entry.section,
      entry.reason ?? null,
      entry.evidence ?? null,
      entry.sourceSignature ?? null,
      entry.sourceRowNumber,
      entry.sortOrder,
      entry.teamLabel ?? null,
      JSON.stringify(entry.alerts),
      entry.hourlyRate ?? null,
      entry.note ?? null,
      entry.isPoolWorker ? 1 : 0,
      entry.substituteWorkType ?? null,
      entry.targetWorkType ?? null,
      entry.substituteAllowanceEligible === undefined
        ? null
        : entry.substituteAllowanceEligible
          ? 1
          : 0,
      entry.substituteAllowanceReasonCode ?? null,
      entry.substituteAllowancePolicyVersion ?? null,
      entry.appliedPolicies ? JSON.stringify(entry.appliedPolicies) : null
    );
  });
};

export const listStoredPendingPerformanceFiles = (): PerformanceQueueItem[] => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return [];
  }

  const rows = database.prepare(`
    SELECT *
    FROM performance_files
    WHERE directory_type = 'pending'
      AND status <> 'approved'
    ORDER BY received_at DESC, file_name ASC
  `).all() as Array<Record<string, unknown>>;

  return rows.map((row) => toDetail(row)).map(toQueueItem);
};

export const listStoredApprovedPerformanceFiles = (scheduleMonth?: string): PerformanceQueueItem[] => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return [];
  }

  const rows = (
    scheduleMonth
      ? database.prepare(`
          SELECT *
          FROM performance_files
          WHERE directory_type = 'approved'
            AND status = 'approved'
            AND schedule_month = ?
          ORDER BY completed_at DESC, received_at DESC, file_name ASC
        `).all(scheduleMonth)
      : database.prepare(`
          SELECT *
          FROM performance_files
          WHERE directory_type = 'approved'
            AND status = 'approved'
          ORDER BY completed_at DESC, received_at DESC, file_name ASC
        `).all()
  ) as Array<Record<string, unknown>>;

  return rows.map((row) => toQueueItem(toDetail(row, { resolveEntryApprovalStatus: false })));
};

export const hasOtherEffectiveApprovedPerformanceSource = (filePath: string, scheduleMonth?: string): boolean => {
  const database = getSqliteDatabase();
  if (!database || !isSqliteStorageReady()) return false;

  const fileName = path.basename(filePath).toLowerCase();
  const month = scheduleMonth || null;
  return database.prepare(`
    SELECT file_path, file_name
    FROM performance_files
    WHERE directory_type = 'approved' AND status = 'approved' AND is_effective = 1
      AND (? IS NULL OR schedule_month = ?)
  `).all(month, month).some((row) =>
    String(row.file_name).toLowerCase() === fileName &&
    String(row.file_path).toLowerCase() !== filePath.toLowerCase()
  );
};

export const listStoredPerformanceFileDetails = (
  filter?: PerformanceFileDetailListFilter,
  options?: PerformanceFileDetailReadOptions
): PerformanceFileDetail[] => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return [];
  }

  const { whereSql, params } = buildPerformanceFileWhere(filter);
  const rows = database.prepare(`
    SELECT *
    FROM performance_files
    ${whereSql}
    ORDER BY received_at DESC, file_name ASC
  `).all(...params) as Array<Record<string, unknown>>;

  return rows.map((row) => toDetail(row, options));
};

export const listStoredPerformanceFileReferences = (
  filter?: PerformanceFileDetailListFilter
): StoredPerformanceFileReference[] => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return [];
  }

  const { whereSql, params } = buildPerformanceFileWhere(filter);
  const rows = database.prepare(`
    SELECT id, schedule_key, directory_type, status
    FROM performance_files
    ${whereSql}
    ORDER BY received_at DESC, file_name ASC
  `).all(...params) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    id: String(row.id),
    scheduleKey: String(row.schedule_key ?? ""),
    directoryType: row.directory_type as PerformanceFileDetail["directoryType"],
    status: row.status as PerformanceFileDetail["status"]
  }));
};

export const getStoredPerformanceFileDetail = (fileId: string): PerformanceFileDetail | null => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return null;
  }

  const row = database.prepare(`
    SELECT *
    FROM performance_files
    WHERE id = ?
    LIMIT 1
  `).get(fileId) as Record<string, unknown> | undefined;

  if (!row) {
    return null;
  }

  return toDetail(row);
};

// Reconnect only the source pointer. Approval/entry identities and all financial snapshots stay intact.
export const relinkStoredApprovedPerformanceFilePath = (input: {
  fileId: string;
  previousPath: string;
  newPath: string;
}): boolean => {
  const database = getSqliteDatabase();
  if (!database || !isSqliteStorageReady()) return false;
  return database.prepare(`
    UPDATE performance_files SET file_path = ?
    WHERE id = ? AND file_path = ? AND directory_type = 'approved'
      AND status = 'approved' AND is_effective = 1
  `).run(input.newPath, input.fileId, input.previousPath).changes === 1;
};

export const getStoredPerformanceFileDetailByPath = (
  filePath: string,
  directoryType?: PerformanceFileDetail["directoryType"],
  options?: PerformanceFileDetailReadOptions
): PerformanceFileDetail | null => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return null;
  }

  // file_path is matched COLLATE NOCASE: Windows reports the same physical file under varying
  // letter casing, so a case-sensitive match would miss the existing row and create a duplicate.
  const row = (
    directoryType
      ? database.prepare(`
          SELECT *
          FROM performance_files
          WHERE file_path = ? COLLATE NOCASE
            AND directory_type = ?
          ORDER BY CASE WHEN directory_type = 'approved' AND is_effective = 1 AND status = 'approved' THEN 0 ELSE 1 END,
            received_at DESC
          LIMIT 1
        `).get(filePath, directoryType)
      : database.prepare(`
          SELECT *
          FROM performance_files
          WHERE file_path = ? COLLATE NOCASE
          ORDER BY received_at DESC
          LIMIT 1
        `).get(filePath)
  ) as Record<string, unknown> | undefined;

  if (!row) {
    return null;
  }

  return toDetail(row, options);
};

export const deleteStoredPerformanceFile = (fileId: string) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  const restoredPendingFile = database.prepare(`
    SELECT 1
    FROM app_setting_entries AS settings, json_each(settings.value) AS restored
    WHERE settings.setting_key = ? AND restored.value = ?
    LIMIT 1
  `).get(RESTORED_PENDING_FILE_IDS_SETTING_KEY, fileId);
  if (restoredPendingFile || hasPreservedLegacyIdentityFile(fileId)) return false;

  if (database.prepare(`SELECT 1 FROM performance_approvals WHERE file_id = ? UNION ALL
    SELECT 1 FROM allowance_calculations WHERE file_id = ? LIMIT 1`).get(fileId, fileId)) return false;

  const detail = getStoredPerformanceFileDetail(fileId);

  if (
    !detail ||
    (detail.directoryType === "approved" && detail.status === "approved")
  ) {
    return false;
  }

  database.prepare(`
    DELETE FROM performance_entries
    WHERE performance_file_id = ?
  `).run(fileId);
  database.prepare(`
    DELETE FROM performance_files
    WHERE id = ?
  `).run(fileId);

  return true;
};

export const deleteStoredPerformanceFileByPath = (
  filePath: string,
  directoryType?: PerformanceFileDetail["directoryType"]
) => {
  const detail = getStoredPerformanceFileDetailByPath(filePath, directoryType);

  if (!detail) {
    return false;
  }

  return deleteStoredPerformanceFile(detail.id);
};

export const markStoredPerformanceFileArchived = (input: {
  fileId: string;
  archivedFilePath: string;
  archivedFileName: string;
  completedAt: string;
}) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.prepare(`
    UPDATE performance_files
    SET file_path = ?,
        directory_type = 'approved',
        status = 'approved',
        approved_entry_count = entry_count,
        completed_at = ?
    WHERE id = ?
  `).run(input.archivedFilePath, input.completedAt, input.fileId);

  return true;
};

export const moveStoredPerformanceFileToPending = (input: {
  fileId: string;
  pendingFilePath: string;
  receivedAt: string;
  status?: "pending" | "rejected";
}) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.prepare(`
    UPDATE performance_files
    SET file_name = ?,
        file_path = ?,
        directory_type = 'pending',
        status = ?,
        approved_entry_count = 0,
        is_effective = 0,
        completed_at = NULL,
        received_at = ?
    WHERE id = ?
  `).run(
    path.basename(input.pendingFilePath),
    input.pendingFilePath,
    input.status ?? "rejected",
    input.receivedAt,
    input.fileId
  );

  return true;
};

export const setStoredEffectivePerformanceFile = (input: {
  fileId: string;
  scheduleKey: string;
}) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.prepare(`
    UPDATE performance_files
    SET is_effective = CASE WHEN id = ? THEN 1 ELSE 0 END
    WHERE schedule_key = ?
  `).run(input.fileId, input.scheduleKey);

  return true;
};

// Marks an approved file as archived AND sets it effective in a single transaction, so an
// interrupted approval can never leave a file flagged "archived" without its is_effective bit set
// (which would otherwise leave that (site, month) with no in-use copy). Equivalent to
// markStoredPerformanceFileArchived followed by setStoredEffectivePerformanceFile, but atomic.
export const markStoredPerformanceFileArchivedAsEffective = (input: {
  fileId: string;
  archivedFilePath: string;
  archivedFileName: string;
  completedAt: string;
  scheduleKey: string;
}) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.exec("BEGIN");
  try {
    database.prepare(`
      UPDATE performance_files
      SET file_path = ?,
          directory_type = 'approved',
          status = 'approved',
          approved_entry_count = entry_count,
          completed_at = ?
      WHERE id = ?
    `).run(input.archivedFilePath, input.completedAt, input.fileId);
    database.prepare(`
      UPDATE performance_files
      SET is_effective = CASE WHEN id = ? THEN 1 ELSE 0 END
      WHERE schedule_key = ?
    `).run(input.fileId, input.scheduleKey);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  return true;
};

export const clearStoredEffectivePerformanceFiles = (scheduleKey: string) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.prepare(`
    UPDATE performance_files
    SET is_effective = 0
    WHERE schedule_key = ?
  `).run(scheduleKey);

  return true;
};

export const updateStoredPerformanceFileApprovalProgress = (input: {
  fileId: string;
  approvedEntryCount: number;
}) => {
  const database = getSqliteDatabase();

  if (!database || !isSqliteStorageReady()) {
    return false;
  }

  database.prepare(`
    UPDATE performance_files
    SET approved_entry_count = ?
    WHERE id = ?
  `).run(input.approvedEntryCount, input.fileId);

  return true;
};

export const resetPerformanceFileStorageForTest = () => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    database.exec("DELETE FROM performance_entries;");
    database.exec("DELETE FROM performance_files;");
  }
};
