import { isCorrectionEvidence, validateCorrectionEvidence } from "./performance-correction";
import { createHash } from "node:crypto";
import type { AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import type { WorkConfirmation } from "../../shared/domain/performance-file";
import { getSqliteDatabase } from "./sqlite-storage-service";

// These are business records in the backed-up settings table, independent of temporary print retry markers.
const filesPrefix = "close_documents_v1:";
const workPrefix = "close_work_v1:";
const hashPattern = /^[a-f0-9]{64}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const nonempty = (text: unknown) => typeof text === "string" && !!text.trim();
const validTime = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const archivedKey = (entry: WorkConfirmation) =>
  workPrefix + "cancelled:" + digest([entry.key, entry.confirmationId ?? entry.confirmedAt]);
export const isCloseEvidence = (key: string) => isCorrectionEvidence(key) || key.startsWith(filesPrefix) || key.startsWith(workPrefix);

export function validateCloseEvidence(key: string, value: string) {
  if (isCorrectionEvidence(key)) { validateCorrectionEvidence(key,value); return; }
  const data = JSON.parse(value);
  if (key.startsWith(filesPrefix)) {
    if (/^[a-f0-9-]{36}$/.test(key.slice(filesPrefix.length)) && Array.isArray(data) && data.length === 4 &&
      data.every(v => typeof v === "string" && hashPattern.test(v))) return;
  } else if (key.startsWith(workPrefix) && data && typeof data.key === "string" &&
    hashPattern.test(data.key) &&
    (data.noPaymentCode === undefined || (nonempty(data.noPaymentCode) && data.months?.length === 1)) &&
    (data.confirmationId === undefined || (typeof data.confirmationId === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.confirmationId))) &&
    Array.isArray(data.months) && data.months.length >= 1 && data.months.length <= 2 &&
    data.months.every((m:unknown) => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) &&
    [data.label,data.guide,data.reviewer,data.reviewerId].every(nonempty) && validTime(data.confirmedAt)) {
    if (data.cancelled === undefined && key === workPrefix + data.key) return;
    if (data.cancelled && nonempty(data.cancelled.reviewerId) && nonempty(data.cancelled.reviewer) &&
      validTime(data.cancelled.at) && key === archivedKey(data)) return;
  }
  throw new Error("출력 문서 또는 근무 확인 이력을 읽을 수 없습니다.");
}

function insert(key: string, value: unknown, time: string) {
  const db = getSqliteDatabase();
  if (!db) throw new Error("확인 이력을 저장할 수 없습니다.");
  const json = JSON.stringify(value);
  validateCloseEvidence(key,json);
  db.prepare("INSERT INTO app_setting_entries (setting_key,value,updated_at) VALUES (?,?,?)").run(key,json,time);
}

const documentBinding = (r: AllowanceDocumentExportRecord) => digest([
  r.id, r.workMonth, r.outputFormat, [...r.calculationIds].sort(), r.calculationCount, r.employeeCount,
  r.totalAllowanceAmount, r.proposalFileName, r.attachment1FileName, r.attachment2FileName, r.exportedAt
]);

export function recordDocumentHashes(record: AllowanceDocumentExportRecord, hashes: string[]) {
  insert(filesPrefix + record.id, [documentBinding(record), ...hashes], record.exportedAt);
}

export function documentHashes(record: AllowanceDocumentExportRecord) {
  const key = filesPrefix + record.id;
  const row = getSqliteDatabase()?.prepare("SELECT value FROM app_setting_entries WHERE setting_key=?").get(key);
  if (!row) return undefined;
  try {
    validateCloseEvidence(key,String(row.value));
    const [binding,...hashes] = JSON.parse(String(row.value)) as string[];
    if (binding === documentBinding(record)) return hashes;
  } catch { /* A damaged binding cannot be treated as a legacy print. */ }
  return null;
}

// A no-payment note belongs to this person and these exact prior payments and returns.
export function noPaymentReviewKey(month:string, personId:string, code:string, prior:string[], replies:string[]) {
  return digest(["no-payment-v1",month,personId,code,prior.sort(),replies.sort()]);
}

export function saveWorkConfirmation(value: WorkConfirmation) {
  insert(workPrefix + value.key,value,value.confirmedAt);
}

// Atomically archive just the selected confirmation. A later confirmation for the same
// warning has a different id, so an old dialog cannot cancel it.
export function archiveWorkConfirmation(month: string, key: string, confirmationId: string,
  cancelled: NonNullable<WorkConfirmation["cancelled"]>): WorkConfirmation | undefined {
  const db = getSqliteDatabase();
  if (!db) throw new Error("확인 이력을 읽을 수 없습니다.");
  const activeKey = workPrefix + key;
  const raw = db.prepare("SELECT value FROM app_setting_entries WHERE setting_key=?").get(activeKey)?.value;
  if (typeof raw !== "string") return;
  validateCloseEvidence(activeKey, raw);
  const entry = JSON.parse(raw) as WorkConfirmation;
  if ((entry.confirmationId ?? entry.confirmedAt) !== confirmationId || !entry.months.includes(month)) return;
  const archived = {...entry, cancelled};
  const destination = archivedKey(entry);
  const json = JSON.stringify(archived);
  validateCloseEvidence(destination, json);
  const saved = db.prepare(
    "UPDATE app_setting_entries SET setting_key=?, value=?, updated_at=? WHERE setting_key=? AND value=?"
  ).run(destination, json, cancelled.at, activeKey, raw);
  return saved.changes === 1 ? archived : undefined;
}

export function workConfirmationHistory(month?: string, activeOnly = false): WorkConfirmation[] {
  const result: WorkConfirmation[] = [];
  const rows = getSqliteDatabase()?.prepare(
    "SELECT setting_key,value FROM app_setting_entries WHERE setting_key GLOB ?"
  ).all(workPrefix + (activeOnly ? "?".repeat(64) : "*")) ?? [];
  for (const row of rows) {
    try {
      validateCloseEvidence(String(row.setting_key),String(row.value));
      const entry = JSON.parse(String(row.value)) as WorkConfirmation;
      if (!month || entry.months.includes(month)) result.push(entry);
    } catch { /* Never silence a warning with an unreadable confirmation. */ }
  }
  return result;
}

export function workConfirmations(month?: string): Map<string,WorkConfirmation> {
  return new Map(workConfirmationHistory(month,true).map(entry => [entry.key,entry]));
}
