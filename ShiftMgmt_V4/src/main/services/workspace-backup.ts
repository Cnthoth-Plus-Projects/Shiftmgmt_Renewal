import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkGuide, isGuideId, type GuideRevision } from "../../shared/domain/guide";
import { actionNames, type ScenarioSet } from "../../shared/domain/schedule-simulation";

type Kind = "guides" | "simulations";
interface Document { kind: Kind; id: string; text: string; sha256: string }
export interface WorkspaceBackup { version: 1; documents: Document[] }
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const invalid = () => new Error("가이드 또는 시뮬레이션 안의 형식이 올바르지 않습니다. 원본 파일을 확인하고 다시 시도하세요.");
const validId = (kind: Kind, id: string) => typeof id === "string" &&
  (kind === "guides" ? isGuideId(id) : kind === "simulations" && /^[a-f0-9]{64}$/.test(id));
const validTime = (value: string) => typeof value === "string" && Number.isFinite(Date.parse(value));

function validateContent(kind: Kind, id: string, text: string) {
  if (kind === "guides") {
    const history: GuideRevision[] = JSON.parse(text);
    if (!Array.isArray(history) || history.length < 1 || history.length > 15) throw invalid();
    for (const [i, row] of history.entries()) {
      if (!row || row.id !== id || row.doc?.id !== id || !Number.isSafeInteger(row.version) || row.version < 1 ||
        row.version !== history[0].version - i || row.title !== row.doc.title || typeof row.author !== "string" ||
        typeof row.note !== "string" || !validTime(row.edited)) throw invalid();
      checkGuide(row.doc);
    }
    return;
  }
  const set: ScenarioSet = JSON.parse(text);
  if (Buffer.byteLength(text) > 2000000 || !Number.isSafeInteger(set?.revision) || set.revision < 0 ||
    !Array.isArray(set.entries) || set.entries.length > 3) throw invalid();
  for (const entry of set.entries) {
    if (entry === null) continue; // Selecting slot three first leaves empty slots one and two.
    if (!entry || typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 40 ||
        !validTime(entry.savedAt) || !entry.minimum || typeof entry.minimum !== "object" || Array.isArray(entry.minimum) ||
        Object.entries(entry.minimum).some(([k,n]) => !["D","E","N"].includes(k) || !Number.isInteger(n) || n < 0 || n > 999) ||
        !Array.isArray(entry.steps) || entry.steps.some(s => !s || typeof s.kind !== "string" || !Object.hasOwn(actionNames,s.kind) ||
          [s.from,s.to,s.date,s.target,s.start,s.end].some(x => typeof x !== "string" || x.length > 200))) throw invalid();
  }
}

export function parseWorkspace(value: unknown): WorkspaceBackup | undefined {
  if (value === undefined) return undefined;
  const workspace = value as WorkspaceBackup;
  if (workspace?.version !== 1 || !Array.isArray(workspace.documents)) throw invalid();
  const seen = new Set<string>();
  for (const doc of workspace.documents) {
    if (!doc || !validId(doc.kind,doc.id) || typeof doc.text !== "string" || doc.sha256 !== hash(doc.text)) throw invalid();
    const key = doc.kind + "/" + doc.id;
    if (seen.has(key)) throw invalid();
    seen.add(key);
    try { validateContent(doc.kind,doc.id,doc.text); } catch { throw invalid(); }
  }
  return workspace;
}

export function workspaceNotice(workspace?: WorkspaceBackup) {
  if (!workspace) return "가이드와 시뮬레이션 안을 담지 않은 이전 백업입니다. 이 PC에 저장한 가이드와 안은 그대로 둡니다.";
  const guides = workspace.documents.filter(d => d.kind === "guides").length;
  const scenarios = workspace.documents.length - guides;
  return `편집한 가이드 ${guides}권과 시뮬레이션 저장 묶음 ${scenarios}개가 포함되어 있습니다. 복원하면 같은 항목만 백업 내용으로 바뀝니다. 나머지는 유지됩니다.`;
}

// Backups contain identifiers and checked JSON, never a destination path.
function directory(root: string, kind: Kind) {
  const data = path.join(root, "data");
  const dir = path.join(data, kind);
  for (const item of [data,dir]) {
    const stat = lstatSync(item,{throwIfNoEntry:false});
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw invalid();
  }
  return dir;
}

function target(root: string, kind: Kind, id: string) {
  if (!validId(kind,id)) throw invalid();
  const file = path.join(directory(root,kind),id+".json");
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw invalid();
  return file;
}

export function captureWorkspace(root: string): WorkspaceBackup {
  const documents: Document[] = [];
  for (const kind of ["guides","simulations"] as const) {
    const dir = directory(root,kind);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      const id = file.slice(0,-5);
      if (!file.endsWith(".json") || !validId(kind,id)) continue;
      const text = readFileSync(target(root,kind,id),"utf8");
      documents.push({kind,id,text,sha256:hash(text)});
    }
  }
  return parseWorkspace({version:1,documents})!;
}

export function workspaceFingerprint(root: string) {
  return hash(JSON.stringify(captureWorkspace(root).documents.map(d => [d.kind,d.id,d.sha256])));
}

function writeAtomic(file: string, text: string) {
  const tmp = file+"."+randomUUID()+".tmp";
  mkdirSync(path.dirname(file),{recursive:true});
  try {
    writeFileSync(tmp,text,{flag:"wx",mode:0o600,flush:true});
    renameSync(tmp,file);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}

// On restart, the candidate DB hash distinguishes a completed rename from an interrupted restore.
interface Recovery { ready: boolean; root: string; nextDb: string; original: WorkspaceBackup; incoming: WorkspaceBackup }
const journalPath = (db: string) => db+".workspace-pending";
export function recoverWorkspace(db: string, root?: string, failed = false) {
  const journal = journalPath(db);
  if (!existsSync(journal)) return;
  const intent: Recovery = JSON.parse(readFileSync(journal,"utf8"));
  if (!root || intent.root !== hash(path.resolve(root)) || !parseWorkspace(intent.original) || !parseWorkspace(intent.incoming)) throw invalid();
  if (!intent.ready || failed || !existsSync(db) || hash(readFileSync(db)) !== intent.nextDb) {
    const original = new Map(intent.original.documents.map(d => [d.kind+"/"+d.id,d]));
    for (const doc of intent.incoming.documents) {
      const file = target(root,doc.kind,doc.id);
      const before = original.get(doc.kind+"/"+doc.id);
      if (!existsSync(file)) continue;
      const digest = hash(readFileSync(file));
      if (digest === before?.sha256) continue;
      if (digest !== doc.sha256) throw new Error("복원 중에 저장한 문서가 변경되었습니다. 기존 파일과 사전 백업을 확인하세요.");
      if (before) writeAtomic(file,before.text);
      else unlinkSync(file);
    }
  }
  unlinkSync(journal);
}

export function replaceWithWorkspace(root: string, db: string, next: string, incoming: WorkspaceBackup | undefined, replace: () => void) {
  if (!incoming?.documents.length) return replace();
  const journal = journalPath(db);
  if (existsSync(journal)) throw new Error("이전 복원 상태를 확인하려면 프로그램을 다시 시작하세요.");
  const original = captureWorkspace(root);
  const intent: Recovery = { ready:false,root:hash(path.resolve(root)),nextDb:hash(readFileSync(next)),original,incoming };
  writeAtomic(journal,JSON.stringify(intent));
  try {
    for (const d of incoming.documents) writeAtomic(target(root,d.kind,d.id),d.text);
    intent.ready = true;
    writeAtomic(journal,JSON.stringify(intent));
    replace();
  } catch (error) {
    // An unchanged database may be byte-identical to the requested replacement.
    recoverWorkspace(db,root,existsSync(next));

    throw error;
  }
  unlinkSync(journal);
}
