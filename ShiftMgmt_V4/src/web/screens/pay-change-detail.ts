import type { PayChange } from "../../shared/domain/month-close-progress";
import type { PayChangeDetail, PayDay } from "../../shared/domain/pay-change-detail";
import type { WorkType } from "../../shared/domain/model";

const types: Record<WorkType, string> = {
  overtime:"연장근무", substitute:"대체근무", holiday:"휴일근무", night:"야간근무", regular:"일반근무"
};
const money = (n:number) => n.toLocaleString("ko-KR",{maximumFractionDigits:6})+"원";
const delta = (n:number) => n ? money(Math.abs(n))+(n>0?" 증가":" 감소") : "변동 없음";
const duration = (min:number) => [min>=60 ? Math.floor(min/60)+"시간" : "",min%60 ? min%60+"분" : ""].filter(Boolean).join(" ") || "0분";
function text<K extends keyof HTMLElementTagNameMap>(tag:K,value:string) {
  const el = document.createElement(tag); el.textContent=value; return el;
}
function rates(rows:PayDay[]) {
  return [...new Set(rows.map(r=>r.rate))].sort((a,b)=>a-b).map(money).join(" · ") || "기록 없음";
}
function minutes(rows:PayDay[]) { return rows.reduce((n,r)=>n+r.minutes,0); }
function sum(rows:PayDay[]) { return rows.reduce((n,r)=>n+r.amount,0); }

export function payChangeDetail(change:PayChange, detail?:PayChangeDetail) {
  const box = document.createElement("details");
  box.className="pay-diff";
  const trigger=text("summary","변동 원인 보기");
  trigger.setAttribute("aria-label",change.name+" "+change.month+" 수당 변동 원인 보기");
  box.append(trigger);
  box.addEventListener("toggle",()=>{
    if (!box.open || box.childElementCount>1) return;
    if (!detail || detail.code!==change.code || detail.month!==change.month ||
        sum(detail.previous)!==change.previous || sum(detail.current)!==change.current) {
      box.append(text("p","비교할 상세 내역을 확인하지 못했습니다. 화면을 다시 열어 주세요."));
      return;
    }
    const {previous,current}=detail;
    const comparison=document.createElement("table");
    comparison.setAttribute("aria-label","전월과 이번 달 수당 비교");
    const header=comparison.createTHead().insertRow();
    for (const label of ["비교 항목",change.previousMonth,change.month,"차이"]) header.append(text("th",label));
    const body=comparison.createTBody();
    function add(label:string,a:string,b:string,difference:string) {
      const row=body.insertRow();
      row.append(text("th",label),text("td",a),text("td",b),text("td",difference));
    }
    const timeDiff=minutes(current)-minutes(previous);
    add("산정 시간",duration(minutes(previous)),duration(minutes(current)),
      timeDiff ? duration(Math.abs(timeDiff))+(timeDiff>0?" 증가":" 감소") : "변동 없음");
    add("적용 시급",rates(previous),rates(current),rates(previous)===rates(current)?"동일":"변경");
    const parts=(Object.keys(types) as WorkType[]).flatMap(type=>{
      const a=previous.filter(row=>row.type===type),b=current.filter(row=>row.type===type);
      if (!a.length && !b.length) return [];
      const gap=sum(b)-sum(a);
      add(types[type],money(sum(a)),money(sum(b)),delta(gap));
      return [{type,gap}];
    }).sort((a,b)=>Math.abs(b.gap)-Math.abs(a.gap));
    add("합계",money(change.previous),money(change.current),delta(change.current-change.previous));
    const biggest=parts[0];
    if (biggest) box.append(text("p","가장 큰 차이는 "+types[biggest.type]+" 수당입니다. "+delta(biggest.gap)+"했습니다."));
    box.append(comparison,text("p","두 달의 전체 근무지에서 검토 승인·품의 완료한 내역입니다. 조기 지급도 근무한 달에 포함합니다."));
    const days=document.createElement("details");
    days.append(text("summary","날짜별 산정 내역 "+(previous.length+current.length)+"건"));
    const list=document.createElement("ul");
    for (const r of [...previous,...current]) {
      const item=text("li",r.date+" · "+r.site+" · "+(types[r.type]??"기타")+" · "+duration(r.minutes)+" · 시급 "+money(r.rate)+
        (r.early?" · 조기 지급 "+r.early:""));
      item.append(text("strong",money(r.amount)));list.append(item);
    }
    days.append(list);box.append(days);
  });
  return box;
}
