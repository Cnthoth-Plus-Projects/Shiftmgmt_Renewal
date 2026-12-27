import type { MonthlyScheduleRecord } from "../../shared/domain/model";
import type { ScheduleReceipt } from "../../shared/domain/schedule-plan";
import { materialize, planFor } from "../../shared/domain/schedule-simulation";
import type { ScheduleHistoryRow } from "./schedule-model";
import { guideButton } from "./workflow-guide";
import { DistributionDialog } from "./performance-distribution";

const connected = (r:ScheduleReceipt) => r.source==="matched" || r.source==="legacy";

export function receiptLabel(receipts?:ScheduleReceipt[]) {
  if (!receipts) return "미조회";
  if (!receipts.length) return "미접수";
  const linked = receipts.filter(connected);
  if (!linked.length) return receipts.some(r=>r.source==="unknown") ? "원본 확인" : "다른 버전";
  const count = linked.length+"건";
  return linked.every(r=>r.scope==="approved") ? "승인 "+count : "접수 "+count;
}

function assignments(schedule:MonthlyScheduleRecord) {
  const days = new Map<string,{label:string; duties:string[]}>();
  const names:Record<string,string> = {D:"주간",E:"석간",N:"야간",OT:"연장",X:"비번",O:"휴무"};
  for (const row of materialize(planFor(schedule))) {
    const key = row.workDate+"|"+row.employeeCode;
    const day = days.get(key) ?? {label:row.workDate+" · "+(row.employeeName || row.employeeCode)+" ("+row.employeeCode+")",duties:[]};
    const hours = row.startTime && row.endTime ? " "+row.startTime+"–"+row.endTime+" (휴게 "+row.breakMinutes+"분)" : "";
    day.duties.push([row.teamLabel, names[row.dutyCode] || row.dutyCode, row.original ? "대체 "+row.original : ""].filter(Boolean).join(" ")+hours);
    days.set(key,day);
  }
  return days;
}

export function scheduleDifferences(scheduleId:string, schedules:MonthlyScheduleRecord[]) {
  const saved = schedules.find(row=>row.id===scheduleId);
  if (!saved) return;
  const versions = schedules.filter(s=>s.siteId===saved.siteId && s.scheduleMonth===saved.scheduleMonth);
  const latest = versions.sort((a,b)=>Date.parse(b.generatedAt)-Date.parse(a.generatedAt))[0];
  if (!Number.isFinite(Date.parse(latest.generatedAt)) || versions[1]?.generatedAt===latest.generatedAt) return;
  const changes:{label:string; before:string; after:string}[]=[];
  if (latest.id!==saved.id) {
    const before = assignments(saved), after = assignments(latest);
    for (const key of [...new Set([...before.keys(),...after.keys()])].sort()) {
      const left=before.get(key), right=after.get(key);
      const a=left?.duties.sort().join(" / ") ?? "배정 없음";
      const b=right?.duties.sort().join(" / ") ?? "배정 없음";
      if (a!==b) changes.push({label:(left ?? right)!.label,before:a,after:b});
    }
  }
  return { latest, changes };
}

function line(tag:string,text:string) {
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
}

type Navigate = (row:ScheduleHistoryRow, receipt?:ScheduleReceipt)=>void;

export class ScheduleReceipts {
  private dialog = new DistributionDialog();

  close() { this.dialog.close(); }

  render(row:ScheduleHistoryRow, schedules:MonthlyScheduleRecord[], navigate?:Navigate) {
    const panel = document.createElement("section");
    panel.className="schedule-receipts";
    panel.append(line("strong","회신 확인 · "+receiptLabel(row.receipts)));
    if ((row.exportCount ?? 0)>1) panel.append(line("p","같은 근무표를 여러 번 출력했습니다. 회신은 근무표 단위로 표시됩니다."));
    this.showVersions(panel,row,schedules);
    if (!row.receipts?.length) {
      panel.append(line("p",row.receipts ? "이 근무월·근무지에 저장된 회신이 없습니다. 새 파일은 실적 관리에서 조회하세요." : "회신 정보를 불러오지 못했습니다. 배포 이력을 다시 열어 주세요."));
      if (navigate) panel.append(guideButton("실적 관리로 이동",()=>navigate(row)));
      return panel;
    }
    for (const receipt of row.receipts) {
      const card = document.createElement("article");
      const source = {matched:"원본 일치",legacy:"이전 양식 · 유일한 출력본 기준",other:"다른 근무표의 회신",unknown:"원본 확인 필요"}[receipt.source];
      const time = Date.parse(receipt.receivedAt);
      const received = Number.isFinite(time) ? new Date(time).toLocaleString("ko-KR",{hour12:false}) : "접수 일시 미확인";
      card.append(line("b",receipt.fileName),line("p",source+" · "+(receipt.scope==="approved"?"승인 완료":"승인대기 폴더")+" · 실적 "+receipt.entries+"건"),line("small",received));
      const actions=document.createElement("div");
      if (connected(receipt)) {
        const button=guideButton("회신 비교",()=>{void this.compare(row,receipt,button,card);});
        actions.append(button);
      } else if (receipt.source==="unknown") {
        card.append(line("p","이 회신을 어느 출력본으로 작성했는지 확인할 수 없어 비교에서 제외했습니다."));
      }
      if (navigate) actions.append(guideButton("실적 보기",()=>navigate(row,receipt)));
      card.append(actions);
      panel.append(card);
    }
    return panel;
  }

  private showVersions(panel:HTMLElement,row:ScheduleHistoryRow,schedules:MonthlyScheduleRecord[]) {
    let diff:ReturnType<typeof scheduleDifferences>;
    try { diff=scheduleDifferences(row.scheduleId,schedules); } catch { /* incomplete legacy assignment */ }
    if (!diff) { panel.append(line("p","최신 저장본과 비교할 근무표를 확인할 수 없습니다.")); return; }
    const {latest,changes}=diff;
    if (!changes.length) {
      panel.append(line("p",latest.id===row.scheduleId?"이 근무표가 최신 저장본입니다.":"최신 저장본과 근무 배정이 같습니다."));
      return;
    }
    const details=document.createElement("details");
    details.append(line("summary","최신 저장본과 다른 배정 "+changes.length+"건"));
    details.append(line("p","출력 기준 → 최신 저장본 ("+new Date(latest.generatedAt).toLocaleString("ko-KR")+")"));
    for (const item of changes) {
      details.append(line("b",item.label),line("p",item.before+" → "+item.after));
    }
    panel.append(details);
  }

  private async compare(row:ScheduleHistoryRow,receipt:ScheduleReceipt,button:HTMLButtonElement,card:HTMLElement) {
    button.disabled=true;
    button.textContent="비교 중…";
    card.querySelector('[role="alert"]')?.remove();
    try {
      if (!window.appBridge) throw new Error();
      const result=await window.appBridge.listSchedulePlanExports(row.scheduleId,"comparison");
      if (!button.isConnected) return;
      const file = result.ok ? result.data.find(r=>r.id===row.exportId)?.receipts?.find(r=>r.fileId===receipt.fileId && connected(r))?.comparison : undefined;
      if (!file || file.baseline?.scheduleId!==row.scheduleId) throw new Error();
      this.dialog.show([file],file.fileId);
    } catch {
      const notice=line("p","회신을 비교할 수 없습니다. 배포 이력을 다시 열어 파일과 원본을 확인하세요.");
      notice.setAttribute("role","alert");
      card.append(notice);
    } finally {
      button.disabled=false;
      button.textContent="회신 비교";
    }
  }
}
