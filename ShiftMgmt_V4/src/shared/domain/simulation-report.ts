import type { EmployeeRecord, MonthlyScheduleRecord, ShiftPatternRecord } from "./model";
import { isBpEmploymentType,isBpDisplayName } from "./employment-type";
import { getTeamWorkTypeFromPattern } from "./team-membership";
import { getDefaultTeamWorkType } from "./team-work-type";
import { buildScheduleRuleWarnings,type ScheduleRuleWarningSettings } from "./schedule-rule-warning";
import { resolveSubstituteAllowanceDecision } from "./substitute-allowance-policy";
import { calculateWorkBreakdown } from "./calculation";
import { calculateRoundedAllowanceLineAmounts as amount } from "./allowance-service";
import { work,pendingTime,duty,materialize,minutes,startMinute,endMinute,planFor,type SimData,type SimPlan,type Shift,type Slot } from "./schedule-simulation";

export interface SimulationContext {
  dates:string[]; baseline:SimPlan; holidays:Set<string>; people:Map<string,EmployeeRecord>;
  pattern:ShiftPatternRecord; settings:ScheduleRuleWarningSettings; data:SimData;
  others:Shift[]; missingMonths:string[];
}
export type Problem={pendingTime?:boolean;day:string;code:string;message:string;level:"block"|"risk"|"review"|"pay"|"staff"};
export const weekOf=(day:string)=>{
  const dt=new Date(day+"T00:00:00Z");
  dt.setUTCDate(dt.getUTCDate()-(dt.getUTCDay()+6)%7);
  return dt.toISOString().slice(0,10);
};
export const dateAfter=(day:string,n:number)=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
export function surrounding(schedules:MonthlyScheduleRecord[],site:string,dates:string[],codes:Set<string>){
  const first=weekOf(dates[0]),last=dateAfter(weekOf(dates[dates.length-1]),6),month=dates[0].slice(0,7);
  const latest=new Map<string,MonthlyScheduleRecord>();
  for(const s of schedules){
    if(s.scheduleMonth<dateAfter(first,-7).slice(0,7)||s.scheduleMonth>dateAfter(last,7).slice(0,7))continue;
    if(s.siteId===site&&s.scheduleMonth===month)continue;
    const k=s.siteId+"/"+s.scheduleMonth;
    if((latest.get(k)?.generatedAt??"")<s.generatedAt)latest.set(k,s);
  }
  const others:Shift[]=[];
  for(const s of latest.values()){
    if(!s.items.some(i=>codes.has(i.employeeCode??"")))continue;
    for(const row of materialize(planFor(s))){
      if(codes.has(row.employeeCode)&&work(row)&&row.workDate>=dateAfter(first,-7)&&row.workDate<=dateAfter(last,7))
        others.push({...row,outside:s.siteName||s.siteId});
    }
  }
  const missingMonths=Array.from(new Set([first.slice(0,7),last.slice(0,7)]))
    .filter(m=>m!==month&&!latest.has(site+"/"+m));
  return {others,missingMonths};
}
export const hh=(m:number)=>Math.floor(m/60)+"시간"+(m%60?" "+m%60+"분":"");
export const won=(n:number)=>n.toLocaleString("ko-KR")+"원";
const empty=()=>({time:0,night:0,over:0,holiday:0,extra:0,sub:0,legal:0,nightPay:0,overPay:0,holidayPay:0,
  siteTime:0,siteNight:0,siteHoliday:0,ordinary:0,unknown:false,timeUnknown:false});
export type Totals=ReturnType<typeof empty>;
export const payable=(t:Totals)=>t.extra+t.sub+t.holiday;
// Company allowances already include the base for these shifts. The reference premium is independent.
export const laborCost=(t:Totals)=>t.unknown?null:t.ordinary+payable(t);
export const sum=(all:Totals[])=>all.reduce((out,t)=>{
  for(const k of Object.keys(out) as (keyof Totals)[]){
    if(k==="unknown"||k==="timeUnknown")out[k] ||= t[k];
    else out[k]+=t[k];
  }
  return out;
},empty());
export interface Person {
  code:string; name:string; days:Map<string,Totals>; weeks:Map<string,number>; total:Totals;
  wages:Record<string,number>; lines:Map<string,string[]>; outside:number
}
export interface Report { people:Person[]; total:Totals; problems:Problem[]; shifts:Shift[]; shortage:Map<string,string[]> }
function estimate(ctx:SimulationContext,plan:SimPlan,row:Shift,person:Person,t:Totals,ot:number,night:number,issues:Problem[]){
  const code=row.employeeCode,day=row.workDate;
  const holiday=ctx.holidays.has(day);
  const worker=ctx.people.get(code);
  const note=(text:string)=>person.lines.set(day,[...person.lines.get(day)??[],text]);
  const fail=(message:string)=>{
    t.unknown=true;
    note(message);issues.push({day,code,level:"pay",message:person.name+" · "+message});
  };
  const type=(label?:string)=>getTeamWorkTypeFromPattern(ctx.pattern,label)??getDefaultTeamWorkType(label);
  const own=plan.items.find(i=>i.employeeCode===code&&i.workDate===day);
  if(!worker||!code||code.startsWith("LEGACY-UNKNOWN"))return fail("인력 관리에서 사번을 확인하세요.");
  if(isBpEmploymentType(worker.employmentType)||isBpDisplayName(row.employeeName)||type(own?.teamLabel)==="POOL"){
    note("BP·Pool은 수당 산정에서 제외합니다.");return;
  }
  const wage=person.wages[day];
  if(!wage)return fail("인력 관리에서 근무일의 시급을 등록하세요.");
  const timeRange={startTime:row.startTime!,endTime:row.endTime!,breakMinutes:row.breakMinutes};
  const time=minutes(row);
  // General-law premium estimate only. It overlaps the company's rates and is never added to payroll.
  const prior=t.time-time;
  const overPay=holiday?0:ot,holidayExtra=holiday?Math.min(time,Math.max(0,prior+time-480)):0;
  const law=amount(wage,[{workMinutes:overPay,multiplier:0.5},{workMinutes:night,multiplier:0.5},
    {workMinutes:holiday?time+holidayExtra:0,multiplier:0.5}]);
  t.legal+=law.totalAmount;t.overPay+=law.lineAmounts[0];t.nightPay+=law.lineAmounts[1];t.holidayPay+=law.lineAmounts[2];
  const ordinary=()=>{t.ordinary+=amount(wage,[{workMinutes:time,multiplier:1}]).totalAmount;};
  if(!row.original&&row.extra===undefined&&!holiday)return ordinary();
  if(row.original){
    const ruleKey=ctx.data.policies[day];
    if(!ruleKey)return fail("대체근무 지급 정책의 적용일을 확인하세요.");
    const policy=resolveSubstituteAllowanceDecision({ruleKey,workDate:day,targetWorkType:type(row.teamLabel),
      substituteWorkType:type(own?.teamLabel),isAdditionalWork:own?.dutyCode!==row.dutyCode});
    if(!policy.eligible){note("대체수당 제외 · "+policy.reasonLabel);return ordinary();}
  }
  const category=row.original?(holiday?"holiday-substitute":"weekday-substitute"):
    row.extra!==undefined?(holiday?"holiday-overtime":"weekday-overtime"):"legal-holiday";
  const rates=ctx.data.rates[day]?.[category];
  const b=calculateWorkBreakdown({timeRange,isHoliday:holiday,workType:row.original?"substitute":row.extra!==undefined?"overtime":"holiday"});
  const axes={base:b.baseWorkMinutes,overtime:b.overtimeMinutes,night:b.nightMinutes};
  const parts=(Object.keys(axes) as (keyof typeof axes)[]).filter(k=>axes[k]>0).map(k=>({workMinutes:axes[k],multiplier:rates?.[k]}));
  if(!rates||parts.some(l=>!(l.multiplier>0)))return fail("운영 관리 → 요율에서 근무일의 배율을 확인하세요.");
  const cost=amount(wage,parts).totalAmount;
  t[row.original?"sub":row.extra!==undefined?"extra":"holiday"]+=cost;
  note((row.original?"대체":row.extra!==undefined?"추가":"법정휴일")+" · "+parts.map(l=>hh(l.workMinutes)+" × "+l.multiplier+"배").join(" + ")+" = "+won(cost));
}
function countSlots(rows:Slot[]){
  const map=new Map<string,number>();
  for(const s of rows.filter(work)){
    const key=s.workDate+s.dutyCode;map.set(key,(map.get(key)??0)+1);
  }
  return map;
}
export function analyze(ctx:SimulationContext,plan:SimPlan,minimum:Record<string,number>={}):Report{
  const {dates,settings}=ctx,first=dates[0],last=dates[dates.length-1];
  const shifts=materialize(plan).filter(work);
  const all=[...shifts,...ctx.others].sort((a,b)=>startMinute(a)-startMinute(b));
  const wageMap=new Map(ctx.data.wages);
  const people=new Map<string,Person>();
  for(const i of plan.items)if(!people.has(i.employeeCode))people.set(i.employeeCode,{
    code:i.employeeCode,name:i.employeeName||i.employeeCode,days:new Map(),weeks:new Map(),wages:wageMap.get(i.employeeCode)??{},
    total:empty(),lines:new Map(),outside:0
  });
  const problems:Problem[]=[];
  for(const row of plan.items.filter(pendingTime)){
    const day=row.workDate,code=row.employeeCode,p=people.get(code)!;
    const message=p.name+" · "+duty(row)+" 시작과 종료가 모두 00:00입니다. 배정은 유지하고 시간·수당 계산에서 제외했습니다. 근무지 관리에서 휴일 근무 시간을 확인하세요.";
    p.days.set(day,{...empty(),unknown:true,timeUnknown:true});
    p.lines.set(day,[message]);
    problems.push({day,code,level:"review",pendingTime:true,message});
  }
  const previous=new Map<string,Shift>();
  const weeks=new Map<string,number>(),daily=new Map<string,number>();
  for(const row of all){
    const code=row.employeeCode,p=people.get(code);
    if(!p)continue;
    const day=row.workDate,week=weekOf(day),time=minutes(row);
    const prior=previous.get(code);
    if(prior&&startMinute(row)<endMinute(prior)&&(!row.outside||!prior.outside))
      problems.push({day:row.outside?prior.workDate:day,code,level:"block",message:p.name+" · "+(row.outside||prior.outside||"같은 날")+" 근무와 시간이 겹칩니다."});
    if(!prior||endMinute(row)>endMinute(prior))previous.set(code,row);
    const key=code+"/"+day,wk=code+"/"+week;
    const normal=Math.max(0,Math.min(time,480-(daily.get(key)??0),2400-(weeks.get(wk)??0)));
    daily.set(key,(daily.get(key)??0)+time);weeks.set(wk,(weeks.get(wk)??0)+normal);
    p.weeks.set(week,(p.weeks.get(week)??0)+time);
    if(day<first||day>last)continue;
    const t=p.days.get(day)??empty();p.days.set(day,t);
    const night=calculateWorkBreakdown({timeRange:{startTime:row.startTime!,endTime:row.endTime!,breakMinutes:row.breakMinutes}}).nightMinutes;
    t.time+=time;t.night+=night;t.over+=time-normal;
    if(row.outside){p.outside+=time;continue;}
    t.siteTime+=time;
    t.siteNight+=night;
    if(ctx.holidays.has(day))t.siteHoliday+=time;
    estimate(ctx,plan,row,p,t,time-normal,night,problems);
    if(row.breakMinutes<Math.floor(time/240)*30)problems.push({day,code,level:"review",message:p.name+" · 근무 중 휴게시간을 확인하세요."});
  }
  for(const w of buildScheduleRuleWarnings(all,settings).warnings){
    // Extra time continuing a shift is not a new workday.
    if(w.rule==="minimum-rest"&&w.dates[0]===w.dates[1])continue;
    const day=w.dates.find(d=>d>=first&&d<=last)??(w.dates[0]===weekOf(first)?first:"");
    if(!day)continue;
    problems.push({day,code:w.employeeCode,level:w.severity==="danger"?"risk":"review",message:w.message});
  }
  for(const p of people.values()){
    p.total=sum([...p.days.values()]);
    for(const [week,m] of p.weeks){
      if(week<weekOf(first)||week>weekOf(last))continue;
      const day=week<first?first:week;
      if(m>3120&&settings.weeklyMaxMinutes!==3120)
        problems.push({day,code:p.code,level:"risk",message:p.name+" · "+week+" 주 "+hh(m)+"로 일반 주 52시간 기준을 초과합니다."});
      if(m<=Math.min(3120,settings.weeklyMaxMinutes)&&m>=Math.min(3120,settings.weeklyMaxMinutes)-240)
        problems.push({day,code:p.code,level:"review",message:p.name+" · 주간 기준까지 "+hh(Math.min(3120,settings.weeklyMaxMinutes)-m)+" 남았습니다."});
    }
  }
  const baseline=countSlots(ctx.baseline.items),actual=countSlots(shifts);
  const shortage=new Map<string,string[]>();
  for(const day of dates)for(const [k,label] of [["D","주간"],["E","석간"],["N","야간"]]){
    const need=minimum[k]??baseline.get(day+k)??0,have=actual.get(day+k)??0;
    if(have<need){
      const message=label+" "+(need-have)+"명 부족";
      shortage.set(day,[...shortage.get(day)??[],message]);
      problems.push({day,code:"",level:"staff",message:message+" (필요 "+need+"명 · 배치 "+have+"명)"});
    }
  }
  const list=Array.from(people.values());
  return {people:list,total:sum(list.map(p=>p.total)),shifts,shortage,problems};
}
