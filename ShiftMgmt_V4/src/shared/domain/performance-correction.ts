import type { PerformanceFileDetail, PerformanceEntryRecord } from "./performance-file";

export interface CorrectionLine { key:string; text:string; signature:string; amount?:number }
export interface CorrectionChange { before:string; after:string; beforeAmount?:number; afterAmount?:number }
export interface CorrectionEvent {
  id:string; action:"request"|"accept"|"cancel"; at:string; by:string; userId:string; note:string; file:string;
}
export interface CorrectionView {
  fileId:string; file:string; month:string; site:string; fingerprint:string;
  active?: CorrectionEvent;
  revised?: boolean;
  events:CorrectionEvent[];
  changes:CorrectionChange[];
  requestable:boolean;
}
export interface CorrectionDecision {
  fileId:string; fingerprint:string; action:CorrectionEvent["action"]; note:string;
}
export function correctionLabel(e:PerformanceEntryRecord) {
  return [e.sourceRowNumber+"행",e.workDate,e.employeeName,e.employeeCode,
    ({overtime:"연장",substitute:"대체","legal-holiday":"휴일"})[e.section]??e.section,
    (e.startTime??"-")+"~"+(e.endTime??"-"),"휴게 "+e.breakMinutes+"분",e.reason,e.evidence].filter(Boolean).join(" · ");
}
export function correctionLines(detail: PerformanceFileDetail):CorrectionLine[] {
  return detail.entries.map(e=>({key:e.logicalKey||e.id,text:correctionLabel(e),signature:e.sourceSignature??""}));
}

// Match identical rows first, including duplicate rows. Moved rows appear as removal + addition.
export function correctionChanges(before:CorrectionLine[],after:CorrectionLine[]) {
  const remaining=[...after],changes:CorrectionChange[]=[];
  const removed=before.filter(row=>{
    const i=remaining.findIndex(r=>r.key===row.key && r.text===row.text && r.signature===row.signature);
    if (i===-1) return true;
    remaining.splice(i,1);
    return false;
  });
  for (const row of removed) {
    const i=remaining.findIndex(r=>r.key===row.key);
    const next=i===-1?undefined:remaining.splice(i,1)[0];
    changes.push({before:row.text,beforeAmount:row.amount,afterAmount:next?.amount,after:next?.text===row.text?row.text+" (원본 셀 변경)":next?.text??"행 삭제"});
  }
  for (const row of remaining) changes.push({before:"새 행",after:row.text,afterAmount:row.amount});
  return changes;
}
