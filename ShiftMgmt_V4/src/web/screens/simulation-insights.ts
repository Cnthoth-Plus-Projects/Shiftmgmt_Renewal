import { escapeGuide as esc } from "../../shared/domain/guide";
import { hh, laborCost, payable, won, type Totals } from "../../shared/domain/simulation-report";
import { distribution, filterChanges, type Comparison, type HistoryPoint, type HistoryRow } from "../../shared/domain/simulation-comparison";
import { metrics, metricHeaders, price, table, signed } from "./simulation-view";

const unknown = "확인 필요";
const hours = (t: Totals) => t.timeUnknown ? unknown : hh(t.siteTime);
export const estimateLabel = (t: Totals) => {
  const value = laborCost(t);
  return value === null ? unknown : won(value);
};
export function costChange(before: Totals, after: Totals) {
  const a = laborCost(before), b = laborCost(after);
  if (a === null || b === null) return unknown;
  return a === b ? "변동 없음" : signed(b-a);
}
const timeChange = (a: Totals, b: Totals) => {
  if (a.timeUnknown || b.timeUnknown) return unknown;
  const delta = b.siteTime-a.siteTime;
  return delta ? (delta>0 ? "+" : "−")+hh(Math.abs(delta)) : "변동 없음";
};
const payChange = (a: Totals, b: Totals) => a.unknown || b.unknown ? unknown :
  payable(a)===payable(b) ? "변동 없음" : signed(payable(b)-payable(a));
const cell = (text:string, delta:string) =>
  `<td>${esc(text)}<small class="sim-delta">${esc(delta)}</small></td>`;
const guide = "예상 인건비는 일반 근무비와 업무 수당의 합계입니다. 일반 근무비는 근무일 시급에 휴게를 뺀 시간을 곱해 근무별로 원 단위 올림합니다. 대체·추가·공휴일 수당을 적용한 근무는 수당만 반영합니다. BP·Pool 인건비와 법정 가산 참고액은 더하지 않습니다.";

function overview(plans: Comparison[], left: Comparison, right: Comparison) {
  const a = left.report.total, b = right.report.total;
  const card = (label:string, value:string, delta:string) =>
    `<div><small>${label}</small><strong>${esc(value)}</strong><span>${esc(delta)}</span></div>`;
  return `<div class="sim-compare-summary" aria-live="polite">
    ${card("예상 인건비",estimateLabel(b),costChange(a,b))}
    ${card("근무시간",hours(b),timeChange(a,b))}
    ${card("업무 수당",price(b,payable(b)),payChange(a,b))}</div>
    <div class="sim-compare-grid"><table aria-label="편성안별 근무와 비용"><thead><tr>
    <th>편성</th><th>근무시간</th><th>일반 근무비</th><th>업무 수당</th><th>예상 인건비</th><th>인건비 차액</th></tr></thead>
    <tbody>${plans.map(plan=>{
      const t = plan.report.total;
      return `<tr class="${plan===right?"is-target":""}"><td>${esc(plan.title)}${plan===left?" <small>기준</small>":""}</td>
        ${cell(hours(t),plan===left?"":timeChange(a,t))}<td>${price(t,t.ordinary)}</td>
        ${cell(price(t,payable(t)),plan===left?"":payChange(a,t))}
        <td><b>${estimateLabel(t)}</b></td><td>${plan===left?"—":costChange(a,t)}</td></tr>`;
    }).join("")}</tbody></table></div>
    ${plans.some(p=>p.report.total.unknown)?'<p class="sim-effect warn">확인 필요 항목은 차액을 계산하지 않습니다. 해당 안의 ‘점검’에서 근무시간·시급·요율을 확인하세요.</p>':""}
    <small>${guide}</small>
    <details><summary>연장·야간 시간, 법정 가산 참고액과 인원 부족일 보기</summary>
    <p>여기에는 같은 달 다른 근무지에서 일한 시간도 포함됩니다. 안마다 필요 인원 기준이 다를 수 있습니다.</p>
    <div class="sim-compare-grid">${table(metricHeaders,plans.map(p=>metrics(p.title,p.report)))}</div></details>`;
}

function people(left:Comparison,right:Comparison) {
  const first = new Map(left.report.people.map(p=>[p.code,p.total]));
  const changed:string[]=[],rest:string[]=[];
  for (const person of right.report.people) {
    const a=first.get(person.code),b=person.total;
    if (!a) continue;
    const diff=a.siteTime!==b.siteTime||a.timeUnknown!==b.timeUnknown||laborCost(a)!==laborCost(b)
      ||(!a.unknown&&!b.unknown&&payable(a)!==payable(b));
    const row=`<tr class="${diff?"is-target":""}"><td><b>${esc(person.name)}</b><small>${esc(person.code)}</small></td>
      ${cell(hours(a)+" → "+hours(b),timeChange(a,b))}
      ${cell(price(a,payable(a))+" → "+price(b,payable(b)),payChange(a,b))}
      ${cell(estimateLabel(a)+" → "+estimateLabel(b),costChange(a,b))}</tr>`;
    (diff?changed:rest).push(row);
  }
  return `<p>근무시간 또는 금액이 달라진 ${changed.length}명을 먼저 표시합니다. 이름이 같으면 사번으로 구분하세요.</p>
    <div class="sim-compare-grid"><table aria-label="직원별 편성 변화">
    <thead><tr><th>직원 · 사번</th><th>근무시간</th><th>업무 수당</th><th>예상 인건비</th></tr></thead>
    <tbody>${changed.join("")+rest.join("")}</tbody></table></div>`;
}

function balance(left:Comparison,right:Comparison) {
  const dist=distribution(right.report);
  const before=new Map(distribution(left.report).rows.map(row=>[row.person.code,row]));
  const avg=(n:number|null)=>n===null?unknown:n.toLocaleString("ko-KR",{maximumFractionDigits:2})+"일";
  const rows=dist.rows.map(row=>{
    const prev=before.get(row.person.code)!;
    const t=row.person.total;
    const days=(kind:"night"|"holiday")=>{
      if (t.timeUnknown) return "<td>"+unknown+"</td>";
      const n=row[kind].length,mean=dist[kind];
      const high=mean!==null && n>mean;
      const start=prev.person.total.timeUnknown?unknown:prev[kind].length+"일";
      const dates=row[kind].map(d=>d.slice(8)).join(", ");
      return `<td class="${high?"sim-above":""}">${start} → <b>${n}일</b> · ${hh(kind==="night"?t.siteNight:t.siteHoliday)}
        ${high?"<span>평균 초과</span>":""}${dates?"<small>근무일 "+esc(dates)+"일</small>":""}</td>`;
    };
    return `<tr><td>${esc(row.person.name)}<small>${esc(row.person.code)}</small></td>${days("night")}${days("holiday")}</tr>`;
  });
  return `<div class="sim-load-note"><b>비교할 안 · ${dist.rows.length}명 평균</b><span>야간 ${avg(dist.night)}</span><span>공휴일 ${avg(dist.holiday)}</span></div>
    <p>근무일수는 기준 안 → 비교할 안 순서입니다. 비교할 안에서 평균보다 많이 배정된 직원에게 표시합니다. 근무시간과 날짜도 함께 살펴보세요.</p>
    <div class="sim-compare-grid"><table aria-label="직원별 야간과 공휴일 배정"><thead>
    <tr><th>직원 · 사번</th><th>야간 근무</th><th>공휴일 근무</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table></div>
    <small>이 근무지의 전체 편성 인원 기준입니다. 휴게를 뺀 야간 시간이 있는 날과 등록 공휴일에 일한 날을 근무 시작일별로 한 번씩 셉니다. 야간과 공휴일이 겹치면 양쪽에 표시합니다. 시간이 미확정인 경우 평균 판정을 보류합니다.</small>`;
}
export function setupComparison(pop: HTMLDialogElement, plans: Comparison[], saving=false) {
  pop.classList.add("sim-analysis","sim-compare-dialog");
  const body=pop.querySelector<HTMLElement>(".sim-content")!;
  const tabs=document.createElement("div");
  tabs.className="sim-sections";
  tabs.setAttribute("role","group");
  tabs.setAttribute("aria-label","편성 검토");
  const options=plans.map((p,i)=>`<option value="${i}">${esc(p.title)}</option>`).join("");
  const titles=["안별 비교","직원별 차이","야간·공휴일","안 저장·불러오기"];
  tabs.innerHTML=titles.map((title,i)=>`<button type="button" data-panel="${i}">${title}</button>`).join("");
  const box=document.createElement("div");
  box.className="sim-compare";
  box.innerHTML=`<div class="sim-pair"><label>기준 안<select id="sim-reference">${options}</select></label>
    <label>비교할 안<select id="sim-candidate">${options}</select></label>
    <small>이 근무지 · 이번 달 예상치</small></div><div class="sim-results"></div>`;
  const save=body.querySelector<HTMLElement>(".sim-storage")!;
  body.prepend(tabs,box);
  const [left,right]=Array.from(box.querySelectorAll("select"));
  right.selectedIndex=1;
  let active=saving?3:0;
  const previous=new Map([[left,0],[right,1]]);
  const draw=()=>{
    const output=box.querySelector<HTMLElement>(".sim-results")!;
    const a=plans[left.selectedIndex],b=plans[right.selectedIndex];
    output.innerHTML=active===0?overview(plans,a,b):active===1?people(a,b):balance(a,b);
  };
  const show=(index:number)=>{
    active=index;
    tabs.querySelectorAll("button").forEach(btn=>btn.setAttribute("aria-pressed",String(Number(btn.dataset.panel)===index)));
    box.hidden=index===3;
    save.hidden=!box.hidden;
    if (!box.hidden) draw();
    body.scrollTop=0;
  };
  tabs.querySelectorAll("button").forEach(btn=>btn.onclick=()=>show(Number(btn.dataset.panel)));
  for(const select of [left,right]){
    select.onchange=()=>{
      const other=select===left?right:left;
      if (other.value===select.value) other.selectedIndex=previous.get(select)!;
      previous.set(left,left.selectedIndex);
      previous.set(right,right.selectedIndex);
      draw();
    };
  }
  show(active);
}

export function setupHistory(pop:HTMLDialogElement, rows:HistoryRow[], jump:(point:HistoryPoint)=>void) {
  pop.classList.add("sim-analysis");
  const body=pop.querySelector<HTMLElement>(".sim-content")!;
  if (!rows.length) {
    body.innerHTML="<p>아직 변경 내역이 없습니다. 달력에서 근무를 바꾸면 이곳에서 볼 수 있습니다.</p>";
    return;
  }
  const values=(items:string[])=>[...new Set(items)].map(value=>`<option>${esc(value)}</option>`).join("");
  body.innerHTML=`<p>최근 변경부터 표시합니다. 날짜 버튼을 누르면 현재 달력에서 해당 날짜를 확인할 수 있습니다.</p>
    <div class="sim-history-controls">
    <label>검색<input type="search" id="sim-history-search" placeholder="이름 또는 사번" autocomplete="off"></label>
    <label>근무일<select id="sim-history-date"><option value="">모든 날짜</option>${values(rows.flatMap(r=>r.points.map(p=>p.day)).sort())}</select></label>
    <label>변경 방식<select id="sim-history-kind"><option value="">모든 방식</option>${values(rows.map(r=>r.kind))}</select></label>
    <label>구분<select id="sim-history-source"><option value="">전체 이력</option>${values(rows.map(r=>r.origin))}</select></label>
    <button type="button" data-reset-history>초기화</button></div>
    <div role="status" class="sim-history-count"></div><ol class="sim-history-items"></ol>
    <small>현재 편집에서 마지막으로 한 변경은 ‘실행 취소’로 되돌릴 수 있습니다. 과거 저장본은 당시 기록된 문구로 검색됩니다.</small>`;
  const query=body.querySelector("input")!;
  const [date,kind,source]=Array.from(body.querySelectorAll("select"));
  const list=body.querySelector("ol")!;
  const draw=()=>{
    const filtered=filterChanges(rows,query.value.trim(),date.value,kind.value,source.value);
    body.querySelector("[role=status]")!.textContent="검색 결과 "+filtered.length+"건 / 전체 "+rows.length+"건";
    list.innerHTML=filtered.map((row,index)=>`<li><div><small>${row.origin} · ${row.number}번째</small><b>${esc(row.text)}</b></div>
      <div>${row.points.map((p,i)=>`<button type="button" data-point="${index}-${i}">${p.day.slice(5).replace("-","/")}${p.code?" · "+esc(p.code):""} 보기</button>`).join("")}</div></li>`).join("")||
      "<li>일치하는 변경이 없습니다. 검색어를 줄이거나 ‘초기화’를 누르세요.</li>";
    list.scrollTop=0;
    list.onclick=e=>{
      const key=(e.target as Element).closest<HTMLButtonElement>("[data-point]")?.dataset.point;
      if (!key) return;
      const [i,j]=key.split("-").map(Number);
      pop.close();
      jump(filtered[i].points[j]);
    };
  };
  query.oninput=e=>{if (!(e as InputEvent).isComposing) draw();};
  query.addEventListener("compositionend",draw);
  date.onchange=kind.onchange=source.onchange=draw;
  body.querySelector<HTMLButtonElement>("[data-reset-history]")!.onclick=()=>{
    query.value=date.value=kind.value=source.value="";
    draw();query.focus();
  };
  draw();
}
