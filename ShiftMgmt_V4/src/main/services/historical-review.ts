import type { HistoricalCheck, HistoricalIssue } from "../../shared/domain/month-close";
import type { PerformanceApprovalRecord, PerformanceEntryRecord } from "../../shared/domain/performance-file";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import { listLatestPerformanceApprovalsByLogicalKey } from "./performance-approval-service";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { listStoredEmployees } from "./employee-storage-service";
import { reviewWork } from "./work-check-service";
import { workConfirmations } from "./close-evidence";

export function inspectHistory(approvals:PerformanceApprovalRecord[], sources:ReadonlyMap<string,string>,
  people:Parameters<typeof reviewWork>[2], confirmed:Parameters<typeof reviewWork>[4]):HistoricalCheck {
  const issues:HistoricalIssue[]=[];
  const seen=new Set<string>();
  const entries:PerformanceEntryRecord[]=[];
  const byEntry=new Map<PerformanceEntryRecord,PerformanceApprovalRecord>();
  const pending=approvals.filter(a=>a.decision==="approved");
  function report(a:PerformanceApprovalRecord,entry:PerformanceEntryRecord|undefined,label:string,guide:string,key?:string) {
    const identity=key??JSON.stringify([a.id,label,guide]);
    if (seen.has(identity)) return;
    seen.add(identity);
    issues.push({date:a.workDate,code:a.employeeCode,name:a.employeeName,site:entry?.siteName??"",file:a.fileName,
      row:entry?.sourceRowNumber,label,guide,key});
  }
  for (const a of pending) {
    const e=parsePerformanceApprovalSnapshot(a.snapshotJson)?.entry;
    if (!e) report(a,e,"승인 자료 확인","승인 당시 근무 정보를 읽지 못했습니다. 승인 이력과 원본 회신을 대조하세요.");
    else {entries.push(e);byEntry.set(e,a);}
    if (!a.employeeCode?.trim() || isLegacyUnknownCode(a.employeeCode))
      report(a,e,"임시 사번 확인","인력 명부와 사번을 대조하세요. 같은 이름만으로 연결하지 마세요.");
    if (!a.entryId || sources.get(a.entryId)!==a.fileId)
      report(a,e,"원본 행 미연결","승인 당시의 원본 행을 찾지 못했습니다. 승인 이력과 원본 엑셀을 확인하고 같은 내용을 다시 승인하지 마세요.");
  }
  const checks=reviewWork(entries,entries,people,pending,confirmed,undefined,true);
  for (const [e,items] of checks) for (const check of items) {
    if (!check.confirmed) report(byEntry.get(e)!,e,check.label,check.guide,check.reviewKey);
  }
  issues.sort((a,b)=>b.date.localeCompare(a.date)||a.site.localeCompare(b.site,"ko")||a.code.localeCompare(b.code));
  return {reviewed:pending.length,months:new Set(pending.map(a=>a.workDate.slice(0,7))).size,issues};
}

export function historicalReview():HistoricalCheck {
  const db=getSqliteDatabase();
  if (!db) throw new Error("저장 자료를 열 수 없습니다. 프로그램을 다시 시작하세요.");
  const rows=db.prepare("SELECT id, performance_file_id FROM performance_entries").all();
  return inspectHistory(listLatestPerformanceApprovalsByLogicalKey(),
    new Map(rows.map(r=>[String(r.id),String(r.performance_file_id)])),
    listStoredEmployees({includeDeleted:true}),workConfirmations());
}
