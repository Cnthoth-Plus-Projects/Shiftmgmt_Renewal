import { placementOptions,movable,transfer,ways,type Way } from "../../shared/domain/simulation-placement";
import { escapeGuide as esc } from "../../shared/domain/guide";
import { changePlan,duty,work,blankStep,actionNames,type Shift,type SimInput,type SimPlan } from "../../shared/domain/schedule-simulation";
import { analyze,weekOf,hh,type SimulationContext,type Report,payable,won } from "../../shared/domain/simulation-report";
import { tool } from "./simulation-view";
import { costChange,estimateLabel } from "./simulation-insights";

type Candidate={step:SimInput;label:string;hours:number};
export function recommend(ctx:SimulationContext,plan:SimPlan,src:Shift,report:Report):Candidate[]{
  const result:Candidate[]=[];
  const day=src.workDate;
  const codes=new Set([src.employeeCode]);
  for(const same of plan.items.filter(i=>i.workDate===day)){
    const to=same.employeeCode;
    if(codes.has(to))continue;
    codes.add(to);
    const from=src.employeeCode;
    const include=(i:Shift)=>i.employeeCode===from||i.employeeCode===to;
    const scope={...ctx,others:ctx.others.filter(include),baseline:{...ctx.baseline,items:ctx.baseline.items.filter(include)}};
    const paired={...plan,items:plan.items.filter(include),changes:{
      history:[],extras:plan.changes.extras.filter(e=>codesForPair(e.worker)),
      covers:plan.changes.covers.filter(c=>codesForPair(c.original)&&codesForPair(c.worker))
    }};
    function codesForPair(c:string){return c===from||c===to;}
    const choices=work(same)?[same]:[...plan.items.filter(i=>i.employeeCode===to&&work(i)).sort((a,b)=>Math.abs(Date.parse(a.workDate)-Date.parse(day))-Math.abs(Date.parse(b.workDate)-Date.parse(day))),same];
    for(const dest of choices){
      const step:SimInput={...blankStep(day,from),kind:work(dest)?"swap":"move",to,target:dest.workDate};
      try{
        // Include all affected covers when there is a third person in the chain.
        const linked=plan.changes.covers.some(c=>codesForPair(c.worker)!==codesForPair(c.original));
        const next=changePlan(linked?plan:paired,step);
        const r=analyze(linked?ctx:scope,next);
        const affected=[day,dest.workDate].map(weekOf);
        const trouble=r.problems.some(w=>codesForPair(w.code)&&w.level!=="pay"&&
          (w.level==="block"||affected.includes(weekOf(w.day))||!report.problems.some(p=>p.message===w.message)));
        if(trouble)continue;
        const hours=r.people.find(p=>p.code===to)!.weeks.get(weekOf(day))??0;
        result.push({step,hours,label:(same.employeeName||to)+" · "+actionNames[step.kind]+" · "+dest.workDate.slice(5)+" "+duty(dest)+" · 변경 후 주 "+hh(hours)});
        break;
      }catch{continue;}
    }
  }
  return result.sort((a,b)=>a.hours-b.hours);
}

export function editChange(dialog:HTMLDialogElement,ctx:SimulationContext,plan:SimPlan,report:Report,src:Shift,initial:SimInput,
  minimum:Record<string,number>,onChange:(step:SimInput,preview:{plan:SimPlan;report:Report})=>void){
  const body=dialog.querySelector<HTMLElement>(".sim-content")!;
  const start=src.startTime,end=src.endTime;
  const descriptions={swap:"두 자리의 담당자를 서로 바꿉니다. 대체 실적은 만들지 않습니다.",
    cover:"원래 근무를 휴무 처리하고 같은 날 대체근무표에 대신 일한 사람을 기록합니다.",
    move:"비번인 사람에게 선택한 근무를 옮깁니다. 날짜가 바뀌어도 원래 시간대를 유지합니다.",
    extra:"기존 배치를 유지하고 연장근무표에 시간을 추가합니다. 끝이 이르면 다음 날까지 이어집니다."};
  body.innerHTML=`<p class="sim-source">${src.workDate} · ${esc(src.employeeName||src.employeeCode)} · ${esc(duty(src))} ${work(src)?esc(start+"~"+end):""}</p>
    <div class="sim-types">${ways.map(k=>`<button data-mode="${k}" ${!work(src)&&k!=="extra"?"disabled":""}>${actionNames[k]}</button>`).join("")}</div>
    <p class="sim-explain"></p>
    <div class="sim-fields"><label>배치 날짜<input type="date" id="sim-target" min="${ctx.dates[0]}" max="${ctx.dates.at(-1)}"></label>
      <label>근무자<select id="sim-to"></select></label></div>
    <div class="sim-fields sim-times"><label>시작 시각<input type="time" id="sim-start"></label>
      <label>종료 시각<input type="time" id="sim-end"></label></div>
    <div class="sim-effect" role="status"></div>
    <details class="sim-recommend"><summary>교환 가능한 인원 찾기</summary><div></div></details>
    <div class="sim-foot">${tool("back","취소")}${tool("change","변경 적용","check","sim-main")}</div>`;
  const q=<T extends HTMLElement=HTMLInputElement>(s:string)=>body.querySelector<T>(s)!;
  const date=q("#sim-target"),worker=q<HTMLSelectElement>("#sim-to"),begin=q("#sim-start"),finish=q("#sim-end");
  const ok=q<HTMLButtonElement>('[data-sim="change"]');
  let step={...initial};
  begin.value=step.start;finish.value=step.end;
  let prepared:{plan:SimPlan;report:Report}|undefined;
  const check=placementOptions(plan,ctx.others);
  const buttons=Array.from(body.querySelectorAll<HTMLButtonElement>("[data-mode]"));
  function availability(){
    const day=date.value,code=worker.value;
    const reasons=check(src,day,code);
    if(!code){
      const possible=plan.items.filter(s=>s.workDate===day).map(s=>check(src,day,s.employeeCode));
      for(const way of ways){
        reasons[way]=possible.some(a=>!a[way])?"":possible[0]?.[way]||"배정된 직원이 없는 날짜입니다.";
      }
    }
    let kind=step.kind as Way;
    if(reasons[kind]&&kind!=="extra"){
      const alternative=transfer(reasons);
      if(alternative){kind=alternative;step={...step,kind};}
    }
    for(const b of buttons){
      const way=b.dataset.mode as Way;
      b.disabled=!!reasons[way];
      b.title=reasons[way]||descriptions[way];
      b.setAttribute("aria-pressed",String(!b.disabled&&kind===way));
    }
    const blocked=reasons[kind];
    q(".sim-explain").textContent=blocked?"날짜나 근무자를 바꾸면 가능한 방식이 다시 표시됩니다.":descriptions[kind];
    q(".sim-times").hidden=kind!=="extra";
    q(".sim-recommend").hidden=!movable(src);
    return !day?"배치할 날짜를 선택하세요.":!code?"변경할 근무자를 선택하세요.":blocked;
  }
  function preview(){
    prepared=undefined;
    step={...step,target:date.value,to:worker.value,start:begin.value,end:finish.value};
    const effect=q(".sim-effect");
    ok.disabled=true;
    const issue=availability();
    if(issue){effect.textContent=issue;effect.classList.toggle("warn",!!worker.value);return;}
    try{
      const next=changePlan(plan,step);
      const r=analyze(ctx,next,minimum);
      const conflict=r.problems.find(p=>p.level==="block");
      if(conflict)throw new Error(conflict.message);
      const affected=r.people.filter(p=>p.code===step.to||p.code===step.from);
      const weeks=Array.from(new Set([step.target,step.date].map(weekOf)));
      const rows=affected.map(p=>{
        const before=report.people.find(pp=>pp.code===p.code)!;
        return (p.name+" · "+weeks.map(w=>w.slice(5)+" 주 "+hh(before.weeks.get(w)??0)+" → "+hh(p.weeks.get(w)??0)).join(" / "));
      });
      if(step.kind==="extra"){
        const last=next.changes.extras.length-1;
        rows.push("휴게 "+r.shifts.find(s=>s.extra===last)!.breakMinutes+"분 자동 차감");
      }
      rows.push(report.total.unknown||r.total.unknown?"확인할 항목이 있어 월 수당은 점검 목록에서 확인하세요.":"월 업무 수당 "+won(payable(report.total))+" → "+won(payable(r.total)));
      rows.push("예상 인건비 "+estimateLabel(report.total)+" → "+estimateLabel(r.total)+" ("+costChange(report.total,r.total)+")");
      const newProblems=r.problems.filter(w=>!report.problems.some(p=>p.message===w.message&&p.day===w.day));
      effect.textContent=next.changes.history.at(-1)+"\n"+rows.join("\n")+(newProblems.length?"\n점검 "+newProblems.length+"건 · "+newProblems[0].message:"");
      effect.classList.toggle("warn",!!newProblems.length);
      prepared={plan:next,report:r};
      ok.disabled=false;
    }catch(e){effect.textContent=(e as Error).message;effect.classList.add("warn");ok.disabled=true;}
  }
  function options(){
    const rows=plan.items.filter(i=>i.workDate===date.value);
    const entries=rows.map(i=>{
      const choice=check(src,date.value,i.employeeCode);
      const how=transfer(choice);
      const label=(i.employeeName||i.employeeCode)+" · "+(i.teamLabel??"")+" "+duty(i)+" ("+i.employeeCode+")";
      const option=new Option(label,i.employeeCode);
      option.title=how?actionNames[how]+" 가능":choice.extra||"추가근무만 가능";
      option.disabled=!how&&!!choice.extra;
      return option;
    });
    worker.replaceChildren(new Option("근무자 선택",""),...entries);
    worker.value=rows.some(i=>i.employeeCode===step.to)?step.to:"";
    preview();
  }
  function mode(){
    date.value=step.target;
    options();
  }
  for(const b of buttons)b.onclick=()=>{
    if(b.disabled)return;
    step={...step,kind:b.dataset.mode as Way};
    preview();
  };
  const details=q<HTMLDetailsElement>(".sim-recommend");
  details.ontoggle=()=>{
    if(!details.open)return;
    const target=q(".sim-recommend div");
    const choices=recommend(ctx,plan,src,report);
    target.textContent=choices.length?"시간 중복, 주간 한도와 휴식 조건을 먼저 확인했습니다.":"조건을 만족하는 인원이 없습니다. 다른 날짜를 선택해 보세요.";
    choices.forEach(c=>{
      const b=document.createElement("button");b.textContent=c.label;
      b.onclick=()=>{step=c.step;begin.value=step.start;finish.value=step.end;details.open=false;mode();};target.append(b);
    });
  };
  date.oninput=options;date.onchange=options;worker.onchange=preview;begin.oninput=preview;finish.oninput=preview;
  ok.onclick=()=>{
    if(!prepared||ok.disabled||!dialog.open)return;
    onChange(step,prepared);
  };
  mode();
}
