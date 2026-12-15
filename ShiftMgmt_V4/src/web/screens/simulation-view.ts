import { movable,transfer,type placementOptions } from "../../shared/domain/simulation-placement";
import { duty,work,actionNames,pendingTime,type Shift,type SimPlan } from "../../shared/domain/schedule-simulation";
import { hh, won,weekOf,payable,dateAfter,type Person,type Report,type SimulationContext,type Totals } from "../../shared/domain/simulation-report";
import { escapeGuide as esc,type GuideDoc,type Part } from "../../shared/domain/guide";
import { icon } from "./performance-guide";
import { comparePlans,distribution } from "../../shared/domain/simulation-comparison";
import { laborCost } from "../../shared/domain/simulation-report";

export const short=(m:number)=>m%60?Math.floor(m/60)+":"+String(m%60).padStart(2,"0"):m/60+"h";
export const price=(t:Totals,v:number)=>t.unknown?"확인 필요":won(v);
export const signed=(n:number)=>(n>0?"+":"")+won(n);
export const tool=(act:string,label:string,symbol="",cls="")=>`<button type="button" data-sim="${act}" class="${cls}">${symbol?icon(symbol):""}${label}</button>`;
export const heading=(name:string,month:string)=>`<header class="sim-title">
  <div class="sim-identity">${icon("calendar_month")}<div><h2>근무 시뮬레이션</h2><span>${esc(name)} · ${month.replace("-","년 ")}월</span></div></div>
  <div class="sim-actions">${tool("undo","실행 취소","undo") + tool("redo","다시 실행","redo")+tool("reset","초기화","restart_alt")}
    <i></i>${tool("needs","필요 인원","groups")+tool("plans","안 저장·비교","difference")+tool("pdf","PDF","download")+tool("help","도움말","help")}
    <button data-sim="close" aria-label="시뮬레이션 닫기">${icon("close")}</button>
  </div></header>`;
function calendar(ctx:SimulationContext,report:Report,plan:SimPlan){
  const lead=new Date(ctx.dates[0]).getUTCDay();
  const days=new Map<string,Shift[]>();
  for(const s of report.shifts){
    if(!days.has(s.workDate))days.set(s.workDate,[]);
    days.get(s.workDate)!.push(s);
  }
  const slots:Shift[]=[];
  const before=new Map(ctx.baseline.items.map(i=>[i.workDate+"/"+i.employeeCode,i]));
  const key=(s:Shift)=>s.workDate+"/"+s.employeeCode;
  const occupied=new Set(report.shifts.map(key));
  const restingByDay=new Map<string,Shift[]>();
  for(const item of plan.items){
    if(occupied.has(key(item)))continue;
    if(!restingByDay.has(item.workDate))restingByDay.set(item.workDate,[]);
    restingByDay.get(item.workDate)!.push(item);
  }
  const alerts=new Set(report.problems.filter(p=>p.level==="risk"||p.level==="block").map(p=>p.day));
  const cells=ctx.dates.map(date=>{
    const current=days.get(date)??[];
    const resting=restingByDay.get(date)??[];
    const visible:Shift[]=current.concat(resting.map(s=>pendingTime(s)?s:{...s,dutyCode:"O",startTime:undefined,endTime:undefined}));
    const idle=resting.filter(s=>!pendingTime(s)).length;
    const blocks=visible.map(s=>{
      const orig=before.get(key(s));
      const changed=s.original||s.extra!==undefined||orig?.dutyCode!==s.dutyCode||orig.startTime!==s.startTime;
      const i=slots.push(s)-1;
      const label=pendingTime(s)?"시간 확인":s.original?"대체":duty(s);
      const title=[date,s.employeeName||s.employeeCode,s.employeeCode,s.teamLabel,label,work(s)?s.startTime+"~"+s.endTime:""].join(" ");
      return `<button class="sim-block sim-${esc(s.dutyCode)}${changed?" sim-changed":""}${pendingTime(s)?" sim-pending":!work(s)&&!changed?" sim-rest":""}"
        title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="false" draggable="${movable(s)}" data-slot="${i}">
        ${movable(s)?'<i class="sim-grip" aria-hidden="true"></i>':""}<span>${esc(label)}</span><b>${esc(s.employeeName||s.employeeCode)}</b>${changed?"<em>•</em>":""}</button>`;
    }).join("");
    const shortage=report.shortage.get(date)??[];
    return `<button class="sim-num" data-date="${date}" aria-label="${date} 근무 보기"><b>${Number(date.slice(-2))}</b>
      ${ctx.holidays.has(date)?"<small>공휴일</small>":""}${alerts.has(date)?"<strong>!</strong>":""}<small>${current.length}건</small></button>
      ${shortage.map(t=>`<div class="sim-short">${t}</div>`).join("")}${blocks}
      ${idle?`<button class="sim-idle" data-idle="${date}">비번·휴무 ${idle}명</button>`:""}`;
  });
  const html=`<div class="sim-days">${Array.from("일월화수목금토").map(s=>"<div>"+s+"</div>").join("")}</div>
    <div class="sim-grid">${"<div></div>".repeat(lead)}${cells.map((cell,i)=>`<div class="sim-day" data-day="${ctx.dates[i]}">${cell}</div>`).join("")}${"<div></div>".repeat((7-(lead+cells.length)%7)%7)}</div>`;
  return {slots,html,cells};
}

/** The roster can contain hundreds of buttons. Preserve the live nodes and
 * browser scroll position when a choice changes or just one day is edited. */
export class SimulationCalendar {
  private markup:string[]=[];
  private cells:HTMLElement[]=[];
  private buttons:HTMLButtonElement[][]=[];
  private readonly byPerson=new Map<string,HTMLButtonElement[]>();
  private active:HTMLButtonElement[]=[];
  private picked?:HTMLElement;
  constructor(private board:HTMLElement){}

  draw(ctx:SimulationContext,report:Report,plan:SimPlan){
    const grid=calendar(ctx,report,plan);
    if(!this.cells.length){
      this.board.innerHTML=grid.html;
      this.cells=Array.from(this.board.querySelectorAll<HTMLElement>("[data-day]"));
    }
    grid.cells.forEach((html,i)=>{
      if(this.markup[i]===html)return;
      if(this.markup[i]!==undefined)this.cells[i].innerHTML=html;
      this.buttons[i]=Array.from(this.cells[i].querySelectorAll<HTMLButtonElement>("[data-slot]"));
    });
    // The buttons follow the same order as slots, even when an unchanged day is reused.
    this.byPerson.clear();
    let index=0;
    for(const day of this.buttons)for(const b of day){
      const code=grid.slots[index++].employeeCode;
      if(!this.byPerson.has(code))this.byPerson.set(code,[]);
      this.byPerson.get(code)!.push(b);
    }
    this.markup=grid.cells;
    return grid.slots;
  }

  private marked=new Map<HTMLButtonElement,string>();
  private source?:HTMLButtonElement;
  targets(slots:Shift[],picked?:Shift,check?:ReturnType<typeof placementOptions>){
    const next=new Map<HTMLButtonElement,string>();
    this.source?.classList.remove("sim-origin");
    this.source=undefined;
    let index=0;
    if(picked&&check)for(const buttons of this.buttons)for(const b of buttons){
      const row=slots[index++];
      if(row===picked){this.source=b;b.classList.add("sim-origin");continue;}
      if(row.extra!==undefined||row.original)continue;
      const route=transfer(check(picked,row.workDate,row.employeeCode));
      if(!route)continue;
      next.set(b,route);
      if(this.marked.get(b)!==route){
        b.dataset.route=route;
        b.setAttribute("aria-description",actionNames[route]+" 가능");
      }
    }
    for(const b of this.marked.keys())if(!next.has(b)){
      delete b.dataset.route;b.removeAttribute("aria-description");
    }
    this.marked=next;
    this.board.classList.toggle("sim-choosing",!!picked);
    return next.size;
  }

  select(slots:Shift[],day:string,code:string,off:boolean){
    this.board.classList.toggle("sim-hide-off",!off);
    const next=this.cells.find(el=>el.dataset.day===day);
    if(next!==this.picked){
      this.picked?.classList.remove("sim-picked");
      this.picked=next;
      next?.classList.add("sim-picked");
    }
    const active=this.byPerson.get(code)??[];
    for(const b of active){
      const s=slots[Number(b.dataset.slot)];
      if(!b.classList.contains("sim-person"))b.classList.add("sim-person");
      const pressed=String(s.workDate===day);
      if(b.getAttribute("aria-pressed")!==pressed)b.setAttribute("aria-pressed",pressed);
    }
    for(const b of this.active)if(!active.includes(b)){
      b.classList.remove("sim-person");
      b.setAttribute("aria-pressed","false");
    }
    this.active=active;
  }
}

export function sidebar(ctx:SimulationContext,r:Report,p:Person,day:string){
  const week=weekOf(day),cap=ctx.settings.weeklyMaxMinutes;
  const hours=p.weeks.get(week)??0,t=p.days.get(day);
  const shifts=r.shifts.filter(s=>s.workDate===day&&s.employeeCode===p.code);
  const pending=ctx.baseline.items.find(i=>i.workDate===day&&i.employeeCode===p.code&&pendingTime(i));
  const warnings=r.problems.filter(i=>i.code===p.code&&i.day===day);
  const text=(label:string,v:string)=>`<div><span>${label}</span><b>${v}</b></div>`;
  const current=r.people.map((v,i)=>{
    const issues=r.problems.filter(w=>w.code===v.code&&weekOf(w.day)===week);
    const lvl=issues.some(w=>w.level==="block"||w.level==="risk")?"high":issues.length?"warn":"ok";
    return `<button class="sim-worker" aria-pressed="${p.code===v.code}" data-person="${i}"><span title="${esc(v.name+" · "+v.code)}">${esc(v.name)}</span>
    <span>${short(v.days.get(day)?.time??0)}</span><span>${short(v.weeks.get(week)??0)}</span><span>${short(v.total.time)}</span><em class="${lvl}">${lvl==="high"?"위험":lvl==="warn"?"확인":"—"}</em></button>`;
  }).join("");
  return `<section class="sim-selection"><div class="sim-name"><strong>${esc(p.name)}</strong><small>${esc(p.code)}</small><b>${day.slice(5).replace("-","/")}</b></div>
    <div class="sim-desc">${pending?esc(duty(pending))+" · 시간 확인 필요":shifts.map(s=>esc((s.original?"대체 · ":"")+duty(s)+" "+s.startTime+"~"+s.endTime+" (휴게 "+s.breakMinutes+"분)")).join("<br>")||"이 근무지의 예정 근무 없음"}</div>
    <div class="sim-inline">${pending?"":tool("edit","근무 변경","edit_calendar","sim-main")+tool("add","추가근무","add")}</div>
    <div class="sim-week"><b>${week.slice(5)} ~ ${dateAfter(week,6).slice(5)}</b><span>주 ${hh(hours)} / ${hh(cap)}</span></div>
    <progress class="${hours>cap?"sim-over":""}" max="${cap}" value="${hours}"></progress>
    <small>${hours>cap?hh(hours-cap)+" 초과":hh(cap-hours)+" 남음"} · 월 ${hh(p.total.time)}${p.outside?" (타 근무지 "+hh(p.outside)+" 포함)":""}</small>
    ${warnings.length?`<button data-sim="issues" class="sim-inline-alert">${esc(warnings[0].message)}</button>`:""}
  </section>
  <section><h3>인원별 근무시간</h3><div class="sim-person-list"><div class="sim-worker"><span>이름</span><span>당일</span><span>주간</span><span>월간</span><span>점검</span></div>${current}</div></section>
  <section><div class="sim-name"><h3>선택일 예상 수당</h3><small>시급 ${p.wages[day]?won(p.wages[day]):"미확인"}</small></div>
    <div class="sim-cash">${t?
      text("대체 / 추가",price(t,t.sub)+" / "+price(t,t.extra))+text("법정휴일",price(t,t.holiday))+text("업무 수당 합계",price(t,payable(t)))+
      text("법정 가산 참고액",price(t,t.legal)):"해당일 근무가 없습니다."}</div>
    <small>두 금액은 겹칠 수 있어 합산하지 않습니다.</small>
    ${tool("details","날짜별 산출 근거","receipt_long")}</section>`;
}
export function table(headers:string[],rows:string[][]){
  return "<table><thead><tr>"+headers.map(h=>"<th>"+esc(h)+"</th>").join("")+"</tr></thead><tbody>"+
    rows.map(row=>"<tr>"+row.map(c=>"<td>"+esc(c)+"</td>").join("")+"</tr>").join("")+"</tbody></table>";
}
export const metrics=(name:string,r:Report)=>[name,...[r.total.time,r.total.over,r.total.night].map(m=>r.total.timeUnknown?"확인 필요":hh(m)),
  price(r.total,payable(r.total)),price(r.total,r.total.legal),String(r.shortage.size),String(r.problems.length)];
export const metricHeaders=["편성","총시간","연장 참고","야간","업무 수당","법정 가산 참고","부족일","점검"];
export const notes="근로시간은 근무 시작일 기준입니다. 다른 근무지의 같은 달과 앞뒤 달은 최신 저장본을 사용합니다. 수당은 이 근무지만 계산합니다. 일반 근로 기준으로 일 8시간·주 40시간을 넘는 시간을 중복 없이 집계합니다. 연장·야간·휴일 가산 참고액은 등록 시급을 통상시급으로, 등록 공휴일을 휴일로 가정합니다. 야간 시간에서 휴게를 먼저 뺍니다. 별도 근로시간제, 주휴일 지정, 실제 휴게와 통상임금은 담당자가 확인하세요. 실적 승인 전 예상치입니다.";
export function reportDoc(site:string,month:string,plan:SimPlan,report:Report,comparison:ReturnType<typeof comparePlans>,missing:string[]):GuideDoc{
  const part=(tag:string,...children:Part[]):Part=>({tag,children});
  const grid=(head:string[],rows:string[][])=>part("table",part("thead",part("tr",...head.map(h=>part("th",h)))),
    part("tbody",...rows.map(row=>part("tr",...row.map(s=>part("td",s))))));
  const palette:Record<string,[string,string]>={
    D:["#def1ff","#134874"], E:["#ffedcf","#784108"], N:["#e9e4ff","#392971"],
    OT:["#d0f1ec","#14534a"], cover:["#ffe0ec","#86254e"], pending:["#f1f3f6","#46566c"]
  };
  const layout:Shift[]=[...report.shifts,...plan.items.filter(pendingTime)].sort((a,b)=>a.workDate.localeCompare(b.workDate));
  const details=part("table",part("thead",part("tr",...["근무일","이름","근무","시각","휴게"].map(h=>part("th",h)))),
    part("tbody",...layout.map(s=>{
      const pending=pendingTime(s);
      const [fill,ink]=palette[pending?"pending":s.original?"cover":s.dutyCode]??["#e1f0f4","#164356"];
      const fields=[s.workDate,s.employeeName||s.employeeCode,(s.original?"대체 ":"")+duty(s),
        pending?"시간 확인":s.startTime+"~"+s.endTime,pending?"—":s.breakMinutes+"분"];
      return part("tr",...fields.map((text,i)=>({tag:"td",fill,ink,children:[i===2?part("b",text):text]})));
    })));
  const t=report.total;
  const original=laborCost(comparison.plans[0].report.total);
  const costs=comparison.plans.map(({title,report:r})=>{
    const value=laborCost(r.total);
    return [title,r.total.timeUnknown?"확인 필요":hh(r.total.siteTime),price(r.total,r.total.ordinary),price(r.total,payable(r.total)),
      value===null?"확인 필요":won(value),value===null||original===null?"확인 필요":signed(value-original)];
  });
  const load=distribution(report);
  const main=[part("h3",site+" · "+month),part("p","편성 검토용 · 지급 금액 미확정"),
    grid(["편성","이곳 시간","일반 근무비","업무 수당","예상 인건비","원본 대비"],costs),
    part("aside","이 근무지의 일반 근무비와 업무 수당을 더한 예상액입니다. 업무 수당을 적용한 근무의 기본급과 법정 가산 참고액은 중복해서 더하지 않습니다."+
      (comparison.unavailable.length?" 원본에 맞지 않아 비교에서 제외한 안이 있습니다. ‘안 저장·비교’에서 확인하세요.":"")),
    grid(["편성","전체 시간","연장","야간","가산 참고(원)","부족일 / 점검"],comparison.plans.map(p=>{
      const {total,shortage,problems}=p.report;
      const hours=(minutes:number)=>total.timeUnknown?"확인 필요":hh(minutes);
      return [p.title,hours(total.time),hours(total.over),hours(total.night),price(total,total.legal).replace(/원$/,""),
        shortage.size+"일 / "+problems.length+"건"];
    })),
    part("p","대체 "+price(t,t.sub)+" · 추가 "+price(t,t.extra)+" · 법정휴일 "+price(t,t.holiday)),
    part("aside",notes+" 업무 수당과 법정 가산 참고액은 합산하지 마세요."+(missing.length?" 경계 주차 자료 미확인 "+missing.join(", "):"")),
    grid(["이름","월간","야간","업무 수당","법정 가산 참고"],report.people.map(p=>[p.name,hh(p.total.time),hh(p.total.night),price(p.total,payable(p.total)),price(p.total,p.total.legal)])),
    part("h3","현재 편성 · 이 근무지의 야간과 공휴일"),
    grid(["이름 · 사번","야간 근무","공휴일 근무"],load.rows.map(({person:p,night,holiday})=>[
      p.name+" · "+p.code,p.total.timeUnknown?"확인 필요":night.length+"일 · "+hh(p.total.siteNight),
      p.total.timeUnknown?"확인 필요":holiday.length+"일 · "+hh(p.total.siteHoliday)]))];
  return {id:"schedule-create",title:(month+" "+site+" 근무 시뮬레이션").slice(0,70),font:"Pretendard",size:14,
    chapters:[{key:"summary",label:"편성안 비교와 예상 수당",body:main},
      {key:"detail",label:"날짜별 근무 배치",body:[details]},
      {key:"review",label:"변경 이력과 점검 사항",body:[part("h3","변경 이력"),...plan.changes.history.map(s=>part("p",s)),
      part("h3","확인할 사항 "+report.problems.length+"건"),...report.problems.map(w=>part("p",w.day+" · "+w.message))]}]};
}
