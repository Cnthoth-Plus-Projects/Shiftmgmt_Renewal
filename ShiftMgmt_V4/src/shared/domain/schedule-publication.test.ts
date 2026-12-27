import { it, expect } from "vitest";
import { checkRoster } from "./schedule-publication";
import type { MonthlyScheduleRecord, EmployeeRecord, EmployeeSiteAssignment, ShiftPatternRecord, MonthlyScheduleItem } from "./model";

const a = {employeeId:"a",employeeCode:"A",employeeName:"가",workDate:"2026-12-04",dutyCode:"N",startTime:"20:00",endTime:"08:00",breakMinutes:60} as MonthlyScheduleItem;
const b = {...a,employeeId:"b",employeeCode:"B",employeeName:"나",dutyCode:"O",startTime:undefined,endTime:undefined,breakMinutes:0};
const people = [a,b].map(s=>({id:s.employeeId,name:s.employeeName,hireDate:"2026-01-01",status:"active"} as EmployeeRecord));
const history = [a,b].map(s=>({employeeId:s.employeeId,siteId:"s",startDate:"2026-12-01",shiftGroup:s.employeeCode+"조",status:"active"} as EmployeeSiteAssignment));
const pattern = {teamIndexes:[{teamLabel:"A조"},{teamLabel:"B조"}],teamCapacities:[{teamLabel:"A조",maxHeadcount:5}]} as ShiftPatternRecord;
it("근무지를 옮긴 달 중간의 겹침과 휴식을 양방향으로 확인하고 같은 현장의 다른 버전은 제외한다",()=>{
  const roster=(siteId:string,items:MonthlyScheduleItem[])=>({siteId,siteName:siteId,scheduleMonth:"2026-12",items} as MonthlyScheduleRecord);
  const night={...a,workDate:"2026-12-15",endTime:"09:00"};
  const day={...a,dutyCode:"D",workDate:"2026-12-16",startTime:"08:00",endTime:"17:00"};
  const incoming=roster("s",[{...a,workDate:"2026-12-02"},day,{...a,workDate:"2026-12-29"}]);
  const outgoing=roster("현장A",[night]);
  const check=(left:MonthlyScheduleRecord,right:MonthlyScheduleRecord,minimumRestMinutes=60)=>
    Object.fromEntries(checkRoster(left,pattern,people,history,[],{minimumRestMinutes},[right]).map(c=>[c.key,c]));
  for(const [left,right] of [[incoming,outgoing],[outgoing,incoming]]) {
    const result=check(left,right).overlap;
    expect(result.blocked).toBe(true);
    expect(result.details.join(" ")).toContain("현장A");
    expect(result.details.join(" ")).toContain("60분");
  }
  expect(check(incoming,roster("s",[night])).overlap.blocked).toBe(false);
  expect(check(incoming,roster("다른 현장",[{...night,endTime:"08:00"}]),0).overlap.blocked).toBe(false);
  const prior=roster("다른 현장",[{...night,endTime:"07:00"}]);
  expect(check(incoming,prior,61).hours.details.some(s=>s.includes("휴식 60분"))).toBe(true);
  expect(check(incoming,prior,60).hours.details.some(s=>s.includes("휴식 60분"))).toBe(false);
  expect(check(incoming,roster("다른 현장",[{...day,startTime:"11:00",endTime:"13:00"}])).overlap.details.join(" ")).toContain("120분");
  expect(check(incoming,roster("다른 현장",[{...day,employeeId:"b",employeeCode:"B"}])).overlap.blocked).toBe(false);
});
function run(items:MonthlyScheduleItem[], employees=people, assignments=history, p=pattern, simulation?:MonthlyScheduleRecord["simulation"]) {
  const result=checkRoster({items,scheduleMonth:"2026-12",siteId:"s",simulation} as MonthlyScheduleRecord,p,employees,assignments,[],{});
  return Object.fromEntries(result.map(r=>[r.key,r]));
}
it("shows dated gaps, missing holidays and absent teams, never deriving the minimum staffing from a capacity ceiling",()=>{
  const report=run([a]);
  expect(report.assignment.details.some(s=>s.includes("2026-12-25"))).toBe(true);
  expect(report.team.details.join(" ")).toContain("B조");
  expect(report.team.details.join(" ")).not.toContain("A조");
  expect(report.holiday.details.length).toBe(1);
  expect(report.holiday.blocked).toBe(false);
});
it("catches extra work across midnight, but accepts a shift meeting the prior end exactly",()=>{
  const next={...a,workDate:"2026-12-05",startTime:"07:59",endTime:"17:00"};
  expect(run([a,next]).overlap.blocked).toBe(true);
  expect(run([a,{...next,startTime:"08:00"}]).overlap.blocked).toBe(false);
  expect(run([a,a]).overlap.blocked).toBe(true);
});
it("uses exclusive assignment and employment ends, ignoring a later rehire",()=>{
  const report=run([a], [{...people[0],employmentPeriods:[{startDate:"2026-01-01",endDate:a.workDate},{startDate:"2026-12-12"}]} as EmployeeRecord],
    [{...history[0],endDate:a.workDate}]);
  expect(report.employment.blocked).toBe(true);
  expect(report.assignment.details.join(" ")).toContain("배정 기록");
  expect(run([a],[{...people[0],retireDate:"2026-12-05",status:"retired"}]).employment.blocked).toBe(false);
});
it("keeps off shifts and legitimate covers and applies actual additional hours",()=>{
  const simulation={covers:[{date:a.workDate,original:"A",worker:"B"}],extras:[],history:[]};
  expect(run([a,b],people,history,pattern,simulation).overlap.blocked).toBe(false);
  expect(run([a,b],people,history,pattern,{...simulation,extras:[{date:a.workDate,worker:"B",start:"19:00",end:"21:00"}]}).overlap.blocked).toBe(true);
  expect(run([b]).hours.blocked).toBe(false);
  expect(run([{...a,breakMinutes:900}]).hours.blocked).toBe(true);
});
it("checks NOC weekend day groups independently from the everyday night group",()=>{
  const day="2026-12-05";
  const cycle={order:["C"],startDate:day};
  const noc={members:[{employeeId:"a",base:"A",weekend:"C"},{employeeId:"b",base:"B",weekend:"D"}],
    weekday:{...cycle,order:["A"]},weekend:cycle,night:{...cycle,order:["B"]}};
  const p={...pattern,holidayPolicy:{nocRoster:noc}} as unknown as ShiftPatternRecord;
  expect(run([{...a,workDate:day},{...b,workDate:day}],people,history,p).team.details).toEqual([]);
  expect(run([{...a,workDate:day}],people,history,p).team.details.join(" ")).toContain("야간 B조");
  const weekend=[{...a,workDate:day,dutyCode:"D",teamLabel:"C조(주말)"},{...b,workDate:day,dutyCode:"N",teamLabel:"B조"}];
  expect(run(weekend,people,history,p).team.details).toEqual([]);
  expect(run([{...weekend[0],teamLabel:"D조(주말)"},weekend[1]],people,history,p).team.details[0]).toContain("현재 C조(주말)");
});

it("compares dated saved groups even when a swap leaves the same headcounts",()=>{
  const items=[{...a,teamLabel:"B조"},{...b,teamLabel:"A조"}];
  const {team}=run(items);
  expect(team.blocked).toBe(false);
  expect(team.details.join(" ")).toContain("근무표 A조 → 현재 B조");
  expect(team.details.join(" ")).toContain("근무표 B조 → 현재 A조");
  expect(run([{...a,teamLabel:"A조"},{...b,teamLabel:"B조"}]).team.details).toEqual([]);
});
it("checks previous and next months including year changes, short rest and exact boundaries",()=>{
  const first={...a,workDate:"2026-12-01",dutyCode:"D",startTime:"08:00",endTime:"17:00"};
  const last={...a,workDate:"2026-12-31"};
  const roster=(month:string,items:MonthlyScheduleItem[])=>({siteId:"s",scheduleMonth:month,items} as MonthlyScheduleRecord);
  const current=roster("2026-12",[first,last]);
  const prev=roster("2026-11",[{...a,workDate:"2026-11-30",endTime:"09:00"}]);
  const next=roster("2027-01",[{...first,workDate:"2027-01-01",startTime:"07:00"}]);
  const check=(min:number)=>checkRoster(current,pattern,people,history,[],{minimumRestMinutes:min},[prev,next]);
  expect(check(660).find(r=>r.key==="overlap")).toMatchObject({blocked:true,details:[expect.stringContaining("60분"),expect.stringContaining("60분")]});
  prev.items[0].endTime="07:00";next.items[0].startTime="09:00";
  expect(check(61).find(r=>r.key==="overlap")?.blocked).toBe(false);
  expect(check(61).find(r=>r.key==="hours")?.details.filter(d=>d.includes("휴식 60분"))).toHaveLength(2);
  expect(check(60).find(r=>r.key==="hours")?.details.filter(d=>d.includes("휴식 60분"))).toHaveLength(0);
  next.items[0].startTime="08:00";
  expect(check(0).find(r=>r.key==="overlap")?.blocked).toBe(false);
});
