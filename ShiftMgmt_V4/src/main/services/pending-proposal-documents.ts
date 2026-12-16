import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { documentHashes, recordDocumentHashes } from "./close-evidence";

export const pendingProposalPrefix = "pending_proposal_documents:";

export function proposalInputHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, part: unknown) =>
    part instanceof Map ? Array.from(part.entries()) : part)).digest("hex");
}

export function pendingProposalKey(calculationIds: string[]): string {
  return pendingProposalPrefix + proposalInputHash([...new Set(calculationIds)].sort());
}

function fileHashes(record: AllowanceDocumentExportRecord): string[] {
  return [record.proposalPath, record.attachment1Path, record.attachment2Path].map(file =>
    createHash("sha256").update(readFileSync(file)).digest("hex"));
}

export function reusableProposalExport(
  key: string, fingerprint: string, findRecord: (id: string) => AllowanceDocumentExportRecord | undefined
): AllowanceDocumentExportRecord | undefined {
  const row = getSqliteDatabase()?.prepare("SELECT value FROM app_setting_entries WHERE setting_key = ?")
    .get(key) as { value: string } | undefined;
  if (!row) return;
  try {
    const marker = JSON.parse(row.value);
    if (marker.fingerprint !== fingerprint || typeof marker.id !== "string") return;
    const record = findRecord(marker.id);
    if (record && JSON.stringify(documentHashes(record)) === JSON.stringify(marker.hashes) &&
      JSON.stringify(fileHashes(record)) === JSON.stringify(marker.hashes)) return record;
  } catch {
    // A missing or edited output needs a fresh set. The original files remain available.
  }
}

export function saveVerifiedExport(
  key: string | undefined, fingerprint: string, hashes: string[], saveRecord: () => AllowanceDocumentExportRecord
): AllowanceDocumentExportRecord {
  const db = getSqliteDatabase();
  if (!db) throw new Error("품의 문서 이력을 저장할 수 없습니다.");
  db.exec("SAVEPOINT proposal_documents");
  try {
    const record = saveRecord();
    if (JSON.stringify(fileHashes(record)) !== JSON.stringify(hashes)) throw new Error("저장한 문서가 출력 원본과 다릅니다. 다시 출력해 주세요.");
    recordDocumentHashes(record, hashes);
    if (key) {
      const value = JSON.stringify({ id: record.id, fingerprint, hashes });
      db.prepare("INSERT OR REPLACE INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)")
        .run(key, value, record.exportedAt);
    }
    db.exec("RELEASE proposal_documents");
    return record;
  } catch (error) {
    db.exec("ROLLBACK TO proposal_documents; RELEASE proposal_documents");
    throw error;
  }
}
