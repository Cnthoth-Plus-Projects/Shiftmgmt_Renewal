import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { MonthCloseSite } from "./month-close";
import type { EmployeeRecord } from "./model";
import { isEmployeeEmployedOnDate } from "./employee-employment";
import { isLegacyUnknownCode } from "./legacy-identity";

export interface PayChange {
  month:string; previousMonth:string; code:string; name:string; current:number; previous:number;
  pending?: PendingPay[];
}
export interface PendingPay {
  month:string; code:string; name:string; count:number; amount:number;
}
export const comparisonRule = "근무월 기준으로 검토 승인·품의 완료 금액을 합산합니다. 지난달보다 30% 이상이면서 5만 원 이상 달라진 경우를 표시합니다. 신규 인원과 지난달 0원은 제외합니다.";
export function previousMonth(month:string) {
  const [year,number]=month.split("-").map(Number);
  return number===1 ? (year-1)+"-12" : year+"-"+String(number-1).padStart(2,"0");
}

// Compare like-for-like monthly totals, even for a split, early or multi-month payout.
export function payChanges(records: AllowanceCalculationResultRecord[],
  targets: {employeeCode:string;workDate:string}[]): PayChange[] {
  const amounts=new Map<string,number>(), seen=new Set<string>(), names=new Map<string,string>();
  for (const row of records) {
    if ((row.status!=="approved" && row.status!=="proposal-approved") || seen.has(row.id)) continue;
    seen.add(row.id);
    const code=row.employeeCode.trim(), key=row.workDate.slice(0,7)+"|"+code;
    amounts.set(key,(amounts.get(key)??0)+row.snapshot.totalAllowanceAmount);
    names.set(key,row.employeeName);
  }
  const result=new Map<string,PayChange>();
  for (const t of targets) {
    const month=t.workDate.slice(0,7), code=t.employeeCode.trim(), key=month+"|"+code, prior=previousMonth(month);
    const current=amounts.get(key), previous=amounts.get(prior+"|"+code);
    if (!code || current===undefined || !previous || previous<0) continue;
    const change=Math.abs(current-previous);
    if (change>=50_000 && change*10>=previous*3)
      result.set(key,{month,previousMonth:prior,code,name:names.get(key)??code,current,previous});
  }
  return [...result.values()].sort((a,b)=>a.month.localeCompare(b.month)||a.code.localeCompare(b.code));
}

// Pending reviews are context only. They never enter approved or payable totals.
export function payReview(records:AllowanceCalculationResultRecord[],targets:{employeeCode:string;workDate:string}[]) {
  const changes=payChanges(records,targets);
  const keys=new Set<string>();
  for (const target of targets) {
    const code=target.employeeCode.trim(), month=target.workDate.slice(0,7);
    if (code) { keys.add(month+"|"+code); keys.add(previousMonth(month)+"|"+code); }
  }
  const pending=new Map<string,PendingPay>(), seen=new Set<string>();
  for (const record of records) {
    const code=record.employeeCode.trim(), month=record.workDate.slice(0,7), key=month+"|"+code;
    if (record.status!=="pending" || seen.has(record.id) || !keys.has(key)) continue;
    seen.add(record.id);
    const entry=pending.get(key) ?? {month,code,name:record.employeeName,count:0,amount:0};
    entry.count++; entry.amount+=record.snapshot.totalAllowanceAmount;
    pending.set(key,entry);
  }
  for (const change of changes) {
    const open=[change.previousMonth,change.month].flatMap(m=>pending.get(m+"|"+change.code) ?? []);
    if (open.length) change.pending=open;
  }
  return {changes,pending:[...pending.values()].sort((a,b)=>a.month.localeCompare(b.month)||a.code.localeCompare(b.code))};
}

export function pendingPayLine(item: PendingPay) {
  return item.month+" "+item.name+" ("+item.code+") · 검토 대기 "+item.count+"건 "+item.amount.toLocaleString("ko-KR")+"원";
}

export function payChangeLine(change: PayChange) {
  const money=(n:number)=>n.toLocaleString("ko-KR")+"원";
  const delta=change.current-change.previous;
  return (change.pending?.length ? "[잠정] " : "")+change.name+" ("+change.code+") · "+change.previousMonth+" "+money(change.previous)+" → "+
    change.month+" "+money(change.current)+" · "+money(Math.abs(delta))+(delta>0?" 증가":" 감소");
}

// Compare people across all sites. No return at all differs from an explicit zero or rejection.
export function missingPerformance(month:string, records:AllowanceCalculationResultRecord[],
  received:ReadonlySet<string>, employees:EmployeeRecord[]) {
  const prior=previousMonth(month), seen=new Set<string>(), totals=new Map<string,number>();
  const staff=new Map(employees.map(e=>[e.employeeCode.trim(),e]));
  const present=new Set(received);
  for (const row of records) {
    const code=row.employeeCode.trim(), period=row.workDate.slice(0,7);
    if (period===month) present.add(code);
    if (period!==prior || row.status!=="proposal-approved" || !code || isLegacyUnknownCode(code) || seen.has(row.id)) continue;
    seen.add(row.id);
    totals.set(code,(totals.get(code) ?? 0)+row.snapshot.totalAllowanceAmount);
  }
  const [year,number]=month.split("-").map(Number);
  const dates=Array.from({length:new Date(Date.UTC(year,number,0)).getUTCDate()},
    (_,i)=>month+"-"+String(i+1).padStart(2,"0"));
  return [...totals].flatMap(([code,amount])=>{
    const person=staff.get(code);
    if (present.has(code) || amount<=0 || !person || person.deletedAt || person.status==="leave" ||
        (person.status==="retired" && !person.retireDate && !person.employmentPeriods?.length) ||
        !dates.some(day=>isEmployeeEmployedOnDate(person,day))) return [];
    return [{code,name:person.name,previousMonth:prior,amount}];
  }).sort((a,b)=>a.code.localeCompare(b.code));
}

export function closeStages(site: MonthCloseSite) {
  const received = site.returned && (!site.currentReturn || site.currentReturn === "matched");
  const done = site.published || (!site.otherVersionPublished && site.exported && received);
  const approved = received && !(site.pending || site.rejected || site.reapproval ||
    site.issues.some(i=>i.action==="performance"));
  const proposed = approved && !site.reviewPending && !site.reviewRejected && !site.awaitingProposal &&
    !site.issues.some(i=>i.action==="review" || i.action==="proposal" || i.action==="documents") && site.finalized>=site.approved;
  return [
    {name:"배포",done,label:site.published?"게시 완료":site.otherVersionPublished?"게시본과 다름":done?"회신으로 확인":site.exported?"전달 확인":"출력 전"},
    {name:"회신",done:received,label:received?"접수":site.currentReturn==="other"?"다른 버전 회신":site.returned?"원본 확인":"미접수"},
    {name:"실적 승인",done:approved,label:approved && !site.approved?"대상 없음":site.approved+"건"+(approved?" 완료":" · 확인 전")},
    {name:"품의",done:proposed,label:proposed && !site.finalized?"대상 없음":site.finalized+"건"+(proposed?" 완료":" · 미완료")}
  ];
}
