import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { OvertimeConflict } from "./overtime-overlap";
import type { EmployeeRank } from "./employee-rank";
import type { ApprovalStatus, PerformanceFileStatus, WorkType } from "./model";
import type { SchedulePlanTemplateVariant } from "./schedule-plan";
import type { SubstituteAllowanceReasonCode } from "./substitute-allowance-policy";
import { substituteAllowanceReasonLabels } from "./substitute-allowance-policy";
import type { TeamWorkType } from "./team-work-type";
import { isBpDisplayName } from "./employment-type";
import type { PolicyApplicationSnapshot } from "./policy-history";

export const lockedReturnGuide = "파일에 품의가 승인된 실적이 있어 승인대기로 되돌릴 수 없습니다. ‘품의·문서 출력’에서 해당 근무월의 승인 내역을 확인하세요. 정정이 필요하면 근무일과 사번을 정산 담당자에게 알려 주세요.";

export type ExcelTemplateKind =
  | "schedule-plan"
  | "attachment1"
  | "attachment2"
  | "proposal"
  | "unknown";

export type PerformanceEntryStatus = "pending" | "approved";
export type PerformanceOverviewApprovalStatus = PerformanceEntryStatus | "rejected" | "non-payable";

export type PerformanceEntrySection = "legal-holiday" | "substitute" | "overtime";

export type PerformanceApprovalScope = "pending" | "approved";

export type PerformanceReapprovalStatus = "none" | "pending" | "completed" | "locked";

export interface PerformanceAlert {
  severity: "warning" | "error";
  message: string;
}

export interface PerformanceFileSyncIssue {
  /** Only set when a past approval cannot be linked to its archived workbook. */
  unlinkedApprovalScheduleKey?: string;
  filePath: string;
  fileName: string;
  directoryType: PerformanceFileMetadataRecord["directoryType"];
  severity: PerformanceAlert["severity"];
  message: string;
  scheduleMonth?: string;
}

export interface ApprovedPerformanceCopy {
  fileName: string;
  scheduleMonth: string;
  siteName: string;
}

export type PerformanceFileSyncStatus =
  | "idle"
  | "scanning"
  | "parsing"
  | "completed"
  | "error";

export interface PerformanceFileSyncStateSnapshot {
  status: PerformanceFileSyncStatus;
  directoryType?: PerformanceFileMetadataRecord["directoryType"];
  scheduleMonth?: string;
  totalCount: number;
  processedCount: number;
  parsedCount: number;
  skippedCount: number;
  issueCount: number;
  currentFileName?: string;
  currentFilePath?: string;
  message: string;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

// Snapshot of the most recent app-startup performance recovery pass (monthly-schedule restore +
// approved-file resync). Surfaced to the renderer so months that could NOT be auto-recovered
// (missing exported workbook, missing pattern, unresolved duty time) become visible instead of
// silently staying at 0 minutes.
export interface PerformanceStartupRecoveryStatusSnapshot {
  hasRun: boolean;
  completedAt: string | null;
  restoredScheduleCount: number;
  skippedScheduleCount: number;
  approvedSyncIssueCount: number;
  issues: string[];
  // Orphan-file self-healing / archive-retention outcomes from the same startup pass. Optional so
  // older snapshots and IPC payloads stay backward-compatible.
  missingSourceCount?: number;
  removedDirectoryCount?: number;
  prunedArchiveCount?: number;
}

export interface PerformanceFileMetadataRecord {
  id: string;
  fileName: string;
  filePath: string;
  directoryType: "pending" | "approved" | "unknown";
  templateKind: ExcelTemplateKind;
  sheetName: string;
  rowCount: number;
  columnCount: number;
  fileSize: number;
  modifiedTimeMs: number;
  duplicateKey: string;
  receivedAt: string;
  scheduleMonth?: string;
  siteName?: string;
  scheduleKey?: string;
  templateVariant?: SchedulePlanTemplateVariant;
  entryCount?: number;
  approvedEntryCount?: number;
  warningCount?: number;
  isEffective?: boolean;
  status: PerformanceFileStatus;
  errorMessage?: string;
  policyContextFingerprint?: string;
}

export interface PerformanceQueueItem {
  id: string;
  fileName: string;
  templateKind: ExcelTemplateKind;
  status: PerformanceFileStatus;
  receivedAt: string;
  fileSize: number;
  scheduleMonth: string;
  siteName: string;
  entryCount: number;
  approvedEntryCount: number;
  warningCount: number;
  detailLabel: string;
}

export interface PerformanceApprovalActionInput {
  fileId: string;
  entryId?: string;
  comment?: string;
  manualHourlyRate?: number;
  expectedPolicyFingerprint?: string;
}

export interface PerformanceReapprovalFinalizeInput {
  fileId: string;
  /** Required for return-to-pending; finalize-reapproval keeps its existing input. */
  reason?: string;
}

export interface PerformanceCancellationHistoryRecord {
  id: string;
  fileId: string;
  fileName: string;
  occurredAt: string;
  actorName: string;
  reason: string;
  entries: Array<{
    approvalId: string; logicalKey: string; entryId: string; employeeCode: string; employeeName: string; workDate: string;
    approvedAt: string; approvedBy: string; approvalSnapshotJson?: string;
    calculations: Array<{
      id: string; hourlyRate: number; rateVersionId: string; rateVersionLabel: string; totalAmount: number; status: string; snapshotJson: string;
      items: Array<{ allowanceCode: string; workMinutes: number; multiplier: number; amount: number }>;
      reviews: Array<{ decision: string; processedAt: string; processedBy: string; comment?: string }>;
    }>;
  }>;
}

export interface PerformanceRejectionInput extends PerformanceApprovalActionInput {
  rejectionReason: string;
}

export interface PerformanceApprovedRowHideInput {
  approvalId: string;
}

export interface PerformanceApprovedRowHiddenResult {
  approvalId: string;
  logicalKey: string;
  hiddenAt: string;
}

export interface PerformanceApprovalRecord {
  id: string;
  fileId: string;
  entryId: string;
  logicalKey: string;
  fileName: string;
  scheduleKey: string;
  employeeCode: string;
  employeeName: string;
  workDate: string;
  workType: WorkType;
  decision: ApprovalStatus;
  processedAt: string;
  processedBy: string;
  processedByName: string;
  comment?: string;
  rejectionReason?: string;
  snapshotJson?: string;
  archivedFileName?: string;
  archivedFilePath?: string;
}

export interface PerformanceEntryRecord {
  id: string;
  performanceFileId: string;
  logicalKey: string;
  scheduleMonth: string;
  scheduleKey: string;
  siteName: string;
  employeeCode: string;
  employeeName: string;
  workDate: string;
  workType: WorkType;
  section: PerformanceEntrySection;
  dutyCode?: string;
  startTime?: string;
  endTime?: string;
  breakMinutes: number;
  totalWorkMinutes: number;
  baseWorkMinutes: number;
  overtimeMinutes: number;
  nightMinutes: number;
  reason?: string;
  evidence?: string;
  sourceSignature?: string;
  sourceRowNumber: number;
  sortOrder: number;
  teamLabel?: string;
  alerts: PerformanceAlert[];
  status: PerformanceEntryStatus;
  latestApprovalAt?: string;
  latestApprovalByName?: string;
  hourlyRate?: number;
  note?: string;
  workHours?: number;
  employeeRank?: EmployeeRank;
  department?: string;
  category?: string;
  isPoolWorker?: boolean;
  // 대체근무수당 판정 결과. 대체근무 행에만 채워지며, 판정 당시의 근무유형과 사유를 그대로 보관한다.
  substituteWorkType?: TeamWorkType;
  targetWorkType?: TeamWorkType;
  substituteAllowanceEligible?: boolean;
  substituteAllowanceReasonCode?: SubstituteAllowanceReasonCode;
  substituteAllowancePolicyVersion?: string;
  appliedPolicies?: PolicyApplicationSnapshot;
}

export const parsePoolWorkerDisplayName = (value: string | null | undefined) => {
  const normalized = value?.trim() ?? "";
  const matched = normalized.match(/^(.+?)\s*\(\s*p\s*\)$/i);

  return {
    employeeName: matched?.[1]?.trim() || normalized,
    isPoolDisplayName: Boolean(matched)
  };
};

export const isPoolWorkerDisplayName = (value: string | null | undefined) =>
  parsePoolWorkerDisplayName(value).isPoolDisplayName;

// 수당 미지급 대체근무 판정. Pool 표식(기존 규칙)과 조 근무유형 판정 결과(신규 규칙)를 함께 본다.
// 판정 결과는 파싱 시점에 행에 저장되므로, 정책 시작일 이전에 들어온 과거 행은 값이 없어 그대로 지급된다.
export const isNonPayableSubstitutePerformanceEntry = (
  entry: Pick<PerformanceEntryRecord, "section"> &
    Partial<
      Pick<
        PerformanceEntryRecord,
        "employeeName" | "isPoolWorker" | "substituteAllowanceEligible"
      >
    >
) =>
  entry.section === "substitute" &&
  (Boolean(entry.isPoolWorker) ||
    isPoolWorkerDisplayName(entry.employeeName) ||
    entry.substituteAllowanceEligible === false);

// 기존 호출부 호환용 별칭(같은 함수). 규칙은 한 곳에서만 판단한다.
export const isPoolSubstitutePerformanceEntry = isNonPayableSubstitutePerformanceEntry;

export const isNonPayablePoolSubstitutePerformanceEntry = isNonPayableSubstitutePerformanceEntry;

export type NonPayablePerformanceReasonCode =
  | "POOL_WORKER_EXCLUDED"
  | "BP_WORKER_EXCLUDED"
  | "NO_EMPLOYEE_CODE"
  | SubstituteAllowanceReasonCode
  | "NON_PAYABLE";

export const getNonPayablePerformanceReasonCode = (
  entry: Partial<
    Pick<
      PerformanceEntryRecord,
      | "employeeCode"
      | "employeeName"
      | "isPoolWorker"
      | "section"
      | "substituteAllowanceEligible"
      | "substituteAllowanceReasonCode"
    >
  >
): NonPayablePerformanceReasonCode | undefined => {
  if (Boolean(entry.isPoolWorker) || isPoolWorkerDisplayName(entry.employeeName)) {
    return "POOL_WORKER_EXCLUDED";
  }

  if (isBpDisplayName(entry.employeeName)) {
    return "BP_WORKER_EXCLUDED";
  }

  const code = entry.employeeCode?.trim();
  if (!code) {
    return "NO_EMPLOYEE_CODE";
  }

  if (entry.section === "substitute") {
    if (entry.substituteAllowanceEligible === false) {
      return entry.substituteAllowanceReasonCode ?? "POOL_SUBSTITUTE_EXCLUDED";
    }
  }

  return undefined;
};

export const isNonPayablePerformanceEntry = (
  entry: Partial<
    Pick<
      PerformanceEntryRecord,
      | "employeeCode"
      | "employeeName"
      | "isPoolWorker"
      | "section"
      | "substituteAllowanceEligible"
      | "substituteAllowanceReasonCode"
    >
  >
): boolean => getNonPayablePerformanceReasonCode(entry) !== undefined;

export const isPayablePerformanceEntry = (
  entry: Partial<
    Pick<
      PerformanceEntryRecord,
      | "employeeCode"
      | "employeeName"
      | "isPoolWorker"
      | "section"
      | "substituteAllowanceEligible"
      | "substituteAllowanceReasonCode"
    >
  >
): boolean => !isNonPayablePerformanceEntry(entry);

export const getNonPayablePerformanceReasonText = (
  entry: Partial<
    Pick<
      PerformanceEntryRecord,
      | "employeeCode"
      | "employeeName"
      | "isPoolWorker"
      | "section"
      | "substituteAllowanceEligible"
      | "substituteAllowanceReasonCode"
    >
  >
): string | undefined => {
  const code = getNonPayablePerformanceReasonCode(entry);
  if (!code) {
    return undefined;
  }

  switch (code) {
    case "POOL_WORKER_EXCLUDED":
      return "Pool 인력은 승인 및 수당 처리 대상이 아닙니다.";
    case "BP_WORKER_EXCLUDED":
      return "BP 인력은 승인 및 수당 처리 대상이 아닙니다.";
    case "NO_EMPLOYEE_CODE":
      return "사번이 없는 실적은 승인 및 수당 처리 대상이 아닙니다.";
    default:
      if (entry.substituteAllowanceReasonCode && substituteAllowanceReasonLabels[entry.substituteAllowanceReasonCode]) {
        return `${substituteAllowanceReasonLabels[entry.substituteAllowanceReasonCode]} 승인 및 수당 처리 대상이 아닙니다.`;
      }
      return "수당 미지급 대상 실적입니다.";
  }
};

// 화면·알림에 쓰는 미지급 사유 문구. 사유 코드가 없으면 기존 Pool 문구를 쓴다.
export const getNonPayableSubstituteReasonText = (
  entry: Pick<PerformanceEntryRecord, "section"> &
    Partial<
      Pick<
        PerformanceEntryRecord,
        | "employeeName"
        | "isPoolWorker"
        | "substituteAllowanceEligible"
        | "substituteAllowanceReasonCode"
      >
    >
) => {
  if (!isNonPayableSubstitutePerformanceEntry(entry)) {
    return undefined;
  }

  if (entry.substituteAllowanceReasonCode) {
    return substituteAllowanceReasonLabels[entry.substituteAllowanceReasonCode];
  }

  return substituteAllowanceReasonLabels.POOL_SUBSTITUTE_EXCLUDED;
};

const nonPayableSubstituteShortLabels: Record<SubstituteAllowanceReasonCode, string> = {
  POOL_SUBSTITUTE_EXCLUDED: "Pool 대체근무 수당 미지급",
  FIXED_DAY_SUBSTITUTE_EXCLUDED: "주간고정조 대체근무 수당 미지급",
  ROTATING_SUBSTITUTE_ELIGIBLE: "대체근무 수당 지급",
  NOT_ADDITIONAL_WORK: "정규근무라 수당 미지급",
  TARGET_IS_NOT_ROTATING_SHIFT: "교대조 근무가 아니라 수당 미지급",
  MANUAL_EXCLUSION: "관리자 제외로 수당 미지급",
  NO_ALLOWANCE_POLICY: "적용 정책이 없어 수당 미지급"
};

// 표·버튼에 들어갈 짧은 문구.
export const getNonPayableSubstituteShortLabel = (
  entry: Pick<PerformanceEntryRecord, "section"> &
    Partial<
      Pick<
        PerformanceEntryRecord,
        | "employeeName"
        | "isPoolWorker"
        | "substituteAllowanceEligible"
        | "substituteAllowanceReasonCode"
      >
    >
) => {
  if (!isNonPayableSubstitutePerformanceEntry(entry)) {
    return undefined;
  }

  return entry.substituteAllowanceReasonCode
    ? nonPayableSubstituteShortLabels[entry.substituteAllowanceReasonCode]
    : nonPayableSubstituteShortLabels.POOL_SUBSTITUTE_EXCLUDED;
};

export const isHourlyRateUnappliedPerformanceEntry = (
  entry: Pick<PerformanceEntryRecord, "alerts" | "note" | "isPoolWorker">
) =>
  !entry.isPoolWorker &&
  (
    entry.note?.includes("시급미반영항목") === true ||
    entry.alerts.some((alert) => alert.message.includes("시급미반영항목"))
  );

export interface PerformanceFileDetail extends PerformanceFileMetadataRecord {
  /** Recheck pending workbooks after a parser or holiday-calendar change, even with zero rows. */
  intakeReview?: {
    key: string;
    warnings: string[];
    missingSubstitute: boolean;
    roster?: import("./performance-distribution").ReturnedRoster;
  };
  cancellationHistory?: PerformanceCancellationHistoryRecord[];
  alerts: PerformanceAlert[];
  previewRows: Array<Record<string, string | number>>;
  entries: PerformanceEntryRecord[];
  approvalHistory: PerformanceApprovalRecord[];
  latestApproval: PerformanceApprovalRecord | null;
}

export interface WorkConfirmation {
  noPaymentCode?: string;
  key: string;
  /** Older backups identify a confirmation by its original timestamp. */
  confirmationId?: string;
  months: string[];
  label: string;
  guide: string;
  reviewerId: string;
  reviewer: string;
  confirmedAt: string;
  cancelled?: { reviewerId: string; reviewer: string; at: string };
}

export interface WorkComparisonLine {
  workDate: string;
  site: string;
  type: string;
  row: number;
  start: number; // Absolute calendar minutes, including overnight shifts.
  end: number;
  minutes: number;
  breakMinutes: number;
  fileId?: string;
  fileName?: string;
  amount?: number;
  selected: boolean;
}

export interface WorkComparison {
  day: string;
  person: string;
  lines: WorkComparisonLine[];
}

export interface WorkCheck {
  comparison?: WorkComparison;
  reviewKey?: string;
  reviewMonths?: string[];
  confirmed?: WorkConfirmation;
  label: string;
  guide: string;
  steps: string[];
}

export interface PerformanceOverviewRow {
  correctionPending?: boolean;
  correctionRevised?: boolean;
  workChecks?: WorkCheck[];
  overtimeConflicts?: OvertimeConflict[];
  rowId: string;
  fileId: string;
  entryId: string;
  logicalKey: string;
  sourceFileName: string;
  sourceFileExists: boolean;
  sourceDirectoryType: PerformanceFileMetadataRecord["directoryType"];
  sourceReceivedAt: string;
  entry: PerformanceEntryRecord;
  approvalStatus: PerformanceOverviewApprovalStatus;
  canApprove: boolean;
  assignmentIssue?: string;
  assignmentEmployeeId?: string;
  needsReapproval: boolean;
  reapprovalStatus: PerformanceReapprovalStatus;
  isChangeLocked: boolean;
  changeLockedReason?: string;
  latestApprovalId?: string;
  latestApprovalAt?: string;
  latestApprovalByName?: string;
  latestApprovalFileId?: string;
  latestApprovalComment?: string;
  latestApprovalUsedManualRate?: boolean;
  latestApprovalManualHourlyRate?: number;
  canHideApprovedRow: boolean;
  hideApprovedRowBlockedReason?: string;
}

export interface PerformanceOverviewSiteGroup {
  siteName: string;
  rowCount: number;
  approvedCount: number;
  pendingCount: number;
  rejectedCount: number;
  approvableCount: number;
  needsReapprovalCount: number;
  changeLockedCount: number;
  alertCount: number;
  rows: PerformanceOverviewRow[];
}

export interface PerformanceReapprovalFileSummary {
  fileId: string;
  fileName: string;
  scheduleKey: string;
  scheduleMonth: string;
  siteName: string;
  receivedAt: string;
  entryCount: number;
  resolvedApprovedEntryCount: number;
  remainingEntryCount: number;
  reapprovalCompletedCount: number;
  reapprovalPendingCount: number;
  lockedEntryCount: number;
  needsReapprovalCount: number;
  canFinalize: boolean;
}

export interface PerformanceApprovalArchiveSummary {
  scheduleMonth: string;
  storedApprovalCount: number;
  archivedApprovalCount: number;
  pendingFileApprovalCount: number;
  unlinkedApprovalIds: string[];
}

export interface PerformanceOverviewSnapshot {
  distributionComparisons?: import("./performance-distribution").DistributionComparison[];
  groups: PerformanceOverviewSiteGroup[];
  reapprovalFiles: PerformanceReapprovalFileSummary[];
  syncIssues: PerformanceFileSyncIssue[];
  approvedCopies?: ApprovedPerformanceCopy[];
  approvalArchiveSummary?: PerformanceApprovalArchiveSummary;
  siteCount: number;
  rowCount: number;
  approvedCount: number;
  pendingCount: number;
  rejectedCount: number;
  approvableCount: number;
  needsReapprovalCount: number;
  changeLockedCount: number;
}

export interface PerformanceComparisonDetail {
  logicalKey: string;
  currentFile: Pick<
    PerformanceFileMetadataRecord,
    "id" | "fileName" | "directoryType" | "receivedAt" | "scheduleMonth" | "siteName"
  >;
  currentEntry: PerformanceEntryRecord;
  approvedRecord: PerformanceApprovalRecord | null;
  approvedEntry: PerformanceEntryRecord | null;
  approvedCalculation: AllowanceCalculationResultRecord | null;
}
