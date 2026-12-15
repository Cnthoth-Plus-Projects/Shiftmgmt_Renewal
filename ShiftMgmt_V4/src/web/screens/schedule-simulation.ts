import { movable,placementOptions,transfer } from "../../shared/domain/simulation-placement";
import type { SchedulePreparationContext } from "../../shared/bridge/contracts";
import type { EmployeeRecord, ShiftPatternRecord, SiteRecord } from "../../shared/domain/model";
import { escapeGuide as esc } from "../../shared/domain/guide";
import { blankStep,changePlan,checkAssignments,work,duty,type SimPlan,type SimInput,type Shift,type Scenario,type SimRequest } from "../../shared/domain/schedule-simulation";
import { analyze,hh,won,payable,type SimulationContext,type Report } from "../../shared/domain/simulation-report";
import { downloadPdf,PerformanceGuide } from "./performance-guide";
import { SimulationCalendar,heading,tool,price,sidebar,notes,reportDoc,table,signed } from "./simulation-view";
import { changeHistory,comparePlans,scenarioLetters as letters } from "../../shared/domain/simulation-comparison";
import { costChange,estimateLabel,setupComparison,setupHistory } from "./simulation-insights";
import { editChange } from "./simulation-change";

interface Options {
  site:SiteRecord; month:string; sourceId:string; baseline:SimPlan; pattern:ShiftPatternRecord;
  dates:string[]; people:EmployeeRecord[]; context:SchedulePreparationContext;
  current:()=>boolean; apply:(plan:SimPlan,onRefused:(message:string)=>void)=>Promise<void>;
}
const defaultHint="근무를 누르면 가능한 자리가 표시됩니다. 왼쪽 점을 잡아 끌어도 됩니다.";

const money=(n:number,unknown:boolean)=>unknown?"확인 필요":won(n);
const formatDay=(date:string)=>date.slice(5).replace("-","/");
export class ScheduleSimulation {
  private box=document.createElement("dialog");
  private popup?:HTMLDialogElement;
  private help=new PerformanceGuide();
  private request!:SimRequest;
  private ctx!:SimulationContext;
  private report!:Report;
  private base!:Report;
  private plan:SimPlan;
  private steps:SimInput[]=[];
  private redo:SimInput[]=[];
  private minimum:Record<string,number>={};
  private saved="";
  private day:string;
  private code:string;
  private off=true;
  private selected?:Shift;
  private drag?:Shift;
  private slots:Shift[]=[];
  private board!:SimulationCalendar;
  private disposed=false;
  constructor(private options:Options){
    this.plan=options.baseline;
    this.saved=this.signature();
    const first=this.plan.items.find(work)??this.plan.items[0];
    this.code=first.employeeCode;this.day=first.workDate;
  }
  private get correctionCount(){return this.options.baseline.holidayCorrections??0;}
  private get changeCount(){return this.steps.length+this.correctionCount;}
  private signature(){return JSON.stringify([this.steps,this.minimum]);}
  private warnExit=(event:BeforeUnloadEvent)=>{
    if(this.signature()!==this.saved){event.preventDefault();event.returnValue="";}
  };
  dispose(){
    window.removeEventListener("beforeunload",this.warnExit);
    this.disposed=true;this.help.close();this.popup?.close();this.box.close();this.box.remove();
  }
  private query=<T extends HTMLElement=HTMLButtonElement>(sel:string)=>this.box.querySelector<T>(sel)!;
  async open(){
    const o=this.options;
    this.box.className="sim-window";this.box.id="schedule-simulation";
    this.box.setAttribute("aria-label","근무 시뮬레이션");
    this.box.innerHTML="<p>배정, 근무 이력과 근무일별 시급을 불러오고 있습니다…</p>";
    document.body.append(this.box);this.box.showModal();
    this.box.oncancel=e=>{e.preventDefault();if(this.picking)this.choose();else this.close();};
    window.addEventListener("beforeunload",this.warnExit);
    try{
      const source=JSON.stringify([o.sourceId,o.pattern.id,[...(o.baseline.exclusions??[])].map(([k,v])=>[k,[...v]]),o.baseline.items.map(s=>[s.employeeCode,s.workDate,s.dutyCode,s.startTime,s.endTime,s.breakMinutes,s.teamLabel]),o.baseline.changes]);
      const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(source));
      const codes=new Set(o.baseline.items.map(i=>i.employeeCode));
      this.request={site:o.site.id,month:o.month,source:Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,"0")).join(""),workers:[...codes]};
      const bridge=window.appBridge!;
      const data=await bridge.getSimulationData(this.request);
      if(!o.current()||this.disposed)return this.dispose();
      if(!data.ok)throw new Error(data.message);
      this.ctx={baseline:o.baseline,dates:o.dates,pattern:o.pattern,settings:o.context.warningSettings,holidays:new Set(o.context.publicHolidayDates),
        people:new Map(o.people.map(p=>[p.employeeCode,p])),data:data.data,others:data.data.others,missingMonths:data.data.missingMonths};
      this.base=analyze(this.ctx,this.plan);
      this.box.innerHTML=heading(o.site.name,o.month)+`<div class="sim-body">
        <div class="sim-calendar"><div class="sim-tip"><span aria-live="polite">${defaultHint}</span><button data-sim="unpick" hidden>선택 해제</button>
        <label><input id="sim-off" type="checkbox" checked> 비번 표시</label></div>
        <div class="sim-board"></div></div><aside class="sim-side"></aside></div>
        <footer class="sim-bottom"><div class="sim-stats"></div><div class="sim-actions">
        ${tool("history","변경 이력","history")+tool("issues","점검","fact_check")+tool("apply","근무표 반영","check_circle","sim-main")}</div></footer>
        <div role="status" class="sim-status"></div>`;
      this.install();this.render(this.base);
      this.query('[data-sim="help"]').focus();
    }catch(e){
      this.box.innerHTML=`<p>${esc((e as Error).message)} 자료를 다시 조회해 주세요.</p>${tool("close","닫기")}`;
      this.query("button").onclick=()=>this.dispose();
    }
  }
  private modal(title:string,body:string,wide=false,prepare?:(dialog:HTMLDialogElement)=>void){
    this.popup?.close();
    const pop=this.popup=document.createElement("dialog");
    pop.className="sim-window sim-popup"+(wide?" sim-wide":"");
    pop.setAttribute("aria-label",title);
    pop.innerHTML=`<header class="sim-title"><h2>${esc(title)}</h2>${tool("back","닫기","close")}</header><div class="sim-content">${body}</div>`;
    pop.onclick=e=>{if((e.target as Element).closest('[data-sim="back"]'))pop.close();};
    pop.addEventListener("close",()=>pop.remove(),{once:true});prepare?.(pop);document.body.append(pop);pop.showModal();
    return pop;
  }
  private tell(message:string){this.query(".sim-status").textContent=message;}
  private close(){
    if(this.signature()===this.saved)return this.dispose();
    const pop=this.modal("저장하지 않은 변경이 있습니다","<p>나중에 다시 열려면 안을 저장하세요. 원래 근무표는 바뀌지 않습니다.</p><div class='sim-foot'>"+
      tool("back","계속 검토")+tool("discard","저장 안 하고 닫기")+tool("save","안 저장","save","sim-main")+"</div>");
    pop.querySelector<HTMLButtonElement>('[data-sim="discard"]')!.onclick=()=>this.dispose();
    pop.querySelector<HTMLButtonElement>('[data-sim="save"]')!.onclick=()=>this.scenarios(true);
  }
  private picking?:Shift;
  private allowed!:ReturnType<typeof placementOptions>;
  private choose(row?:Shift){
    const source=row&&movable(row)?row:undefined;
    if(source===this.picking)return;
    this.picking=source;
    const count=this.board.targets(this.slots,source,this.allowed);
    const tip=this.query<HTMLElement>(".sim-tip span");
    this.query('[data-sim="unpick"]').hidden=!source;
    if(source){
      tip.textContent=(source.employeeName||source.employeeCode)+" · "+(count?"파란 테두리 "+count+"개 중 바꿀 자리를 누르거나 끌어 놓으세요.":"현재 옮길 수 있는 자리가 없습니다.");
    }else tip.textContent=defaultHint;
  }
  private place(source:Shift,b:HTMLElement|null,day?:string){
    const row=b?this.slots[Number(b.dataset.slot)]:undefined;
    if(!day||row===source)return;
    const to=row?.employeeCode??source.employeeCode;
    const reason=this.allowed(source,day,to);
    const kind=row?.original||row?.extra!==undefined?undefined:transfer(reason);
    if(!kind){
      const hint=row?.original||row?.extra!==undefined?"대체·추가근무는 먼저 취소하세요.":row&&work(row)?reason.swap:reason.move;
      this.tell(hint+" 파란 테두리 안의 자리를 선택하세요.");
      return;
    }
    this.choose();
    this.edit(source,{...blankStep(source.workDate,source.employeeCode),target:day,to,kind});
  }
  private install(){
    const board=this.query(".sim-board");
    this.board=new SimulationCalendar(board);
    const find=(e:Event)=>(e.target as Element).closest<HTMLElement>("[data-slot]");
    board.ondragstart=e=>{
      const b=find(e);
      if(!b||!b.draggable||!e.dataTransfer){e.preventDefault();return;}
      const source=this.slots[Number(b.dataset.slot)];
      if(!source||!movable(source)||(this.picking&&source!==this.picking)){e.preventDefault();return;}
      this.drag=source;
      e.dataTransfer.setData("text/plain","근무");e.dataTransfer.effectAllowed="move";
      b.classList.add("dragging");
      this.choose(source);
    };
    let over:HTMLElement|null=null;
    const mark=(target:HTMLElement|null)=>{
      if(over===target)return;
      over?.classList.remove("dropping");
      over=target;
      over?.classList.add("dropping");
    };
    const clear=()=>{mark(null);board.querySelector(".dragging")?.classList.remove("dragging");};
    board.ondragover=e=>{
      if(!this.drag)return;
      const b=find(e);
      const cell=(e.target as Element).closest<HTMLElement>("[data-day]");
      const valid=b?!!b.dataset.route:!!cell&&!this.allowed(this.drag,cell.dataset.day!,this.drag.employeeCode).move;
      mark(valid?b??cell:null);
      e.preventDefault();
      if(e.dataTransfer)e.dataTransfer.dropEffect=valid?"move":"none";
    };
    board.ondragend=()=>{clear();this.drag=undefined;};
    board.ondrop=e=>{
      if(!this.drag)return;
      e.preventDefault();const from=this.drag;this.drag=undefined;clear();
      this.place(from,find(e),(e.target as Element).closest<HTMLElement>("[data-day]")?.dataset.day);
    };
    this.query<HTMLInputElement>("#sim-off").onchange=e=>{this.off=(e.target as HTMLInputElement).checked;this.board.select(this.slots,this.day,this.code,this.off);};
    this.box.onclick=e=>{
      const b=(e.target as Element).closest<HTMLButtonElement>("button");
      if(!b)return;
      const {slot,sim,date,idle,person}=b.dataset;
      if(slot!==undefined){
        const picked=this.slots[Number(slot)];
        if(this.picking){
          if(picked===this.picking)this.choose();
          else this.place(this.picking,b,picked.workDate);
          return;
        }
        this.select(picked.workDate,picked.employeeCode,picked);
        this.choose(picked);return;
      }
      if(date||idle){if(idle)this.off=true;this.select((date||idle)!,this.code);return;}
      if(person!==undefined){
        const code=this.report.people[Number(person)].code;
        const source=this.slots.find(s=>s.workDate===this.day&&s.employeeCode===code&&movable(s));
        this.select(this.day,code,source);
        this.choose(source);return;
      }
      if(sim)this.choose();
      switch(sim){
        case "unpick":break;
        case "close":this.close();break;
        case "undo":this.redo.push(this.steps.pop()!);this.replay();break;
        case "redo":this.steps.push(this.redo.pop()!);this.replay();break;
        case "reset":this.confirm("처음 배치로 돌아갈까요?","지금 편집 중인 변경과 필요 인원 설정만 초기화합니다. 저장한 안은 유지됩니다.","초기화",()=>{this.steps=[];this.minimum={};this.redo=[];this.replay();});break;
        case "edit":this.beginEdit();break;
        case "add":this.beginEdit(true);break;
        case "history":this.history();break;
        case "cost":
        case "plans":this.scenarios();break;
        case "needs":this.staffing();break;
        case "issues":this.issues();break;
        case "details":this.details();break;
        case "apply":this.apply();break;
        case "help":void this.help.open("start","schedule-simulation");break;
        case "pdf":void downloadPdf(reportDoc(this.options.site.name,this.options.month,this.plan,this.report,this.compare(),this.ctx.missingMonths),b,this.query(".sim-status"));break;
      }
    };
  }
  private select(day:string,code:string,picked?:Shift){
    if(!picked)this.choose();
    const moved=day!==this.day;
    this.day=day;this.code=code;this.selected=picked;
    this.showSelection();
    if(!picked&&moved)this.query(`[data-day="${day}"]`)?.scrollIntoView({block:"nearest"});
  }
  private showSelection(){
    const r=this.report,p=r.people.find(person=>person.code===this.code)??r.people[0];
    this.code=p.code;
    this.board.select(this.slots,this.day,p.code,this.off);
    this.query<HTMLInputElement>("#sim-off").checked=this.off;
    const side=this.query(".sim-side");
    side.innerHTML=sidebar(this.ctx,r,p,this.day);
  }
  private render(prepared?:Report){
    const r=this.report=prepared??analyze(this.ctx,this.plan,this.minimum);
    this.choose();
    this.allowed=placementOptions(this.plan,this.ctx.others);
    this.selected=undefined;
    this.slots=this.board.draw(this.ctx,r,this.plan);
    this.showSelection();
    const t=r.total,base=this.base.total,delta=payable(t)-payable(base);
    this.query(".sim-stats").innerHTML=`<span>변경 <b>${this.changeCount}건</b></span><span>월 업무 수당 <b>${price(t,payable(t))}</b>
      <em>${base.unknown||t.unknown?"":signed(delta)}</em></span><span>가산 참고 <b>${price(t,t.legal)}</b></span>
      <button type="button" data-sim="cost" title="안별 예상 인건비와 근무시간 비교">인건비 차액 ${costChange(base,t)}</button>`;
    const btn=(name:string)=>this.query(`[data-sim="${name}"]`);
    btn("undo").disabled=!this.steps.length;btn("redo").disabled=!this.redo.length;
    btn("apply").disabled=!this.changeCount;
    const issues=this.query('.sim-bottom [data-sim="issues"]');
    issues.textContent="점검 "+r.problems.length+"건";
    issues.classList.toggle("warn",!!r.problems.length);
    this.tell((this.correctionCount?"기존 공휴일 석간 "+this.correctionCount+"건을 비번으로 표시했습니다. ‘변경 이력’에서 확인하세요.":"편성 검토용 · 실적과 지급액은 확정되지 않습니다.")+(this.ctx.missingMonths.length?"  "+this.ctx.missingMonths.join(", ")+" 저장본 없음 · 월 경계 주간 합계와 휴식을 확인하세요.":""));
  }
  private replay(){
    this.plan=this.steps.reduce(changePlan,this.ctx.baseline);
    this.render(!this.steps.length&&!Object.keys(this.minimum).length?this.base:undefined);
  }
  private update(step:SimInput,prepared?:{plan:SimPlan;report:Report}){
    try{
      this.plan=prepared?.plan??changePlan(this.plan,step);
      this.steps.push(step);this.redo=[];this.popup?.close();
      const moved=this.day!==step.target;
      this.day=step.target;this.code=step.to;this.render(prepared?.report);
      if(moved)this.query(`[data-day="${this.day}"]`)?.scrollIntoView({block:"nearest"});
    }catch(e){this.modal("변경 확인",esc((e as Error).message));}
  }
  private edit(src:Shift,step:SimInput){
    this.modal("근무 변경 방식 선택","",false,box=>
      editChange(box,this.ctx,this.plan,this.report,src,step,this.minimum,(s,preview)=>this.update(s,preview)));
  }
  private beginEdit(extra=false){
    const row:Shift|undefined=this.selected??this.report.shifts.find(s=>s.workDate===this.day&&s.employeeCode===this.code)??this.plan.items.find(s=>s.workDate===this.day&&s.employeeCode===this.code);
    if(!row)return this.tell("이 날짜에 배정된 근무자를 먼저 선택하세요.");
    const step=blankStep(this.day,this.code);
    if(!extra&&(row.original||row.extra!==undefined)){
      Object.assign(step,row.original?{kind:"undo-cover",from:row.original}:{kind:"undo-extra",start:row.startTime,end:row.endTime});
      return this.confirm(row.original?"대체근무 취소":"추가근무 취소",this.day+" "+row.employeeName+" · "+row.startTime+"~"+row.endTime+" 근무를 취소할까요?","근무 취소",()=>this.update(step));
    }
    if(!extra&&work(row)){step.kind="swap";step.to="";}
    this.edit(row,step);
  }
  private confirm(title:string,body:string,label:string,ok:()=>void){
    const dialog=this.modal(title,`<p>${esc(body)}</p><div class="sim-foot">${tool("back","취소")+tool("yes",label,"check","sim-main")}</div>`);
    dialog.querySelector<HTMLButtonElement>('[data-sim="yes"]')!.onclick=()=>{dialog.close();ok();};
  }

  private history(){
    const rows=changeHistory(this.ctx,this.plan,this.steps);
    this.modal("변경 이력","",true,pop=>setupHistory(pop,rows,point=>{
      this.off=true;
      this.select(point.day,point.code??this.code);
      const cell=this.query<HTMLElement>(`[data-day="${point.day}"]`);
      cell.scrollIntoView({block:"nearest"});
      cell.querySelector<HTMLButtonElement>("[data-date]")?.focus({preventScroll:true});
    }));
  }
  private issues(){
    const issues=this.report.problems;
    const rows=issues.map((w,i)=>`<li><span><b>${w.day} · ${{block:"배치 충돌",risk:"기준 초과",review:"근무 확인",staff:"인원 부족",pay:"수당 확인"}[w.level]}</b><br>${esc(w.message)}</span>
      <button data-jump="${i}">해당 날짜 보기</button></li>`);
    const pop=this.modal("근무와 수당 점검",`<p>${notes}</p>
      <p>${this.ctx.missingMonths.length?this.ctx.missingMonths.join(", ")+"의 근무 자료가 없어 해당 주는 일부 시간만 집계했습니다.":""}
      근무를 조정하려면 날짜를 열고 근무 변경 → 교환 가능한 인원 찾기를 누르세요.</p>
      ${issues.some(i=>i.pendingTime)?tool("sites","근무지 관리 열기","location_city"):""}
      ${issues.some(i=>i.level==="pay")?"<div class='sim-inline'>"+tool("workforce","인력 관리 열기")+tool("operations","운영 관리 열기")+"</div>":""}
      <ul class="sim-issues">${rows.join("")||"현재 불러온 근무표에서 설정 기준을 넘은 항목이 없습니다."}</ul>`,true);
    pop.querySelectorAll<HTMLButtonElement>("[data-jump]").forEach(b=>b.onclick=()=>{
      const w=issues[Number(b.dataset.jump)];pop.close();this.select(w.day,w.code||this.code);
    });
    for(const id of ["workforce","operations","sites"]){
      const action=pop.querySelector<HTMLButtonElement>(`[data-sim="${id}"]`);
      if(!action)continue;
      const nav=document.querySelector<HTMLButtonElement>(`.nav-list [data-id="${id}"]`);
      action.disabled=!nav;
      action.onclick=()=>this.confirm("설정 화면으로 이동","시뮬레이션을 닫습니다. 저장하지 않은 안은 사라집니다. 계속하려면 먼저 ‘안 저장·비교’에서 보관하세요.","닫고 이동",()=>{this.dispose();nav?.click();});
    }
  }
  private details(){
    const p=this.report.people.find(p=>p.code===this.code)!;
    const shifts=this.report.shifts.filter(s=>s.employeeCode===p.code);
    const rows=this.ctx.dates.filter(d=>p.days.has(d)).map(d=>{
      const t=p.days.get(d)!;
      if(this.report.problems.some(i=>i.pendingTime&&i.code===p.code&&i.day===d))return [formatDay(d),"시간 확인 필요","—","—","—","—","—"];
      return [formatDay(d),shifts.filter(s=>s.workDate===d).map(s=>duty(s)+" "+s.startTime+"~"+s.endTime).join(", ")||"타 근무지",
        hh(t.time),hh(t.over),hh(t.night),price(t,payable(t)),price(t,t.legal)];
    });
    const t=p.days.get(this.day);
    this.modal(p.name+" · 날짜별 산출 근거",`<h3>${this.day} · 시급 ${p.wages[this.day]?won(p.wages[this.day]):"미확인"}</h3>
      <p>${esc(p.lines.get(this.day)?.join("\n")||"별도 업무 수당 대상이 없습니다.")}</p>
      ${t?`<p>법정 가산 참고액 · 연장 ${price(t,t.overPay)} / 야간 ${price(t,t.nightPay)} / 휴일 ${price(t,t.holidayPay)}</p>`:""}
      <p>${notes} 두 금액은 합산하지 않습니다.</p>
      ${table(["날짜","이곳의 근무","일 합계","연장 참고","야간","업무 수당","가산 참고"],rows)}
      <p>월 업무 수당 ${price(p.total,payable(p.total))} · 법정 가산 참고액 ${price(p.total,p.total.legal)}</p>`,true);
  }
  private staffing(){
    const controls=[["D","주간"],["E","석간"],["N","야간"]].map(([k,v])=>`<label>${v}<input type="number" data-min="${k}" min="0" max="999" placeholder="원래 인원" value="${this.minimum[k]??""}"></label>`);
    const pop=this.modal("날짜별 필요 인원 점검",`<p>비워 두면 원래 근무표의 날짜별 인원과 비교합니다. 숫자를 넣으면 매일 해당 인원을 기준으로 확인합니다. 추가근무는 기본 배치에 포함되지 않습니다.</p>
      <div class="sim-fields">${controls.join("")}</div>
      <div class="sim-foot">${tool("back","취소")+tool("set","기준 적용","check","sim-main")}</div>`);
    pop.querySelector<HTMLButtonElement>('[data-sim="set"]')!.onclick=()=>{
      const values:Record<string,number>={};
      for(const f of Array.from(pop.querySelectorAll<HTMLInputElement>("[data-min]"))){
        if(!f.reportValidity())return;
        if(f.value)values[f.dataset.min!]=f.valueAsNumber;
      }
      this.minimum=values;pop.close();this.render();
    };
  }
  private compare(){
    return comparePlans(this.ctx,this.base,this.report,this.minimum);
  }
  private scenarios(saving=false){
    const set=this.ctx.data.scenarios;
    const {plans,unavailable}=this.compare();
    const slots=letters.map((l,i)=>{
      const saved=set.entries[i];
      return `<div class="sim-line"><label>${l}안 <input data-title="${i}" maxlength="40" aria-label="${l}안 이름" value="${esc(saved?.name??l+"안")}"></label>
        <span>${saved?esc(new Date(saved.savedAt).toLocaleString("ko-KR")):"비어 있음"}</span>
        <button data-store="${i}">${saved?"덮어쓰기":"저장"}</button><button data-load="${i}" ${saved&&!unavailable.includes(i)?"":"disabled"}>불러오기</button></div>`;
    });
    const warning=unavailable.length?`<p class="sim-effect warn">${unavailable.map(i=>letters[i]+"안").join(", ")}은 현재 원본과 맞지 않아 비교에서 제외했습니다. 저장 내용은 유지됩니다. 원본과 배정을 확인하세요.</p>`:"";
    const dialog=this.modal("시뮬레이션 안 저장·비교",`<div class="sim-storage">
      <p>현재 편성을 보관할 칸에 이름을 적고 ‘저장’을 누르세요. 같은 PC에서 같은 근무지·월·원본을 열면 불러올 수 있습니다.</p>
      ${slots.join("")}<div role="status"></div></div>${warning}`,true,pop=>setupComparison(pop,plans,saving));
    const message=dialog.querySelector<HTMLElement>("[role=status]")!;
    dialog.querySelectorAll<HTMLButtonElement>("[data-store]").forEach(b=>b.onclick=async()=>{
      const slot=Number(b.dataset.store);
      const name=dialog.querySelector<HTMLInputElement>(`[data-title="${slot}"]`)!.value.trim();
      if(!name){message.textContent="이름을 입력하세요.";return;}
      if(set.entries[slot]&&!b.dataset.confirm){b.dataset.confirm="yes";b.textContent="저장 확인";message.textContent=letters[slot]+"안의 내용을 바꿉니다. 저장 확인을 한 번 더 누르세요.";return;}
      const entry:Scenario={name,steps:this.steps,minimum:this.minimum,savedAt:""};
      const snapshot=this.signature();
      b.disabled=true;
      try{
        const response=await window.appBridge!.saveSimulationScenario({...this.request,revision:set.revision,entry,slot});
        if(!response.ok)throw new Error(response.message);
        this.ctx.data.scenarios=response.data;this.saved=snapshot;
        if(dialog.open){dialog.close();this.tell(letters[slot]+"안을 저장했습니다. 근무표는 변경하지 않았습니다.");}
      }catch(e){message.textContent=(e as Error).message;b.disabled=false;}
    });
    dialog.querySelectorAll<HTMLButtonElement>("[data-load]").forEach(b=>b.onclick=()=>{
      const entry=set.entries[Number(b.dataset.load)];
      const load=()=>{
        this.steps=entry.steps.slice();this.minimum={...entry.minimum};this.redo=[];this.replay();
        this.saved=this.signature();dialog.close();this.tell(entry.name+"을 불러왔습니다.");
      };
      if(this.signature()===this.saved)load();
      else this.confirm("저장한 안 불러오기","저장하지 않은 변경은 사라집니다. "+entry.name+"을 불러올까요?","불러오기",load);
    });
  }
  private apply(){
    if(!this.options.current()||!this.changeCount)return;
    if(this.report.problems.some(p=>p.level==="block"))return this.issues();
    try{checkAssignments(this.plan,this.options.month);}catch(e){this.modal("배치를 확인하세요",esc((e as Error).message));return;}
    const total=this.report.total;
    const check=this.report.problems.length>0||this.ctx.missingMonths.length>0;
    const timeIssues=this.report.problems.filter(p=>p.pendingTime);
    const pop=this.modal("새 근무표에 반영",`<h3>${esc(this.options.site.name)} · ${this.options.month} · 변경 ${this.changeCount}건</h3>
      <p>기존 근무표와 실적은 유지하고 새 근무표와 Excel 파일을 만듭니다. 게시와 실적 승인은 별도로 진행합니다.</p>
      <p>대체 ${this.plan.changes.covers.length}건 · 추가 ${this.plan.changes.extras.length}건 · 월 업무 수당 ${money(payable(total),total.unknown)}</p>
      <p>예상 인건비 ${estimateLabel(this.base.total)} → ${estimateLabel(total)} (원본 대비 ${costChange(this.base.total,total)})</p>
      ${this.correctionCount?`<div class="sim-effect">${esc(this.ctx.baseline.changes.history.slice(-this.correctionCount).join("\n"))}</div>`:""}
      ${timeIssues.length?`<div class="sim-effect warn">시간 미확정 ${timeIssues.length}건 · ${timeIssues[0].day} ${esc(timeIssues[0].message)}</div>`:""}
      ${check?`<div class="sim-effect warn">점검 ${this.report.problems.length}건 · ${this.ctx.missingMonths.length?"앞뒤 달 저장본 일부 없음":""}
      ${esc(this.report.problems.filter(p=>!p.pendingTime).slice(0,3).map(p=>p.message).join("\n"))}
      ${tool("inspect","점검 목록 열기")}</div><label><input type="checkbox" id="sim-ack"> 점검 내용과 미확인 항목을 검토했습니다.</label>`:""}
      <div class="sim-foot">${tool("back","취소")+tool("commit","저장하고 Excel 만들기","save","sim-main")}</div>`);
    const commit=pop.querySelector<HTMLButtonElement>('[data-sim="commit"]')!;
    if(check){
      commit.disabled=true;
      const ack=pop.querySelector<HTMLInputElement>("#sim-ack")!;
      ack.onchange=()=>{commit.disabled=!ack.checked;};
      pop.querySelector<HTMLButtonElement>('[data-sim="inspect"]')!.onclick=()=>this.issues();
    }
    commit.onclick=()=>{
      if(commit.disabled||this.disposed||!this.options.current())return;
      commit.disabled=true;
      pop.close();
      // Keep the editable plan until the server has accepted the save.
      this.box.close();
      void this.options.apply(this.plan,message=>{
        if(this.disposed||!this.options.current())return;
        this.box.showModal();
        this.modal("저장 결과를 확인하세요","<p>"+esc(message)+"</p><p>편집하던 내용은 유지했습니다. ‘안 저장·비교’에서 보관할 수 있습니다.</p><div class='sim-foot'>"+tool("back","편집으로 돌아가기","edit_calendar","sim-main")+"</div>");
      }).finally(()=>{if(!this.box.open)this.dispose();});
    };
  }
}
