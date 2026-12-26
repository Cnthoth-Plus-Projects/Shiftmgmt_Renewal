import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

import type {
  ApprovedPerformanceCopy,
  PerformanceFileDetail,
  PerformanceFileSyncIssue,
  PerformanceFileSyncStateSnapshot
} from "../../shared/domain/performance-file";
import { isPayablePerformanceEntry } from "../../shared/domain/performance-file";
import type { AppSettings } from "./app-settings-service";
import { inspectExcelTemplate } from "./excel-template-parser";
import { toFileWatchEvent } from "./file-watch-service";
import {
  createPerformanceFileMetadataRecord,
  updatePerformanceFileMetadataStatus
} from "./performance-file-metadata-service";
import {
  backfillPerformanceApprovalSnapshotSourceSignatures,
  getLatestPerformanceApprovalByFileId,
  getPerformanceApprovalHistoryByFileId,
  hasApprovedSnapshotMissingSourceSignature,
  rebaselinePerformanceApprovalSnapshotScheduleEntries
} from "./performance-approval-service";
import {
  deleteStoredPerformanceFileByPath,
  deleteStoredPerformanceFile,
  getStoredPerformanceFileDetail,
  getStoredPerformanceFileDetailByPath,
  hasOtherEffectiveApprovedPerformanceSource,
  listStoredPerformanceFileDetails,
  countApprovalBackedPerformanceEntries,
  relinkStoredApprovedPerformanceFilePath,
  upsertPerformanceFileDetail
} from "./performance-file-storage-service";
import { buildApprovedPerformanceArchiveDirectory } from "./performance-file-archive-service";
import { findApprovedPerformanceCopy, pendingPerformanceFileId, repairDisplacedApprovalBindings } from "./performance-approved-reimport-service";
import { getReturnCalendar, monthlyScheduleFileSiteName, parseFileIdentity, parseReturnedSchedulePerformanceFile } from "./schedule-return-performance-parser";
import { computeMonthPolicyFingerprint } from "../../shared/domain/policy-history";
import { getActivePolicyTimeline, isPolicyHistoryInitialized } from "./policy-history-service";
import { isSqliteStorageReady } from "./sqlite-storage-service";
import { getLatestAllowanceCalculationByApprovalId } from "./approved-allowance-calculation-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";

const supportedFileExtensions = new Set([".xlsx", ".xlsm", ".xls"]);
const fullPendingSyncParseLimit = 20;
// 파싱 사이의 인위적 지연을 없앤다(여러 사이트 재조회 시 체감 속도 향상). 0이면 대기는 즉시 반환된다.
// 정확성·파싱 결과에는 영향이 없으며, 향후 파일 감시 디바운스가 필요하면 이 값만 올리면 된다.
const performanceParsePaceDelayMs = 0;

let activePerformanceSyncId = 0;
let performanceFileSyncState: PerformanceFileSyncStateSnapshot = {
  status: "idle",
  totalCount: 0,
  processedCount: 0,
  parsedCount: 0,
  skippedCount: 0,
  issueCount: 0,
  message: ""
};

const getErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "실적 파일 처리 중 오류가 발생했습니다.";

const normalizeFileId = (value: string) => value.split(path.sep).join("/");

// NOTE: the file id deliberately preserves the path's original case. Case-insensitive de-duplication
// of the SAME physical file (Report.xlsx vs report.xlsx on Windows) is handled at the lookup layer —
// getStoredPerformanceFileDetailByPath matches file_path COLLATE NOCASE and reuses the existing row's
// id — so an already-stored id is never recomputed. Lower-casing the id here instead would orphan
// rows created by older versions (whose ids are mixed-case) on the case-sensitive `WHERE id = ?`
// lookups, risking duplicate rows and lost is_effective flags on upgrade.
const createPerformanceFileId = (
  filePath: string,
  rootDir: string,
  modifiedTimeMs: number
) => {
  const relativePath = path.relative(rootDir, filePath);
  const versionToken = String(Math.trunc(modifiedTimeMs));

  if (!relativePath || relativePath.startsWith("..")) {
    return `${path.basename(filePath)}::${versionToken}`;
  }

  return `${normalizeFileId(relativePath)}::${versionToken}`;
};

export const isSupportedPerformanceFile = (filePath: string) =>
  supportedFileExtensions.has(path.extname(filePath).toLowerCase()) &&
  !path.basename(filePath).startsWith("~$");

const splitScheduleMonth = (scheduleMonth?: string) => {
  const matched = scheduleMonth?.match(/^(\d{4})-(\d{2})$/);

  if (!matched) {
    return null;
  }

  return {
    year: matched[1],
    month: matched[2],
    monthNumber: Number(matched[2])
  };
};

const normalizeScheduleMonth = (year: string, month: string | number) =>
  `${year}-${String(Number(month)).padStart(2, "0")}`;

const inferScheduleMonthFromPath = (filePath: string, rootDir: string) => {
  const fileName = path.basename(filePath);
  const identity = parseFileIdentity(fileName);
  if (identity) return identity.scheduleMonth;

  const segments = path.relative(rootDir, filePath).split(path.sep);

  for (let index = 0; index < segments.length - 1; index += 1) {
    const yearMatch = segments[index]?.match(/^(\d{4})년$/);
    const monthMatch = segments[index + 1]?.match(/^(\d{1,2})월$/);

    if (yearMatch && monthMatch) {
      return normalizeScheduleMonth(yearMatch[1]!, monthMatch[1]!);
    }
  }

  return "";
};

const createDetail = (
  input: {
    metadata: Omit<
      PerformanceFileDetail,
      | "id"
      | "previewRows"
      | "entries"
      | "alerts"
      | "approvalHistory"
      | "latestApproval"
    >;
    fileId: string;
    previewRows: PerformanceFileDetail["previewRows"];
    entries: PerformanceFileDetail["entries"];
    alerts: PerformanceFileDetail["alerts"];
  }
): PerformanceFileDetail => {
  const approvedEntryCount = input.metadata.directoryType === "approved"
    ? countApprovalBackedPerformanceEntries(input.entries) : input.metadata.approvedEntryCount;
  const hasCompleteApproval = Number(approvedEntryCount) > 0 && approvedEntryCount === input.metadata.entryCount;
  return {
    ...input.metadata,
    approvedEntryCount,
    status: input.metadata.directoryType === "approved" && input.metadata.status !== "error"
      ? hasCompleteApproval ? "approved" : "parsed" : input.metadata.status,
    id: input.fileId,
    previewRows: input.previewRows,
    entries: input.entries,
    alerts: input.alerts,
    approvalHistory: getPerformanceApprovalHistoryByFileId(input.fileId),
    latestApproval: getLatestPerformanceApprovalByFileId(input.fileId)
  };
};

const resolvePendingDetailStatus = (input: {
  existingDetail: PerformanceFileDetail | null;
  existingPathDetail: PerformanceFileDetail | null;
  fallbackStatus: PerformanceFileDetail["status"];
}) =>
  hasRejectedAllowanceCalculationForApprovedDetail(input.existingDetail)
    ? "rejected"
    : input.existingDetail?.status === "rejected" || input.existingPathDetail?.status === "rejected"
    ? "rejected"
    : input.fallbackStatus;

const hasRejectedAllowanceCalculationForApprovedDetail = (detail: PerformanceFileDetail | null) =>
  detail?.directoryType === "approved" &&
  getPerformanceApprovalHistoryByFileId(detail.id).some(
    (approval) =>
      approval.decision === "approved" &&
      getLatestAllowanceCalculationByApprovalId(approval.id)?.status === "rejected"
  );

const listFilesRecursive = async (directoryPath: string, onReadError?: () => void, required = false): Promise<string[]> => {
  const entries = await readdir(directoryPath, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    // Year/month subdirectories are optional. A permission or I/O error is not an empty month.
    if (required || error.code !== "ENOENT") onReadError?.();
    return [];
  });
  const files: string[] = [];

  for (const entry of entries) {
    const resolvedPath = path.resolve(directoryPath, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(resolvedPath, onReadError)));
      continue;
    }

    if (entry.isFile()) {
      files.push(resolvedPath);
    }
  }

  return files;
};

const listDirectFiles = async (directoryPath: string, onReadError?: () => void): Promise<string[]> => {
  const entries = await readdir(directoryPath, { withFileTypes: true }).catch(() => {
    onReadError?.();
    return [];
  });

  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.resolve(directoryPath, entry.name));
};

// When the watcher is stopped, changes must still be discoverable without parsing workbooks.
export const getPerformanceFolderRevision = async (folders: { pendingDir: string; approvedDir: string }) => {
  const paths = (await Promise.all([listFilesRecursive(folders.pendingDir), listFilesRecursive(folders.approvedDir)]))
    .flat().filter(isSupportedPerformanceFile).sort();
  const hash = createHash("sha256");
  for (const file of paths) {
    const info = await stat(file).catch(() => null);
    hash.update(JSON.stringify([file, info?.size, info?.mtimeMs, info?.ctimeMs]));
  }
  return hash.digest("hex");
};

const createUniqueFileList = (filePaths: string[]) => [...new Set(filePaths.map((filePath) => path.resolve(filePath)))];

const sortPendingFilePaths = (rootDir: string, filePaths: string[]) =>
  [...filePaths].sort((left, right) => {
    const leftMonth = inferScheduleMonthFromPath(left, rootDir);
    const rightMonth = inferScheduleMonthFromPath(right, rootDir);

    return rightMonth.localeCompare(leftMonth) || left.localeCompare(right, "ko");
  });

export const listPendingPerformanceFilePaths = async (input: {
  pendingDir: string;
  scheduleMonth?: string;
  onReadError?: () => void;
}) => {
  let canPruneMissingFiles = true;
  const incomplete = () => { canPruneMissingFiles = false; input.onReadError?.(); };
  const monthParts = splitScheduleMonth(input.scheduleMonth);

  if (monthParts) {
    const yearDirectory = path.join(input.pendingDir, `${monthParts.year}년`);
    const monthDirectories = new Set([`${monthParts.month}월`, `${monthParts.monthNumber}월`]);
    const monthFiles = (await Promise.all(
      [...monthDirectories].map(folder => listFilesRecursive(path.join(yearDirectory, folder), incomplete))
    )).flat();
    const rootFiles = await listDirectFiles(input.pendingDir, incomplete);
    const filePaths = createUniqueFileList([...monthFiles, ...rootFiles])
      .filter(isSupportedPerformanceFile)
      .filter(filePath => {
        const month = inferScheduleMonthFromPath(filePath, input.pendingDir);
        // A renamed reply can still supply its month and site in the worksheet.
        return !month || month === input.scheduleMonth;
      });

    return {
      filePaths: sortPendingFilePaths(input.pendingDir, filePaths),
      canPruneMissingFiles,
      isFullPeriodSync: false
    };
  }

  const filePaths = (await listFilesRecursive(input.pendingDir, incomplete, true)).filter(isSupportedPerformanceFile);

  return {
    filePaths: sortPendingFilePaths(input.pendingDir, filePaths),
    canPruneMissingFiles,
    isFullPeriodSync: true
  };
};

const hasSameFileVersion = (
  detail: Pick<PerformanceFileDetail, "fileSize" | "modifiedTimeMs">,
  fileStats: Stats
) =>
  detail.fileSize === fileStats.size &&
  Math.abs(detail.modifiedTimeMs - fileStats.mtimeMs) < 1;

const getMonthPolicyFingerprint = (scheduleMonth: string): string | null => {
  if (!/^\d{4}-\d{2}$/.test(scheduleMonth)) return null;
  if (!isPolicyHistoryInitialized()) return null;
  const subTimeline = getActivePolicyTimeline("substitute-eligibility");
  const chgTimeline = getActivePolicyTimeline("changed-worker-priority");
  return computeMonthPolicyFingerprint(scheduleMonth, {
    "substitute-eligibility": subTimeline,
    "changed-worker-priority": chgTimeline,
  });
};

// A previous release cached only the first 67 overtime rows. Recheck a long pending source
// once per running application, retaining signed approvals and using the normal intake writes.
const refreshedLongPending = new Map<string, string>();
const pendingCacheVersion = (detail: PerformanceFileDetail) =>
  `${detail.id}:${detail.modifiedTimeMs}:${detail.fileSize}:${detail.entryCount}`;

function storePendingDetail(detail: PerformanceFileDetail): void {
  upsertPerformanceFileDetail(detail);
  if (detail.status !== "error" && detail.templateKind === "schedule-plan" && detail.rowCount > 67) {
    refreshedLongPending.set(detail.filePath, pendingCacheVersion(detail));
  }
}

const canReuseStoredDetail = (detail: PerformanceFileDetail, fileStats: Stats) => {
  if (!hasSameFileVersion(detail, fileStats)) {
    return false;
  }
  if (
    detail.directoryType === "pending" &&
    (detail.isEffective || detail.status === "approved" || detail.status === "rejected")
  ) {
    return false;
  }
  if (detail.directoryType === "pending") {
    if (detail.templateKind === "schedule-plan" && detail.rowCount > 67 &&
        refreshedLongPending.get(detail.filePath) !== pendingCacheVersion(detail)) return false;
    if (detail.entries.some(entry => entry.workDate.slice(0, 7) !== detail.scheduleMonth ||
      (entry.section === "overtime" && entry.startTime !== undefined && entry.startTime === entry.endTime))) return false;
    if (!detail.scheduleMonth || !detail.policyContextFingerprint) {
      return false;
    }
    if (detail.templateKind === "schedule-plan" &&
      (!detail.intakeReview?.roster || detail.intakeReview.key !== getReturnCalendar(detail.scheduleMonth).key)) return false;
    const currentFingerprint = getMonthPolicyFingerprint(detail.scheduleMonth);
    if (!currentFingerprint || detail.policyContextFingerprint !== currentFingerprint) {
      return false;
    }
  }
  return true;
};

const createUnsupportedTemplateMessage = (input: {
  sheetName: string;
  templateKind: PerformanceFileDetail["templateKind"];
}) =>
  [
    "실적 파일 파싱 규격이 일치하지 않습니다.",
    "첫 번째 시트가 '교대 근무 계획표'인 근무표 회신 양식이어야 합니다.",
    `현재 시트: ${input.sheetName || "시트 없음"} / 감지 형식: ${input.templateKind}`
  ].join(" ");

const createSyncIssue = (input: {
  detail?: PerformanceFileDetail;
  filePath: string;
  message: string;
  severity?: PerformanceFileSyncIssue["severity"];
  directoryType?: PerformanceFileSyncIssue["directoryType"];
  scheduleMonth?: string;
}): PerformanceFileSyncIssue => ({
  filePath: input.filePath,
  fileName: path.basename(input.filePath),
  directoryType: input.detail?.directoryType ?? input.directoryType ?? "unknown",
  severity: input.severity ?? "error",
  message: input.message,
  scheduleMonth: input.detail?.scheduleMonth || input.scheduleMonth
});

function collectReturnWarnings(issues: PerformanceFileSyncIssue[], detail: PerformanceFileDetail) {
  if (detail.status === "error") return;
  for (const message of detail.intakeReview?.warnings ?? []) {
    issues.push(createSyncIssue({ detail, filePath: detail.filePath, message, severity: "warning" }));
  }
}

const waitForParsingPace = async (enabled?: boolean) => {
  if (!enabled || performanceParsePaceDelayMs <= 0) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, performanceParsePaceDelayMs));
};

const updatePerformanceFileSyncState = (
  syncId: number,
  patch: Partial<PerformanceFileSyncStateSnapshot>
) => {
  if (syncId <= 0 || activePerformanceSyncId !== syncId) {
    return;
  }

  performanceFileSyncState = {
    ...performanceFileSyncState,
    ...patch,
    updatedAt: new Date().toISOString()
  };
};

const beginPerformanceFileSync = (input: {
  directoryType: PerformanceFileSyncStateSnapshot["directoryType"];
  scheduleMonth?: string;
  message: string;
}) => {
  activePerformanceSyncId += 1;
  const syncId = activePerformanceSyncId;
  const now = new Date().toISOString();

  performanceFileSyncState = {
    status: "scanning",
    directoryType: input.directoryType,
    scheduleMonth: input.scheduleMonth,
    totalCount: 0,
    processedCount: 0,
    parsedCount: 0,
    skippedCount: 0,
    issueCount: 0,
    message: input.message,
    startedAt: now,
    updatedAt: now
  };

  return syncId;
};

const completePerformanceFileSync = (
  syncId: number,
  input: {
    status?: Extract<PerformanceFileSyncStateSnapshot["status"], "completed" | "error">;
    issueCount: number;
    message: string;
  }
) => {
  const completedAt = new Date().toISOString();

  updatePerformanceFileSyncState(syncId, {
    status: input.status ?? "completed",
    currentFileName: undefined,
    currentFilePath: undefined,
    issueCount: input.issueCount,
    message: input.message,
    completedAt
  });
};

export const getPerformanceFileSyncStateSnapshot = (): PerformanceFileSyncStateSnapshot => ({
  ...performanceFileSyncState
});

let performanceWageRevision = 0;
export const invalidatePerformanceWageContext = (): void => { performanceWageRevision += 1; };

export const buildPerformanceFileDetailFromPath = async (input: {
  filePath: string;
  settings: Pick<AppSettings, "pendingDir" | "approvedDir">;
  fileStats?: Stats;
  receivedAt?: string;
  forceReparse?: boolean;
  wageRevisionRetried?: boolean;
  policyRevisionRetried?: boolean;
}): Promise<PerformanceFileDetail | null> => {
  const wageRevision = performanceWageRevision;
  if (!isSupportedPerformanceFile(input.filePath)) {
    return null;
  }

  const fileStats = input.fileStats ?? (await stat(input.filePath).catch(() => null));

  if (!fileStats?.isFile()) {
    return null;
  }

  const state = {
    pendingDir: input.settings.pendingDir,
    approvedDir: input.settings.approvedDir,
    isRunning: false
  };
  const watchEvent = toFileWatchEvent({
    type: "file-added",
    filePath: input.filePath,
    state,
    size: fileStats.size,
    modifiedTimeMs: fileStats.mtimeMs
  });
  const rootDir =
    watchEvent.directoryType === "approved" ? input.settings.approvedDir : input.settings.pendingDir;
  const isApprovedDirectory = watchEvent.directoryType === "approved";
  const existingPathDetail = isSqliteStorageReady()
    ? getStoredPerformanceFileDetailByPath(input.filePath, watchEvent.directoryType)
    : null;
  // 기존 배포 위치가 승인 폴더였던 판도 실제 승인 없는 게시 원본은 실적에서 제외한다.
  if (isApprovedDirectory && !existingPathDetail?.latestApproval && listStoredSchedulePlanExports().some(record => {
    if (!record.publishedPath) return false;
    const candidate = path.resolve(input.filePath).toLowerCase();
    const published = path.resolve(record.publishedPath).toLowerCase();
    const originalName = record.outputFileName.toLowerCase();
    const candidateName = path.basename(candidate).replace(/_dup\d+(?=\.[^.]+$)/i, "");
    return candidate === published || (path.dirname(candidate) === path.dirname(published) && candidateName === originalName);
  })) return null;

  if (
    !input.forceReparse && wageRevision === performanceWageRevision &&
    existingPathDetail &&
    existingPathDetail.directoryType === watchEvent.directoryType &&
    canReuseStoredDetail(existingPathDetail, fileStats)
  ) {
    return existingPathDetail;
  }

  const pathId =
    existingPathDetail?.id ??
    createPerformanceFileId(input.filePath, rootDir, fileStats.mtimeMs);
  const fileId = watchEvent.directoryType === "pending" && isSqliteStorageReady()
    ? pendingPerformanceFileId(pathId, input.filePath) : pathId;
  const existingDetail = isSqliteStorageReady() ? getStoredPerformanceFileDetail(fileId) : null;
  const isReenteredPendingCycle =
    watchEvent.directoryType === "pending" && existingDetail?.directoryType === "approved";
  const receivedAt =
    input.receivedAt ??
    (isReenteredPendingCycle
      ? new Date().toISOString()
      : existingDetail?.receivedAt ?? existingPathDetail?.receivedAt);

  try {
    const inspection = await inspectExcelTemplate(input.filePath);

    if (inspection.templateKind !== "schedule-plan") {
      const metadata = updatePerformanceFileMetadataStatus(
        createPerformanceFileMetadataRecord({
          watchEvent,
          inspection,
          fileSize: fileStats.size,
          modifiedTimeMs: fileStats.mtimeMs,
          receivedAt
        }),
        "error",
        createUnsupportedTemplateMessage({
          sheetName: inspection.sheetName,
          templateKind: inspection.templateKind
        })
      );

      return createDetail({
        metadata,
        fileId,
        previewRows: [],
        entries: [],
        alerts: [
          {
            severity: "error",
            message: metadata.errorMessage ?? "실적 파일 파싱 규격이 일치하지 않습니다."
          }
        ]
      });
    }

    const metadata = createPerformanceFileMetadataRecord({
      watchEvent,
      inspection,
      fileSize: fileStats.size,
      modifiedTimeMs: fileStats.mtimeMs,
      receivedAt
    });

    if (inspection.templateKind === "schedule-plan") {
      const parsed = await parseReturnedSchedulePerformanceFile({
        filePath: input.filePath,
        fileId,
        approvedMonth: existingDetail?.latestApproval ? existingDetail.scheduleMonth : undefined,
        folderMonth: monthlyScheduleFileSiteName(watchEvent.fileName)
          ? inferScheduleMonthFromPath(input.filePath, rootDir) : undefined
      });
      if (wageRevision !== performanceWageRevision) {
        return input.wageRevisionRetried ? null : buildPerformanceFileDetailFromPath({
          ...input, fileStats: undefined, forceReparse: true, wageRevisionRetried: true
        });
      }
      if (parsed.scheduleMonth) {
        const postPolicyFingerprint = getMonthPolicyFingerprint(parsed.scheduleMonth);
        if (
          !postPolicyFingerprint ||
          !parsed.policyContextFingerprint ||
          parsed.policyContextFingerprint !== postPolicyFingerprint
        ) {
          if (!input.policyRevisionRetried) {
            return buildPerformanceFileDetailFromPath({
              ...input,
              fileStats: undefined,
              forceReparse: true,
              policyRevisionRetried: true
            });
          }
          const conflict = new Error("파싱 중 정책 기준이 다시 변경되었습니다. 실적을 다시 조회해 주세요.");
          Object.assign(conflict, { code: "POLICY_CONTEXT_CHANGED" });
          throw conflict;
        }
      }
      const effectiveEntries = parsed.entries.filter(
        (entry) => isPayablePerformanceEntry(entry)
      );
      const effectiveWarningCount =
        parsed.alerts.length +
        effectiveEntries.reduce((sum, entry) => sum + entry.alerts.length, 0);

      return createDetail({
        metadata: {
          ...metadata,
          templateVariant: parsed.templateVariant,
          scheduleMonth: parsed.scheduleMonth,
          siteName: parsed.siteName,
          scheduleKey: parsed.scheduleKey,
          policyContextFingerprint: parsed.policyContextFingerprint,
          intakeReview: isApprovedDirectory ? undefined : parsed.intakeReview,
          entryCount: effectiveEntries.length,
          approvedEntryCount:
            isApprovedDirectory ? existingDetail?.approvedEntryCount ?? effectiveEntries.length : 0,
          warningCount: effectiveWarningCount,
          isEffective: existingDetail?.isEffective ?? false,
          status: isApprovedDirectory
            ? existingDetail?.status ?? "approved"
            : resolvePendingDetailStatus({
                existingDetail: existingDetail ?? (fileId !== pathId ? getStoredPerformanceFileDetail(pathId) : null),
                existingPathDetail,
                fallbackStatus: metadata.status
              })
        },
        fileId,
        previewRows: parsed.previewRows,
        entries: parsed.entries,
        alerts: parsed.alerts
      });
    }

    return createDetail({
      metadata: {
        ...metadata,
        scheduleMonth: "",
        siteName: "",
        scheduleKey: "",
        entryCount: 0,
        approvedEntryCount: isApprovedDirectory ? existingDetail?.approvedEntryCount ?? 0 : 0,
        warningCount: 0,
        isEffective: existingDetail?.isEffective ?? false,
        status: isApprovedDirectory
          ? existingDetail?.status ?? "approved"
          : resolvePendingDetailStatus({
              existingDetail,
              existingPathDetail,
              fallbackStatus: metadata.status
            })
      },
      fileId,
      previewRows: [],
      entries: [],
      alerts: []
    });
  } catch (error) {
    if (existingDetail && getLatestPerformanceApprovalByFileId(existingDetail.id)) {
      const message = getErrorMessage(error);
      return {...existingDetail, status: "error", errorMessage: message, alerts: [{severity: "error", message}]};
    }
    const metadata = updatePerformanceFileMetadataStatus(
      createPerformanceFileMetadataRecord({
        watchEvent,
        fileSize: fileStats.size,
        modifiedTimeMs: fileStats.mtimeMs,
        receivedAt
      }),
      "error",
      getErrorMessage(error)
    );

    return createDetail({
      metadata,
      fileId,
      previewRows: [],
      entries: [],
      alerts: [
        {
          severity: "error",
          message: metadata.errorMessage ?? "실적 파일 처리 중 오류가 발생했습니다."
        }
      ]
    });
  }
};

const repairApprovedSources = (settings: Pick<AppSettings, "pendingDir" | "approvedDir">, month?: string) =>
  repairDisplacedApprovalBindings(settings, month, (filePath, fileStats) =>
    buildPerformanceFileDetailFromPath({filePath, fileStats, settings, forceReparse: true}));

async function skipApprovedCopy(detail: PerformanceFileDetail, settings: Pick<AppSettings, "pendingDir" | "approvedDir">,
  stats: Stats, notify?: (copy: ApprovedPerformanceCopy) => void): Promise<boolean> {
  const copy = await findApprovedPerformanceCopy(detail, settings, stats);
  if (!copy) return false;
  // Older versions could have left a second, unapproved list row. Leave the user's Excel copy on disk.
  const stale = getStoredPerformanceFileDetailByPath(detail.filePath, "pending", {resolveApprovalFields: false});
  if (stale && !deleteStoredPerformanceFile(stale.id)) return false;
  notify?.(copy);
  return true;
}

export const applyPerformanceFileWatchEventToStorage = async (input: {
  type: "file-added" | "file-changed" | "file-removed";
  filePath: string;
  settings: Pick<AppSettings, "pendingDir" | "approvedDir">;
}): Promise<PerformanceFileSyncIssue | null> => {
  if (!isSqliteStorageReady()) {
    return null;
  }

  if (!isSupportedPerformanceFile(input.filePath)) {
    return null;
  }

  const directoryType = toFileWatchEvent({
    type: input.type,
    filePath: input.filePath,
    state: {
      pendingDir: input.settings.pendingDir,
      approvedDir: input.settings.approvedDir,
      isRunning: false
    }
  }).directoryType;

  if (directoryType !== "pending") {
    return null;
  }

  await repairApprovedSources(input.settings);
  if (input.type === "file-removed") {
    refreshedLongPending.delete(input.filePath);
    deleteStoredPerformanceFileByPath(input.filePath, "pending");
    return null;
  }

  const fileStats = await stat(input.filePath).catch(() => null);
  if (!fileStats?.isFile()) return null;
  const detail = await buildPerformanceFileDetailFromPath({
    filePath: input.filePath,
    fileStats,
    settings: input.settings
  });

  if (!detail) {
    return null;
  }

  try {
    if (await skipApprovedCopy(detail, input.settings, fileStats)) return null;
    storePendingDetail(detail);
    return detail.status === "error"
      ? createSyncIssue({
          detail,
          filePath: input.filePath,
          message: detail.errorMessage ?? "실적 파일 파싱 규격이 일치하지 않습니다."
        })
      : null;
  } catch (error) {
    return createSyncIssue({
      detail,
      filePath: input.filePath,
      message: getErrorMessage(error)
    });
  }
};

export const syncPendingPerformanceFilesToStorage = async (input: {
  settings: Pick<AppSettings, "pendingDir" | "approvedDir">;
  scheduleMonth?: string;
  forceReparse?: boolean;
  showProgress?: boolean;
  paceParsing?: boolean;
  onApprovedCopy?: (copy: ApprovedPerformanceCopy) => void;
}): Promise<PerformanceFileSyncIssue[]> => {
  if (!isSqliteStorageReady()) {
    return [];
  }

  const syncId = input.showProgress
    ? beginPerformanceFileSync({
        directoryType: "pending",
        scheduleMonth: input.scheduleMonth,
        message: input.scheduleMonth
          ? `${input.scheduleMonth} 승인대기 폴더를 확인하는 중입니다.`
          : "승인대기 폴더 전체를 확인하는 중입니다."
      })
    : 0;
  const scanResult = await listPendingPerformanceFilePaths({
    pendingDir: input.settings.pendingDir,
    scheduleMonth: input.scheduleMonth
  });
  const filePaths = scanResult.filePaths;
  const activeFileIds = new Set<string>();
  const issues = await repairApprovedSources(input.settings, input.scheduleMonth);
  if (!scanResult.canPruneMissingFiles) issues.push(createSyncIssue({
    filePath:input.settings.pendingDir, directoryType:"pending", scheduleMonth:input.scheduleMonth,
    message:"대기 폴더를 모두 읽지 못해 기존 접수 내역을 유지했습니다. 운영 관리에서 폴더 위치와 접근 권한을 확인한 뒤 다시 조회하세요."
  }));
  const parseLimit = scanResult.isFullPeriodSync ? fullPendingSyncParseLimit : Number.POSITIVE_INFINITY;
  let parsedNewFileCount = 0;
  let parsedFileCount = 0;
  let processedCount = 0;
  let skippedCount = 0;
  let reportedParseLimit = false;

  if (input.showProgress) {
    updatePerformanceFileSyncState(syncId, {
      status: "parsing",
      totalCount: filePaths.length,
      message:
        filePaths.length > 0
          ? `승인대기 Excel ${filePaths.length}개를 순서대로 확인합니다.`
          : "확인할 승인대기 Excel 파일이 없습니다."
    });
  }

  try {
    for (const filePath of filePaths) {
      updatePerformanceFileSyncState(syncId, {
        currentFileName: path.basename(filePath),
        currentFilePath: filePath,
        message: `${path.basename(filePath)} 파일을 확인하는 중입니다.`
      });

      const fileStats = await stat(filePath).catch((error:NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
          scanResult.canPruneMissingFiles = false;
          issues.push(createSyncIssue({filePath, directoryType:"pending", scheduleMonth:input.scheduleMonth,
            message:"파일을 읽지 못했습니다. 엑셀을 닫고 파일 접근 권한을 확인한 뒤 다시 조회하세요."}));
        }
        return null;
      });

      if (!fileStats?.isFile()) {
        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          message: `${path.basename(filePath)} 파일을 건너뛰었습니다.`
        });
        continue;
      }

      const existingPathDetail = getStoredPerformanceFileDetailByPath(filePath, "pending", {
        resolveApprovalFields: false,
        resolveEntryApprovalStatus: false
      });
      const isKnownChangedFile = Boolean(
        existingPathDetail && (input.forceReparse || !canReuseStoredDetail(existingPathDetail, fileStats))
      );

      if (existingPathDetail && !input.forceReparse && canReuseStoredDetail(existingPathDetail, fileStats)) {
        if (await skipApprovedCopy(existingPathDetail, input.settings, fileStats, input.onApprovedCopy)) {
          skippedCount++; processedCount++;
          updatePerformanceFileSyncState(syncId, {processedCount, skippedCount});
          continue;
        }
        activeFileIds.add(existingPathDetail.id);
        if (input.scheduleMonth && existingPathDetail.scheduleMonth && existingPathDetail.scheduleMonth !== input.scheduleMonth) {
          skippedCount++; processedCount++;
          updatePerformanceFileSyncState(syncId, {processedCount, skippedCount});
          continue;
        }
        collectReturnWarnings(issues, existingPathDetail);

        if (existingPathDetail.status === "error" && existingPathDetail.errorMessage) {
          issues.push(
            createSyncIssue({
              detail: existingPathDetail,
              filePath,
              message: existingPathDetail.errorMessage
            })
          );
        }

        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          issueCount: issues.length,
          message: `${path.basename(filePath)} 파일은 변경이 없어 기존 분석 결과를 사용합니다.`
        });
        continue;
      }

      if (!isKnownChangedFile && parsedNewFileCount >= parseLimit) {
        if (!reportedParseLimit) {
          issues.push(
            createSyncIssue({
              filePath: input.settings.pendingDir,
              directoryType: "pending",
              severity: "warning",
              scheduleMonth: input.scheduleMonth,
              message: [
                "전체 기간 승인대기 조회에서 새 파일 파싱을 일부 중단했습니다.",
                `성능 보호를 위해 한 번에 최대 ${fullPendingSyncParseLimit}개 파일만 새로 분석합니다.`,
                "연도와 월을 선택한 뒤 새로고침하면 해당 월 폴더를 우선 분석합니다."
              ].join(" ")
            })
          );
          reportedParseLimit = true;
        }

        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          issueCount: issues.length,
          message: "전체 기간 성능 보호 기준에 따라 나머지 파일은 이번 조회에서 건너뜁니다."
        });
        continue;
      }

      if (!isKnownChangedFile) {
        parsedNewFileCount += 1;
      }
      await waitForParsingPace(input.paceParsing);

      const detail = await buildPerformanceFileDetailFromPath({
        filePath,
        fileStats,
        settings: input.settings,
        forceReparse: input.forceReparse
      });
      parsedFileCount += 1;

      if (!detail || (input.scheduleMonth && detail.scheduleMonth && detail.scheduleMonth !== input.scheduleMonth)) {
        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          message: `${path.basename(filePath)} 파일은 실적 파일 대상이 아니어서 건너뛰었습니다.`
        });
        continue;
      }

      activeFileIds.add(detail.id);

      try {
        if (await skipApprovedCopy(detail, input.settings, fileStats, input.onApprovedCopy)) {
          if (!isKnownChangedFile) parsedNewFileCount--;
          skippedCount++; processedCount++;
          updatePerformanceFileSyncState(syncId, {processedCount, skippedCount});
          continue;
        }
        storePendingDetail(detail);
        collectReturnWarnings(issues, detail);

        if (detail.status === "error") {
          issues.push(
            createSyncIssue({
              detail,
              filePath,
              message: detail.errorMessage ?? "실적 파일 파싱 규격이 일치하지 않습니다."
            })
          );
        }
      } catch (error) {
        issues.push(
          createSyncIssue({
            detail,
            filePath,
            message: getErrorMessage(error)
          })
        );
      }

      processedCount += 1;
      updatePerformanceFileSyncState(syncId, {
        processedCount,
        parsedCount: parsedFileCount,
        issueCount: issues.length,
        message: `${path.basename(filePath)} 파일 분석을 완료했습니다.`
      });
      await waitForParsingPace(input.paceParsing);
    }

    if (scanResult.canPruneMissingFiles) {
      listStoredPerformanceFileDetails(
        {
          directoryTypes: ["pending"],
          scheduleMonth: input.scheduleMonth
        },
        {
          resolveApprovalFields: false,
          resolveEntryApprovalStatus: false
        }
      )
        .filter(
          (detail) =>
            detail.status !== "approved" &&
            detail.status !== "rejected" &&
            !activeFileIds.has(detail.id)
        )
        .forEach((detail) => {
          deleteStoredPerformanceFile(detail.id);
        });
    }

    completePerformanceFileSync(syncId, {
      issueCount: issues.length,
      message:
        issues.length > 0
          ? `승인대기 파일 확인이 끝났습니다. 확인 필요 ${issues.length}건이 있습니다.`
          : "승인대기 파일 확인이 끝났습니다."
    });

    return issues;
  } catch (error) {
    completePerformanceFileSync(syncId, {
      status: "error",
      issueCount: issues.length,
      message: getErrorMessage(error)
    });
    throw error;
  }
};

const sourceEntryKeys = (detail: PerformanceFileDetail): string[] | null => {
  if (!detail.entries.length || detail.entries.some(entry => !entry.sourceSignature || !entry.logicalKey)) return null;
  return detail.entries.map(entry => JSON.stringify([entry.logicalKey, entry.sourceSignature])).sort();
};

const reconnectMissingApprovedSource = async (
  detail: PerformanceFileDetail,
  approvedRoot: string,
  parsedStats: Stats
): Promise<boolean> => {
  if (detail.status === "error") return false;
  const sourceKeys = sourceEntryKeys(detail);
  if (!sourceKeys) return false;
  try {
    const [rootPath, sourcePath, sourceStats] = await Promise.all([
      realpath(approvedRoot), realpath(detail.filePath), lstat(detail.filePath)
    ]);
    const relative = path.relative(rootPath, sourcePath);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
      sourceStats.isSymbolicLink() || !sourceStats.isFile() || sourceStats.size !== parsedStats.size ||
      sourceStats.mtimeMs !== parsedStats.mtimeMs || sourceStats.ctimeMs !== parsedStats.ctimeMs) return false;

    const matches = listStoredPerformanceFileDetails({
      directoryTypes: ["approved"], statuses: ["approved"], scheduleMonth: detail.scheduleMonth
    }, { resolveApprovalFields: false, resolveEntryApprovalStatus: false }).filter(old => {
      if (!old.isEffective || old.fileName.toLowerCase() !== detail.fileName.toLowerCase() ||
        old.scheduleKey !== detail.scheduleKey || old.siteName !== detail.siteName ||
        old.fileSize !== detail.fileSize || Math.abs(old.modifiedTimeMs - detail.modifiedTimeMs) > 1) return false;
      const oldKeys = sourceEntryKeys(old);
      return oldKeys?.length === sourceKeys.length && oldKeys.every((key, i) => key === sourceKeys[i]);
    });
    if (matches.length !== 1) return false;
    const old = matches[0]!;
    try {
      await stat(old.filePath);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    return relinkStoredApprovedPerformanceFilePath({ fileId: old.id, previousPath: old.filePath, newPath: detail.filePath });
  } catch {
    // Unreadable or unsafe paths never qualify as a missing original with a verified replacement.
    return false;
  }
};

export const syncApprovedPerformanceFilesToStorage = async (input: {
  settings: Pick<AppSettings, "pendingDir" | "approvedDir">;
  scheduleMonth?: string;
  showProgress?: boolean;
  paceParsing?: boolean;
  forceReparse?: boolean;
}): Promise<PerformanceFileSyncIssue[]> => {
  if (!isSqliteStorageReady()) {
    return [];
  }

  const syncId = input.showProgress
    ? beginPerformanceFileSync({
        directoryType: "approved",
        scheduleMonth: input.scheduleMonth,
        message: input.scheduleMonth
          ? `${input.scheduleMonth} 승인완료 보관본을 확인하는 중입니다.`
          : "승인완료 보관본 전체를 확인하는 중입니다."
      })
    : 0;
  const targetDirectory = input.scheduleMonth
    ? buildApprovedPerformanceArchiveDirectory(input.settings.approvedDir, {
        scheduleMonth: input.scheduleMonth
      })
    : input.settings.approvedDir;
  const filePaths = (await listFilesRecursive(targetDirectory)).filter(isSupportedPerformanceFile);
  const relocationFilePaths = input.scheduleMonth
    ? (await listFilesRecursive(input.settings.approvedDir)).filter(isSupportedPerformanceFile)
    : filePaths;
  const relocationNameCounts = new Map<string, number>();
  for (const filePath of relocationFilePaths) {
    const fileName = path.basename(filePath).toLowerCase();
    relocationNameCounts.set(fileName, (relocationNameCounts.get(fileName) ?? 0) + 1);
  }
  const issues = await repairApprovedSources(input.settings, input.scheduleMonth);
  let processedCount = 0;
  let parsedCount = 0;
  let skippedCount = 0;

  if (input.showProgress) {
    updatePerformanceFileSyncState(syncId, {
      status: "parsing",
      totalCount: filePaths.length,
      message:
        filePaths.length > 0
          ? `승인완료 Excel ${filePaths.length}개를 순서대로 확인합니다.`
          : "확인할 승인완료 Excel 파일이 없습니다."
    });
  }

  try {
    for (const filePath of filePaths) {
      let reusableApprovedDetailMissingSourceSignature: PerformanceFileDetail | null = null;

      updatePerformanceFileSyncState(syncId, {
        currentFileName: path.basename(filePath),
        currentFilePath: filePath,
        message: `${path.basename(filePath)} 파일을 확인하는 중입니다.`
      });

      const fileStats = await stat(filePath).catch(() => null);

      if (!fileStats?.isFile()) {
        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          message: `${path.basename(filePath)} 파일을 건너뛰었습니다.`
        });
        continue;
      }

      const existingPathDetail = getStoredPerformanceFileDetailByPath(filePath, "approved", {
        resolveApprovalFields: false,
        resolveEntryApprovalStatus: false
      });

      // A source can only reconnect when exactly one archive workbook has its name.
      const hasRelocationCandidate = relocationNameCounts.get(path.basename(filePath).toLowerCase()) === 1 &&
        hasOtherEffectiveApprovedPerformanceSource(filePath, input.scheduleMonth);
      if (existingPathDetail && !hasRelocationCandidate && !input.forceReparse && canReuseStoredDetail(existingPathDetail, fileStats)) {
        backfillPerformanceApprovalSnapshotSourceSignatures(existingPathDetail);

        if (!hasApprovedSnapshotMissingSourceSignature(existingPathDetail.id)) {
          if (existingPathDetail.status === "error" && existingPathDetail.errorMessage) {
            issues.push(
              createSyncIssue({
                detail: existingPathDetail,
                filePath,
                message: existingPathDetail.errorMessage
              })
            );
          }

          skippedCount += 1;
          processedCount += 1;
          updatePerformanceFileSyncState(syncId, {
            processedCount,
            skippedCount,
            issueCount: issues.length,
            message: `${path.basename(filePath)} 파일은 변경이 없어 기존 분석 결과를 사용합니다.`
          });
          continue;
        }

        reusableApprovedDetailMissingSourceSignature = existingPathDetail;
      }

      await waitForParsingPace(input.paceParsing);

      const detail = await buildPerformanceFileDetailFromPath({
        filePath,
        fileStats,
        settings: input.settings,
        forceReparse: input.forceReparse || hasRelocationCandidate || Boolean(reusableApprovedDetailMissingSourceSignature)
      });

      if (!detail) {
        skippedCount += 1;
        processedCount += 1;
        updatePerformanceFileSyncState(syncId, {
          processedCount,
          skippedCount,
          message: `${path.basename(filePath)} 파일은 실적 파일 대상이 아니어서 건너뛰었습니다.`
        });
        continue;
      }

      try {
        if (relocationNameCounts.get(detail.fileName.toLowerCase()) === 1 &&
            await reconnectMissingApprovedSource(detail, input.settings.approvedDir, fileStats)) {
          processedCount += 1;
          parsedCount += 1;
          updatePerformanceFileSyncState(syncId, { processedCount, parsedCount, message: `${detail.fileName} 승인 원본 연결을 복구했습니다.` });
          continue;
        }
        const sourceBackfillDetail = reusableApprovedDetailMissingSourceSignature
          ? {
              id: reusableApprovedDetailMissingSourceSignature.id,
              entries: detail.entries
            }
          : detail;

        if (reusableApprovedDetailMissingSourceSignature) {
          backfillPerformanceApprovalSnapshotSourceSignatures(sourceBackfillDetail);
        }

        if (detail.status === "error" && existingPathDetail && getLatestPerformanceApprovalByFileId(existingPathDetail.id)) {
          issues.push(createSyncIssue({detail, filePath, message: detail.errorMessage ?? "승인 원본을 읽지 못했습니다. 기존 승인·계산 이력은 보존했습니다."}));
          processedCount += 1;
          continue;
        }
        upsertPerformanceFileDetail(detail, {
          allowApprovedSourceRebaseline: Boolean(input.forceReparse)
        });
        rebaselinePerformanceApprovalSnapshotScheduleEntries(sourceBackfillDetail);
        backfillPerformanceApprovalSnapshotSourceSignatures(sourceBackfillDetail);

        if (detail.status === "error") {
          issues.push(
            createSyncIssue({
              detail,
              filePath,
              message: detail.errorMessage ?? "실적 파일 파싱 규격이 일치하지 않습니다."
            })
          );
        }
      } catch (error) {
        issues.push(
          createSyncIssue({
            detail,
            filePath,
            message: getErrorMessage(error)
          })
        );
      }

      processedCount += 1;
      parsedCount += 1;
      updatePerformanceFileSyncState(syncId, {
        processedCount,
        parsedCount,
        issueCount: issues.length,
        message: `${path.basename(filePath)} 파일 확인을 완료했습니다.`
      });
      await waitForParsingPace(input.paceParsing);
    }

    completePerformanceFileSync(syncId, {
      issueCount: issues.length,
      message:
        issues.length > 0
          ? `승인완료 파일 확인이 끝났습니다. 확인 필요 ${issues.length}건이 있습니다.`
          : "승인완료 파일 확인이 끝났습니다."
    });

    return issues;
  } catch (error) {
    completePerformanceFileSync(syncId, {
      status: "error",
      issueCount: issues.length,
      message: getErrorMessage(error)
    });
    throw error;
  }
};
