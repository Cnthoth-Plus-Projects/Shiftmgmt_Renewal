import { legacyEveningTeams, type MonthlyScheduleDraftItem } from "./monthly-schedule-draft";
import { holidayCategory, holidayDutyEnabled } from "./holiday-pattern";
import type { ShiftPatternRecord } from "./model";
import type { MonthlyScheduleRecord } from "./model";
import type { AllowanceRateMatrix } from "./allowance-rate-matrix";
import type { SubstituteEligibilityRuleKey } from "./policy-history";
import { calculateAutomaticBreakMinutes, calculateDurationMinutes, parseTimeToMinutes } from "./calculation";

export type Slot=MonthlyScheduleDraftItem;
export interface Cover { date:string; original:string; worker:string }
export interface Extra { date:string; worker:string; start:string; end:string }
export interface SimChanges { covers:Cover[]; extras:Extra[]; history:string[] }
export interface SimPlan { items:Slot[]; changes:SimChanges; exclusions?:ReadonlyMap<string,ReadonlySet<string>>; holidayCorrections?:number }
export interface Shift extends Slot { original?:string; extra?:number; outside?:string }
export interface SimInput {
  kind:"swap"|"move"|"cover"|"extra"|"undo-cover"|"undo-extra";
  date:string; from:string; target:string; to:string; start:string; end:string;
}
export interface Scenario { name:string; steps:SimInput[]; minimum:Record<string,number>; savedAt:string }
export interface ScenarioSet { revision:number; entries:Scenario[] }
export interface SimRequest { site:string; month:string; source:string; workers:string[] }
export interface ScenarioWrite extends SimRequest { revision:number; slot:number; entry:Scenario }
export interface SimData {
  wages:[string,Record<string,number>][];
  rates:Record<string,AllowanceRateMatrix>;
  policies:Record<string,SubstituteEligibilityRuleKey>;
  scenarios:ScenarioSet;
}
export type SimulationSnapshot = SimData & { others:Shift[]; missingMonths:string[] };
export const noChanges=():SimChanges=>({covers:[],extras:[],history:[]});
const assigned=(item:Slot)=>!["","O","X","OFF","휴","휴무"].includes(item.dutyCode.toUpperCase());
// Some older holiday patterns specify midnight twice. Keep the original slot
// intact without feeding it to the duration calculator as a full overnight shift.
export const pendingTime=(item:Slot)=>assigned(item)&&item.startTime==="00:00"&&item.endTime==="00:00";
export const work=(item:Slot)=>!!item.startTime&&!!item.endTime&&assigned(item)&&!pendingTime(item);
export function minutes(item:Slot){
  if(!work(item))return 0;
  return calculateDurationMinutes({startTime:item.startTime!,endTime:item.endTime!,breakMinutes:item.breakMinutes});
}
export const startMinute=(s:Slot)=>Date.parse(s.workDate+"T00:00:00Z")/60000+parseTimeToMinutes(s.startTime!);
export const endMinute=(s:Slot)=>startMinute(s)+minutes(s)+s.breakMinutes;
export const blankStep=(date:string,code:string):SimInput=>({
  kind:"extra",date,from:code,target:date,to:code,start:"18:00",end:"20:00"
});
export const duty=(s:Slot)=>({D:"주간",E:"석간",N:"야간",O:"비번",OFF:"휴무",X:"휴무",OT:"추가"} as Record<string,string>)[s.dutyCode]??s.dutyCode;
const clock=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
function validDate(day:string,month:string) {
  return typeof day==="string" && day.startsWith(month+"-") && /^\d{4}-\d\d-\d\d$/.test(day)
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10)===day;
}
export function checkChanges(input:SimChanges,month:string) {
  if(!input||!Array.isArray(input.covers)||!Array.isArray(input.extras)||!Array.isArray(input.history)||
    input.history.some(s=>typeof s!=="string"||s.length>700))throw new Error("근무 변경 이력을 확인하세요.");
  if(input.covers.length>16)throw new Error("대체근무는 양식당 16건까지 넣을 수 있습니다.");
  const check=(s:string)=>typeof s==="string"&&s.length>0&&s.length<=200;
  for(const c of input.covers){
    if(!validDate(c.date,month)||!check(c.worker)||!check(c.original)||c.original===c.worker)throw new Error("대체근무 날짜와 근무자를 확인하세요.");
  }
  for(const e of input.extras){
    if(!validDate(e.date,month)||!check(e.worker)||typeof e.start!=="string"||typeof e.end!=="string"||
      !clock.test(e.start)||!clock.test(e.end)||e.start===e.end)throw new Error("추가근무 날짜와 시작·종료 시각을 확인하세요. 두 시각은 달라야 합니다.");
  }
  return input;
}
// Compile once when the editor opens. A saved roster and the source pattern stay unchanged.
export function prepareSimulation(plan:SimPlan,pattern:ShiftPatternRecord,holidays:ReadonlySet<string>):SimPlan {
  const legacy=legacyEveningTeams(pattern);
  const policy=pattern.holidayPolicy;
  const exclusions=new Map<string,Set<string>>();
  const adjustments:string[]=[];
  const items=plan.items.map(row=>{
    const day=row.workDate,team=row.teamLabel??"";
    const category=policy&&holidayCategory(policy,day,holidays);
    const rule=category&&policy!.rules[category];
    const old=!rule&&holidays.has(day)&&legacy.has(team);
    if(!old&&!rule)return row;
    const id=day+"/"+team;
    if(!exclusions.has(id)){
      const denied=rule?["D","E","N"].filter(code=>!holidayDutyEnabled(rule,team,code)):["E"];
      exclusions.set(id,new Set(denied));
    }
    if (row.dutyCode==="E" && pendingTime(row) && exclusions.get(id)?.has("E") && holidays.has(day)) {
      adjustments.push(day+" "+team+" · 공휴일 규칙 적용 · 석간 → 비번");
      return {...row,dutyCode:"O",startTime:undefined,endTime:undefined,breakMinutes:0};
    }
    return row;
  });
  const changes=adjustments.length?{...plan.changes,history:[...plan.changes.history,...adjustments]}:plan.changes;
  return {...plan,items,changes,exclusions,holidayCorrections:adjustments.length};
}
export function forbiddenAssignment(plan:SimPlan,worker:Slot|undefined,shift:Slot) {
  return worker && plan.exclusions?.get(worker.workDate+"/"+(worker.teamLabel??""))?.has(shift.dutyCode)
    ?worker.workDate+" "+worker.teamLabel+"는 휴일 설정에서 "+duty(shift)+" 근무를 제외했습니다.":"";
}
export function planFor(record:MonthlyScheduleRecord):SimPlan {
  return {changes:record.simulation??noChanges(),items:record.items.map(s=>({...s,employeeCode:s.employeeCode||s.employeeId}))};
}
export function materialize(plan:SimPlan):Shift[] {
  const rows:Shift[]=plan.items.map(s=>({...s}));
  const row=(day:string,code:string)=>plan.items.find(s=>s.workDate===day&&s.employeeCode===code);
  for(const c of plan.changes.covers){
    const worker=row(c.date,c.worker);
    const shift=rows.find(s=>s.workDate===c.date&&s.employeeCode===c.original&&!s.original&&work(s));
    if(!worker||!shift)throw new Error("대체근무자의 배정과 원래 근무를 다시 확인하세요.");
    Object.assign(shift,{original:c.original,employeeCode:c.worker,employeeName:worker.employeeName});
  }
  plan.changes.extras.forEach(({date,worker,start:startTime,end:endTime},extra)=>{
    const who=row(date,worker);
    if(!who)throw new Error("추가근무 날짜에 배정된 직원을 선택하세요.");
    rows.push({...who,dutyCode:"OT",startTime,endTime,extra,breakMinutes:calculateAutomaticBreakMinutes({startTime,endTime})});
  });
  return rows;
}
export function checkAssignments(plan:SimPlan,month:string){
  checkChanges(plan.changes,month);
  for(const row of plan.items)if(pendingTime(row)){
    if(!validDate(row.workDate,month)||!Number.isInteger(row.breakMinutes)||row.breakMinutes<0||
       plan.changes.extras.some(e=>e.date===row.workDate&&e.worker===row.employeeCode)||
       plan.changes.covers.some(c=>c.date===row.workDate&&(c.worker===row.employeeCode||c.original===row.employeeCode)))
      throw new Error(row.workDate+" 근무 시각이 미확정입니다. 근무지의 휴일 시간을 먼저 확인하세요.");
  }
  const working=materialize(plan).filter(work);
  const ends=new Map<string,number>();
  for(const s of working.sort((a,b)=>startMinute(a)-startMinute(b))){
    if(!validDate(s.workDate,month)||!minutes(s)||!clock.test(s.startTime!)||!clock.test(s.endTime!)||s.startTime===s.endTime||
       !Number.isInteger(s.breakMinutes)||s.breakMinutes<0)throw new Error(s.workDate+" 근무 시각과 휴게시간을 확인하세요.");
    if((ends.get(s.employeeCode)??-Infinity)>startMinute(s))throw new Error(s.workDate+" "+(s.employeeName??s.employeeCode)+"님의 근무시간이 겹칩니다. 다른 인원이나 시간을 선택하세요.");
    ends.set(s.employeeCode,endMinute(s));
  }
}
export const actionNames={swap:"맞교환",move:"일반 재배치",cover:"대체근무",extra:"추가근무","undo-cover":"대체 취소","undo-extra":"추가 취소"};
export function changePlan(plan:SimPlan,step:SimInput):SimPlan {
  const {date,from,to,kind,start,end}=step;
  const target=kind==="cover"?date:step.target;
  const month=plan.items[0].workDate.slice(0,7);
  if(!Object.hasOwn(actionNames,kind)||!validDate(target,month)||!validDate(date,month))throw new Error("이 달의 날짜를 선택하세요.");
  const items=plan.items.slice();
  const changes={covers:plan.changes.covers.slice(),extras:plan.changes.extras.slice(),history:plan.changes.history.slice()};
  const slot=(day:string,code:string)=>{
    const list=items.filter(i=>i.employeeCode===code&&i.workDate===day);
    if(list.length!==1)throw new Error(day+"에 배정된 인원을 한 명 선택하세요.");
    if(pendingTime(list[0]))throw new Error(day+" 근무 시각이 미확정입니다. 근무지의 휴일 시간을 먼저 확인하세요.");
    return list[0];
  };
  const dest=slot(target,to);
  const label=(s:Slot)=>s.workDate.slice(5)+" "+(s.employeeName||s.employeeCode)+" "+duty(s);
  let detail="";
  if(kind==="extra"||kind==="undo-extra"){
    const index=changes.extras.findIndex(e=>e.date===target&&e.worker===to&&e.start===start&&e.end===end);
    if(kind==="extra")changes.extras.push({date:target,worker:to,start,end});
    else if(index>=0)changes.extras.splice(index,1);
    else throw new Error("취소할 추가근무가 없습니다.");
    detail=target.slice(5)+" "+(dest.employeeName||to)+" "+start+"~"+end;
  }else{
    const source=slot(date,from);
    if(!work(source))throw new Error("옮길 근무가 있는 블록을 먼저 선택하세요.");
    if(kind==="undo-cover"){
      const index=changes.covers.findIndex(c=>c.original===from&&c.date===date&&c.worker===to);
      if(index<0)throw new Error("취소할 대체근무가 없습니다.");
      changes.covers.splice(index,1);
      detail=label(source)+" ← "+(dest.employeeName||to);
    }else{
      if(changes.covers.some(c=>(c.date===date&&c.original===from)||(c.date===target&&c.original===to)))throw new Error("이미 대체한 근무입니다. 대체를 취소한 뒤 변경하세요.");
      if(from===to&&(date===target||kind!=="move"))throw new Error("다른 근무자를 선택하세요.");
      if(kind==="cover"){
        const reason=forbiddenAssignment(plan,dest,source);
        if(reason)throw new Error(reason);
        changes.covers.push({date,original:from,worker:to});
        detail=label(source)+" → "+(dest.employeeName||to);
      }else{
        // Workers keep their own team/order. Only the duty and its time move.
        const put=(worker:Slot,shift?:Slot)=>{
          const reason=shift&&forbiddenAssignment(plan,worker,shift);
          if(reason)throw new Error(reason);
          const i=items.indexOf(worker);
          if(i<0)throw new Error("같은 근무는 한 번만 바꿀 수 있습니다.");
          items[i]={...worker,dutyCode:shift?.dutyCode??"O",startTime:shift?.startTime,endTime:shift?.endTime,breakMinutes:shift?.breakMinutes??0};
        };
        if(kind==="move"){
          if(work(dest))throw new Error("이미 근무가 있습니다. 비번인 직원과 날짜를 선택하거나 맞교환하세요.");
          put(dest,source);put(source);
          detail=label(source)+" → "+target.slice(5)+" "+(dest.employeeName||to);
        }else{
          if(!work(dest))throw new Error("맞교환할 근무를 선택하세요. 한쪽만 출근하면 일반 재배치를 이용하세요.");
          if(date===target){
            if(source.dutyCode===dest.dutyCode&&source.startTime===dest.startTime&&source.endTime===dest.endTime&&source.breakMinutes===dest.breakMinutes)
              throw new Error("두 근무가 같습니다. 다른 시간대나 날짜의 근무를 선택하세요.");
            put(source,dest);put(dest,source);
          }else{
            const a=slot(date,to),b=slot(target,from);
            if(work(a)||work(b))throw new Error("교환할 날짜에 다른 근무가 있습니다. 서로 비번인 날짜를 선택하세요.");
            put(a,source);put(b,dest);put(source);put(dest);
          }
          detail=label(source)+" ↔ "+label(dest);
        }
      }
    }
  }
  changes.history.push(actionNames[kind]+" · "+detail);
  const result={...plan,items,changes};
  checkAssignments(result,month);
  return result;
}
