import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  isPayablePerformanceEntry,
  type ApprovedPerformanceCopy,
  type PerformanceFileDetail,
  type PerformanceFileSyncIssue
} from "../../shared/domain/performance-file";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import { getPerformanceApprovalHistoryByFileId } from "./performance-approval-service";
import { buildApprovedPerformanceArchiveDirectory } from "./performance-file-archive-service";
import {
  countApprovalBackedPerformanceEntries, deleteStoredPerformanceFile, getStoredPerformanceFileDetail,
  getStoredPerformanceFileDetailByPath, upsertPerformanceFileDetail
} from "./performance-file-storage-service";
import { getSqliteDatabase } from "./sqlite-storage-service";

type Folders = {pendingDir: string; approvedDir: string};

// A pending path and timestamp can be reused even while the original ID is still referenced by payroll.
export function pendingPerformanceFileId(candidate: string, filePath: string): string {
  const db = getSqliteDatabase();
  if (!db) return candidate;
  const reserved = db.prepare(`SELECT 1 FROM performance_files WHERE id = ?
      AND (directory_type = 'approved' OR is_effective = 1 OR file_path <> ? COLLATE NOCASE)
    UNION ALL SELECT 1 FROM performance_approvals a WHERE a.file_id = ? AND NOT EXISTS
      (SELECT 1 FROM performance_files f WHERE f.id = a.file_id) LIMIT 1`);
  let id = candidate;
  for (let revision = 2; reserved.get(id, filePath, id); revision++) id = candidate + "::reply-" + revision;
  return id;
}

const sameStat = (a: Stats, b: Stats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function regularFileIn(root: string, file: string): Promise<Stats | null> {
  try {
    const [base, actual, info] = await Promise.all([realpath(root), realpath(file), lstat(file)]);
    const relative = path.relative(base, actual);
    return info.isFile() && relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
      ? info : null;
  } catch { return null; }
}

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function matchesApprovedEntries(fileId: string, intake: PerformanceFileDetail): boolean {
  const savedEntries = new Map<string, string | undefined>();
  for (const record of getPerformanceApprovalHistoryByFileId(fileId)) {
    if (savedEntries.has(record.logicalKey)) continue;
    if (record.decision !== "approved") return false;
    savedEntries.set(record.logicalKey, parsePerformanceApprovalSnapshot(record.snapshotJson)?.entry.sourceSignature);
  }
  const entries = intake.entries.filter(isPayablePerformanceEntry);
  return entries.length > 0 && entries.length === savedEntries.size && entries.every(entry =>
    savedEntries.has(entry.logicalKey) && (!savedEntries.get(entry.logicalKey) || savedEntries.get(entry.logicalKey) === entry.sourceSignature));
}

export async function findApprovedPerformanceCopy(
  detail: PerformanceFileDetail, settings: Folders, parsedStats: Stats
): Promise<ApprovedPerformanceCopy | null> {
  const db = getSqliteDatabase();
  if (!db || detail.directoryType !== "pending" || !detail.scheduleKey || !detail.siteName ||
      !detail.scheduleMonth || detail.status === "error" || detail.status === "rejected") return null;
  // A partially processed return or a deliberate rejection still needs its own workflow.
  if (db.prepare("SELECT 1 FROM performance_approvals WHERE file_id = ? LIMIT 1").get(detail.id)) return null;
  const sources = db.prepare(`SELECT f.id, f.file_path FROM performance_files f
    WHERE f.directory_type = 'approved' AND f.status = 'approved' AND f.schedule_key = ?
      AND f.schedule_month = ? AND f.site_name = ? AND f.file_size = ?
      AND f.entry_count > 0 AND f.approved_entry_count = f.entry_count
      AND EXISTS (SELECT 1 FROM performance_approvals a JOIN allowance_calculations c
        ON c.performance_approval_id = a.id WHERE a.file_id = f.id AND a.decision = 'approved')
      AND NOT EXISTS (SELECT 1 FROM allowance_calculations c WHERE c.file_id = f.id AND c.status = 'rejected')
    ORDER BY f.is_effective DESC`).all(detail.scheduleKey, detail.scheduleMonth, detail.siteName, parsedStats.size);
  if (!sources.length) return null;
  const incoming = await regularFileIn(settings.pendingDir, detail.filePath);
  if (!incoming || !sameStat(incoming, parsedStats)) return null;
  const incomingHash = await digest(detail.filePath).catch(() => null);
  if (!incomingHash) return null;
  for (const candidate of sources) {
    const file = String(candidate.file_path);
    const archived = await regularFileIn(settings.approvedDir, file);
    if (!archived || archived.size !== incoming.size) continue;
    const archivedHash = await digest(file).catch(() => null);
    if (archivedHash !== incomingHash) continue;
    const [stillArchived, stillPending] = await Promise.all([
      regularFileIn(settings.approvedDir, file), regularFileIn(settings.pendingDir, detail.filePath)
    ]);
    const valid = db.prepare("SELECT 1 FROM performance_files WHERE id = ? AND file_path = ? AND directory_type = 'approved' AND status = 'approved'").get(candidate.id, file);
    if (valid && stillArchived && sameStat(archived, stillArchived) && stillPending && sameStat(incoming, stillPending)
        && matchesApprovedEntries(String(candidate.id), detail)) {
      return { fileName: detail.fileName, scheduleMonth: detail.scheduleMonth, siteName: detail.siteName };
    }
  }
  return null;
}

interface DisplacedApproval { file_id: string; file_name: string; schedule_key: string; month: string; }

// Older scans could overwrite the original file row, then prune it when the copy was removed.
// Restore the file/entry binding only. The approvals and financial tables are never rewritten.
function restoreApprovalBinding(archive: PerformanceFileDetail, old: DisplacedApproval): boolean {
  const db = getSqliteDatabase()!;
  const owner = getStoredPerformanceFileDetail(old.file_id);
  if (owner && (owner.directoryType !== "pending" || !owner.isEffective || owner.scheduleKey !== old.schedule_key)) return false;
  const shell = getStoredPerformanceFileDetailByPath(archive.filePath, "approved");
  if (shell && (shell.isEffective || shell.latestApproval || shell.status !== "parsed")) return false;
  if (db.prepare("SELECT 1 FROM performance_files WHERE schedule_key = ? AND is_effective = 1 AND id <> ?").get(old.schedule_key, old.file_id)) return false;
  const history = getPerformanceApprovalHistoryByFileId(old.file_id);
  const snapshots = new Map<string, NonNullable<ReturnType<typeof parsePerformanceApprovalSnapshot>>>();
  const version = "::" + archive.fileSize + "::" + Math.trunc(archive.modifiedTimeMs);
  for (const approval of history) {
    // History is newest first. A later rejection or unproven source cannot authorize repair.
    if (snapshots.has(approval.logicalKey)) continue;
    const saved = parsePerformanceApprovalSnapshot(approval.snapshotJson);
    if (approval.decision !== "approved" || !saved || saved.fileId !== old.file_id || saved.entry.id !== approval.entryId ||
        saved.entry.performanceFileId !== old.file_id || saved.entry.logicalKey !== approval.logicalKey ||
        saved.scheduleKey !== archive.scheduleKey || saved.scheduleMonth !== archive.scheduleMonth || saved.siteName !== archive.siteName ||
        !saved.duplicateKey.endsWith(version) || !saved.entry.sourceSignature) return false;
    snapshots.set(approval.logicalKey, saved);
  }
  const payable = archive.entries.filter(isPayablePerformanceEntry);
  if (!payable.length || payable.length !== snapshots.size || new Set(payable.map(e => e.logicalKey)).size !== payable.length) return false;
  if (!payable.every(entry => {
    const saved = snapshots.get(entry.logicalKey)?.entry;
    return saved && saved.sourceSignature === entry.sourceSignature && saved.employeeCode === entry.employeeCode &&
      saved.workDate === entry.workDate && saved.sourceRowNumber === entry.sourceRowNumber;
  })) return false;
  const entries = archive.entries.map(entry => snapshots.get(entry.logicalKey)?.entry ?? {
    ...entry, performanceFileId: old.file_id, id: old.file_id + entry.id.slice(archive.id.length)
  });
  if (countApprovalBackedPerformanceEntries(entries) !== payable.length) return false;
  if (owner && (owner.entryCount !== payable.length || !matchesApprovedEntries(old.file_id, owner) ||
      countApprovalBackedPerformanceEntries(owner.entries) !== payable.length)) return false;
  db.exec("SAVEPOINT restore_approved_binding");
  try {
    if (shell && !deleteStoredPerformanceFile(shell.id)) {
      db.exec("RELEASE restore_approved_binding");
      return false;
    }
    const saved = snapshots.values().next().value!;
    if (owner) {
      db.prepare(`UPDATE performance_files SET directory_type='approved', status='approved', file_path=?,
        approved_entry_count=entry_count, received_at=? WHERE id=?`).run(archive.filePath, saved.receivedAt, old.file_id);
    } else {
      upsertPerformanceFileDetail({ ...archive, id: old.file_id, entries, receivedAt: saved.receivedAt,
        status: "approved", isEffective: true, approvedEntryCount: payable.length, entryCount: payable.length });
    }
    db.exec("RELEASE restore_approved_binding");
    return true;
  } catch (error) {
    db.exec("ROLLBACK TO restore_approved_binding; RELEASE restore_approved_binding");
    throw error;
  }
}

export async function repairDisplacedApprovalBindings(
  settings: Folders, month: string | undefined, parseArchive: (file: string, info: Stats) => Promise<PerformanceFileDetail | null>
): Promise<PerformanceFileSyncIssue[]> {
  const db = getSqliteDatabase();
  if (!db) return [];
  const displaced = db.prepare(`SELECT DISTINCT a.file_id, a.file_name, a.schedule_key, substr(a.work_date,1,7) AS month
    FROM performance_approvals a JOIN allowance_calculations c ON c.performance_approval_id = a.id
    LEFT JOIN performance_files f ON f.id = a.file_id
    WHERE a.decision = 'approved' AND (f.id IS NULL OR (f.directory_type='pending' AND f.is_effective=1))
      AND (? IS NULL OR substr(a.work_date,1,7) = ?)`).all(month ?? null, month ?? null) as unknown as DisplacedApproval[];
  const issues: PerformanceFileSyncIssue[] = [];
  for (const old of displaced) {
    const dir = buildApprovedPerformanceArchiveDirectory(settings.approvedDir, {scheduleMonth: old.month});
    const names = await readdir(dir).catch(() => [] as string[]);
    const matching = names.filter(name => name.replace(/_dup\d+(?=\.[^.]+$)/i, "").toLowerCase() === old.file_name.toLowerCase());
    if (matching.length === 1 && displaced.filter(item => item.schedule_key === old.schedule_key).length === 1) {
      const file = path.join(dir, matching[0]!);
      const info = await regularFileIn(settings.approvedDir, file);
      if (info) {
        const archive = await parseArchive(file, info);
        const current = await regularFileIn(settings.approvedDir, file);
        if (archive && archive.status !== "error" && archive.directoryType === "approved" && archive.scheduleKey === old.schedule_key &&
            current && sameStat(info, current)) {
          try {
            if (restoreApprovalBinding(archive, old)) continue;
          } catch {
            // The savepoint rolled back. Keep checking unaffected files and surface this source below.
          }
        }
      }
    }
    issues.push({filePath: dir, fileName: old.file_name, directoryType: "approved", scheduleMonth: old.month, severity: "warning",
      unlinkedApprovalScheduleKey: old.schedule_key,
      message: old.month + " 승인 이력은 보존되어 있지만 원본과 연결되지 않았습니다. 중복 승인하지 마세요. 승인완료 폴더에서 승인 당시의 회신 원본을 확인한 뒤 다시 조회해 주세요."});
  }
  return issues;
}
