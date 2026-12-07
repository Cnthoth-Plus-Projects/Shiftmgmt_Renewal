import type { JsonDatabaseRestoreSummary } from "../shared/bridge/contracts";

const STORAGE_KEY = "shiftmgmt.restore-completed";
export interface RestoreCompletionNotice {
  completedAt: string;
  tableCount: number;
  pendingLegacyIdentityCount?: number;
  reviewRequested?: true;
}
let pendingNotice: RestoreCompletionNotice | null = null;
const completionListeners = new Set<(notice: RestoreCompletionNotice) => void>();

const sanitizePendingCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

/** 인증정보 없이 같은 탭의 복원 완료 안내(민감정보 제외)만 재로그인까지 보존한다. */
export function rememberRestoreCompletion(
  summary: Pick<JsonDatabaseRestoreSummary, "completedAt" | "tableResults" | "pendingLegacyIdentityCount">
): void {
  const pendingLegacyIdentityCount = sanitizePendingCount(summary.pendingLegacyIdentityCount);
  pendingNotice = {
    completedAt: summary.completedAt,
    tableCount: summary.tableResults.length,
    ...(pendingLegacyIdentityCount !== undefined ? { pendingLegacyIdentityCount } : {})
  };
  persistNotice(pendingNotice);
  for (const listener of completionListeners) listener(pendingNotice);
}

/** 화면이 열려 있는 동안 뒤늦게 도착하는 복원 결과를 전달한다. */
export function subscribeRestoreCompletion(listener: (notice: RestoreCompletionNotice) => void): () => void {
  completionListeners.add(listener);
  return () => { completionListeners.delete(listener); };
}

function persistNotice(notice: RestoreCompletionNotice): void {
  try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(notice)); } catch { /* 저장소가 막힌 경우 현재 화면의 안내는 유지한다. */ }
}

export function getRestoreCompletion(): RestoreCompletionNotice | null {
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(STORAGE_KEY);
  } catch { return pendingNotice; }
  if (!raw) return pendingNotice = null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null &&
        "completedAt" in value && typeof value.completedAt === "string" && Number.isFinite(Date.parse(value.completedAt)) &&
        "tableCount" in value && typeof value.tableCount === "number" && Number.isInteger(value.tableCount) && value.tableCount > 0) {
      const pendingLegacyIdentityCount =
        "pendingLegacyIdentityCount" in value ? sanitizePendingCount(value.pendingLegacyIdentityCount) : undefined;
      return pendingNotice = {
        completedAt: value.completedAt,
        tableCount: value.tableCount,
        ...(pendingLegacyIdentityCount !== undefined ? { pendingLegacyIdentityCount } : {}),
        ...(pendingLegacyIdentityCount !== undefined && "reviewRequested" in value && value.reviewRequested === true ? { reviewRequested: true } : {})
      };
    }
    clearRestoreCompletion();
    return null;
  } catch { clearRestoreCompletion(); return null; }
}

export function clearRestoreCompletion(): void {
  pendingNotice = null;
  try { window.sessionStorage.removeItem(STORAGE_KEY); } catch { /* 화면 내 안내도 함께 정리한다. */ }
}
