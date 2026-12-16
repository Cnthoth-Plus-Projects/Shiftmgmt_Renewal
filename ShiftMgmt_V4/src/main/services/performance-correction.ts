import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { correctionChanges, correctionLines, type CorrectionDecision, type CorrectionEvent,
  type CorrectionLine, type CorrectionView } from "../../shared/domain/performance-correction";
import { previewAllowanceCalculation } from "./allowance-preview-service";
import { isPayablePerformanceEntry, type PerformanceFileDetail } from "../../shared/domain/performance-file";
import type { AuthSession } from "../../shared/domain/model";
import { canPerformAction } from "../../shared/domain/authorization";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { getStoredPerformanceFileDetail } from "./performance-file-storage-service";

const prefix="correction_v1:";
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const isCorrectionEvidence=(key:string)=>key.startsWith(prefix);
type EventRecord=CorrectionEvent & {requestId:string; scope:string; lines:CorrectionLine[]};
const storageKey=(event:EventRecord)=>prefix+event.scope+":"+event.id;
const scopeOf=(file:PerformanceFileDetail)=>hash([file.scheduleMonth,file.siteName,file.scheduleKey]);
export function validateCorrectionEvidence(key:string,raw:string):EventRecord {
  const e=JSON.parse(raw);
  const id=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  if (!e || ![e.id,e.requestId,e.scope].every(v=>typeof v==="string") || !id.test(e.id) || !id.test(e.requestId) || !/^[a-f0-9]{64}$/.test(e.scope) ||
      !["request","accept","cancel"].includes(e.action) || (e.action==="request")!==(e.requestId===e.id) ||
      ![e.at,e.file,e.note,e.userId,e.by].every(s=>typeof s==="string" && s.trim()) || e.note.length>500 ||
      !Number.isFinite(Date.parse(e.at)) || new Date(e.at).toISOString()!==e.at || !Array.isArray(e.lines) ||
      !e.lines.every((r:CorrectionLine)=>r && [r.key,r.text,r.signature].every(t=>typeof t==="string") && (r.amount===undefined || Number.isSafeInteger(r.amount))) ||
      key!==storageKey(e)) throw new Error("실적 수정 요청 이력을 확인할 수 없습니다.");
  return e;
}

function history(file:PerformanceFileDetail) {
  if (!file.scheduleMonth || !file.siteName || !file.scheduleKey) return [];
  const rows=getSqliteDatabase()?.prepare("SELECT setting_key,value FROM app_setting_entries WHERE setting_key GLOB ? ORDER BY updated_at, rowid")
    .all(prefix+scopeOf(file)+":*")??[];
  return rows.map(r=>validateCorrectionEvidence(String(r.setting_key),String(r.value)));
}
const openRequest=(events:EventRecord[])=>events.find(e=>e.action==="request"&&!events.some(r=>r.action!=="request"&&r.requestId===e.id));
// A confirmation only applies to the specific rows reviewed. Never overwrite its evidence.
function reviewState(file:PerformanceFileDetail, events:EventRecord[], lines:CorrectionLine[]) {
  const request=openRequest(events);
  if (request) return {active:request,revised:false};
  const accepted=events.filter(e=>e.action==="accept").at(-1);
  const revised=!!accepted && file.directoryType==="pending" && correctionChanges(accepted.lines,lines).length>0;
  return {active:revised?accepted:undefined,revised};
}
export function correctionReviewStatus(file:PerformanceFileDetail) {
  const events=history(file);
  if (!events.length) return undefined;
  const {active,revised}=reviewState(file,events,correctionLines(file));
  return revised?"revised":active?"requested":undefined;
}
export const needsCorrectionReview=(file:PerformanceFileDetail)=>!!correctionReviewStatus(file);
export const hasAcceptedCorrection=(file:PerformanceFileDetail)=>history(file).some(e=>e.action==="accept");

function withAmounts(file:PerformanceFileDetail,lines:CorrectionLine[]) {
  return lines.map((line,index)=>{
    const e=file.entries[index];
    if (!e?.startTime || !e.endTime || !e.hourlyRate || !isPayablePerformanceEntry(e)) return line;
    const result=previewAllowanceCalculation({workDate:e.workDate,startTime:e.startTime,endTime:e.endTime,
      hourlyRate:e.hourlyRate,breakMinutes:e.breakMinutes,workType:e.workType});
    return result.ok ? {...line,amount:result.data.totalAllowanceAmount} : line;
  });
}
const display=({id,action,at,by,userId,note,file}:EventRecord):CorrectionEvent=>({id,action,at,by,userId,note,file});
function describe(file:PerformanceFileDetail,lines=withAmounts(file,correctionLines(file))):CorrectionView {
  const events=history(file);
  const {active,revised}=reviewState(file,events,lines);
  return {fileId:file.id,file:file.fileName,month:file.scheduleMonth??"",site:file.siteName??"",
    fingerprint:hash([scopeOf(file),file.id,file.directoryType,file.modifiedTimeMs,file.fileSize,lines,events.map(e=>e.id)]),
    revised,active:active?display(active):undefined,events:events.map(display).reverse(),
    requestable:!!(file.scheduleMonth&&file.siteName&&file.scheduleKey&&file.directoryType==="pending"&&file.status!=="error"),
    changes:active?correctionChanges(active.lines,lines):[]};
}

export function getCorrectionStatus(fileId:unknown) {
  const file=typeof fileId==="string" && getStoredPerformanceFileDetail(fileId);
  if (!file) throw new Error("파일이 변경되었습니다. 실적 관리에서 조회 후 다시 선택하세요.");
  return describe(file);
}
export function recordCorrection(input:CorrectionDecision,session:AuthSession) {
  const fail=(message:string)=>({ok:false as const,errorCode:"CORRECTION_FAILED",message});
  const db=getSqliteDatabase();
  if (!db || !session || !canPerformAction(session.role,"performance-approval")) return fail("수정 요청 권한을 확인하세요.");
  const file=typeof input?.fileId==="string"&&getStoredPerformanceFileDetail(input.fileId);
  if (!file) return fail("실적 관리에서 다시 조회한 뒤 회신 파일을 선택하세요.");
  const lines=withAmounts(file,correctionLines(file));
  const view=describe(file,lines);
  if (view.fingerprint!==input.fingerprint) return fail("회신이나 처리 이력이 바뀌었습니다. 조회 후 다시 확인하세요.");
  if (!["request","cancel","accept"].includes(input.action) || (input.action==="request")===!!view.active)
    return fail("다른 사용자가 먼저 처리했습니다. 이력을 다시 여세요.");
  if (view.revised && input.action!=="accept") return fail("확인 뒤 다시 변경된 회신입니다. 변경 내용을 비교하고 재확인하세요.");
  const note=typeof input.note==="string"?input.note.trim():"";
  if (!note || note.length>500) return fail("처리 사유를 1~500자로 입력하세요.");
  if (input.action!=="cancel") {
    if (!view.requestable) return fail("승인대기 폴더의 정상 회신만 처리할 수 있습니다.");
    const stat=statSync(file.filePath,{throwIfNoEntry:false});
    if (!stat?.isFile() || stat.size!==file.fileSize || Math.abs(stat.mtimeMs-file.modifiedTimeMs)>=1)
      return fail("원본이 바뀌었거나 없습니다. 수정한 엑셀을 넣고 다시 읽어 주세요.");
    if (input.action==="accept" && !view.changes.length) return fail("바뀐 실적 행이 없습니다. 수정본을 다시 읽거나 요청을 취소하세요.");
  }
  const id=randomUUID();
  const event:EventRecord={id,requestId:view.active?.id??id,scope:scopeOf(file),action:input.action,note,
    at:new Date().toISOString(),userId:session.userId,by:session.displayName||session.loginId,file:file.fileName,lines};
  const key=storageKey(event),raw=JSON.stringify(event);
  validateCorrectionEvidence(key,raw);
  db.prepare("INSERT INTO app_setting_entries (setting_key,value,updated_at) VALUES (?,?,?)").run(key,raw,event.at);
  return {ok:true as const,data:describe(file)};
}
