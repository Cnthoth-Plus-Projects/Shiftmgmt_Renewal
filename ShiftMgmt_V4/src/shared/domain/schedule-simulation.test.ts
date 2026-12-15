import {describe,it,expect} from "vitest";
import {placementOptions,transfer} from "./simulation-placement";
import {prepareSimulation,changePlan,checkAssignments,blankStep,checkChanges,materialize,noChanges,work,type SimPlan,type Slot} from "./schedule-simulation";
import {analyze,weekOf,payable,surrounding,laborCost,type SimulationContext} from "./simulation-report";
import {comparePlans,distribution,changeHistory,filterChanges} from "./simulation-comparison";
import {defaultScheduleRuleWarningSettings} from "./schedule-rule-warning";
import {allowanceRateDefaultMatrix} from "./allowance-rate-matrix";
import type {EmployeeRecord,MonthlyScheduleRecord,ShiftPatternRecord} from "./model";

const day="2026-03-02",next="2026-03-03";
const item=(employeeCode:string,workDate:string,dutyCode="D"):Slot=>({
  employeeCode,employeeName:"직원"+employeeCode,workDate,dutyCode,teamLabel:employeeCode+"조",sortOrder:employeeCode==="A"?1:2,
  startTime:dutyCode==="O"?undefined:dutyCode==="N"?"22:00":"09:00",
  endTime:dutyCode==="O"?undefined:dutyCode==="N"?"06:00":"18:00",breakMinutes:dutyCode==="O"?0:60
});
const plan=():SimPlan=>({items:[item("A",day),item("B",day,"O"),item("A",next,"O"),item("B",next,"N")],changes:noChanges()});
const env=(baseline=plan()):SimulationContext=>({
  baseline,dates:[day,next],settings:defaultScheduleRuleWarningSettings,pattern:{teamSettings:[]} as unknown as ShiftPatternRecord,
  people:new Map(["A","B"].map(employeeCode=>[employeeCode,{employeeCode,employmentType:"정규"} as EmployeeRecord])),
  holidays:new Set(),others:[],missingMonths:[],data:{
    wages:[["A",{[day]:10000,[next]:12000}],["B",{[day]:20000,[next]:18000}]],
    rates:{[day]:allowanceRateDefaultMatrix,[next]:allowanceRateDefaultMatrix},
    policies:{[day]:"substitute-team-type-v1"},scenarios:{revision:0,entries:[]}
  }
});
const step={...blankStep(day,"A"),kind:"swap" as const,to:"B",target:next};
describe("시뮬레이션의 이동 대상과 방식",()=>{
  it("동작국사의 공휴일 석간은 비번으로 열고 저장본을 보존한다. 이동 안내와 적용도 같은 조별 설정을 따른다",()=>{
    const third="2026-12-03",fifth="2026-12-05",holiday="2026-12-25";
    const shift={...item("A",third,"E"),startTime:"08:00",endTime:"17:00"};
    const data={items:[shift,item("B",third,"O"),item("A",fifth,"O"),item("B",fifth),
      {...item("B",holiday,"E"),startTime:"00:00",endTime:"00:00"},item("A",holiday,"O")],changes:noChanges()};
    const pattern={teamCycleAssignments:[],teamSettings:[],cycles:[{
      cycleKey:"1",holidayTimeMode:"split",weekdayPublicHolidayAsHoliday:true,teamIndexes:[{teamLabel:"A조"},{teamLabel:"B조"}],
      steps:["B","A","C"].map((dutyCode,stepIndex)=>({dutyCode,stepIndex,startTime:"08:00",endTime:"17:00",holidayStartTime:"00:00",holidayEndTime:"00:00"}))
    }]} as unknown as ShiftPatternRecord;
    const before=prepareSimulation(data,pattern,new Set([holiday]));
    const after=changePlan(before,{...step,date:third,target:fifth});
    expect(data.items[4].dutyCode).toBe("E");
    expect(after.items.map(r=>r.dutyCode)).toEqual(["O","E","D","O","O","O"]);
    expect(after.items[4]).toMatchObject({startTime:undefined,endTime:undefined,breakMinutes:0});
    expect(analyze({...env(before),dates:[third,fifth,holiday],pattern,holidays:new Set([holiday])},after).problems.some(p=>p.pendingTime)).toBe(false);
    expect(placementOptions(before)(shift,holiday,"B").move).toContain("석간");
    expect(()=>changePlan(before,{...step,kind:"move",date:third,target:holiday})).toThrow("석간");
    pattern.holidayPolicy={version:1,rules:{public:{mode:"normal",excludedDutyCodes:["E"],teamDutyEnabled:{"A조":{E:true}}}}};
    const explicit=prepareSimulation(before,pattern,new Set([holiday]));
    expect(placementOptions(explicit)(shift,holiday,"A").move).toBe("");
    expect(placementOptions(explicit)(shift,holiday,"B").move).toContain("석간");
    expect(changePlan(explicit,{...step,kind:"move",date:third,target:holiday,to:"A"}).items[5].dutyCode).toBe("E");
  });
  it("근무 규칙을 알 수 없는 자정 시각은 추정하지 않고 관련 없는 날의 교환은 허용한다",()=>{
    const third="2026-12-03",fifth="2026-12-05",holiday="2026-12-25";
    const shift={...item("A",third,"E"),startTime:"08:00",endTime:"17:00"};
    const unresolved={...item("B",holiday,"E"),startTime:"00:00",endTime:"00:00"};
    const before={items:[shift,item("B",third,"O"),item("A",fifth,"O"),item("B",fifth),unresolved],changes:noChanges()};
    const move={...step,date:third,target:fifth};
    expect(transfer(placementOptions(before)(shift,fifth,"B"))).toBe("swap");
    const after=changePlan(before,move);
    checkAssignments(after,"2026-12");
    expect(after.items.map(r=>r.dutyCode)).toEqual(["O","E","D","O","E"]);
    expect(after.items[4]).toEqual(unresolved);
    const r=analyze({...env(before),dates:[third,fifth,holiday],holidays:new Set([holiday])},after);
    expect(r.problems.some(p=>p.day===holiday&&p.pendingTime)).toBe(true);
    expect(r.total.time).toBe(960);
    expect(r.total.unknown).toBe(true);
    expect(r.shifts).toHaveLength(2);
    expect(transfer(placementOptions(before)(shift,holiday,"B"))).toBeUndefined();
    expect(()=>changePlan(before,{...move,kind:"move",target:holiday})).toThrow("미확정");
    expect(()=>changePlan(before,blankStep(holiday,"B"))).toThrow("미확정");
    expect(()=>changePlan(before,{...blankStep(third,"B"),start:"00:00",end:"00:00"})).toThrow("달라야");
  });
  it("이동 방식은 비번·동일 근무·날짜·교대 상대의 배치에 맞게 구분한다",()=>{
    const p=plan(),source=p.items[0];
    const check=placementOptions(p);
    expect(check(source,day,"B")).toMatchObject({move:"",cover:""});
    expect(check(source,day,"B").swap).toBeTruthy();
    expect(check(source,next,"A").move).toBe("");
    expect(check(source,next,"B").cover).toBeTruthy();
    expect(transfer(check(source,day,"A"))).toBeUndefined();
    p.items[1]=item("B",day);
    const busy=placementOptions(p);
    expect(transfer(busy(source,day,"B"))).toBeUndefined();
    expect(transfer(busy(source,next,"B"))).toBeUndefined();
    p.items[1]=item("B",day,"N");
    expect(transfer(placementOptions(p)(source,day,"B"))).toBe("swap");
  });
  it("타 근무지와 야간·추가근무가 겹치는 자리, 대체된 자리, 한도에 도달한 대체를 제외한다",()=>{
    const p=plan(),src=p.items[0];
    const other={...item("B","2026-03-01","N"),endTime:"10:00",outside:"타 근무지"};
    const blocked=placementOptions(p,[other]);
    expect(transfer(blocked(src,day,"B"))).toBeUndefined();
    expect(transfer(blocked(src,next,"B"))).toBeUndefined();
    const extra=changePlan(p,{...blankStep(day,"B"),start:"10:00",end:"12:00"});
    expect(transfer(placementOptions(extra)(src,day,"B"))).toBeUndefined();
    const covered=changePlan(p,{...step,target:day,kind:"cover"});
    expect(transfer(placementOptions(covered)(src,day,"B"))).toBeUndefined();
    for(let i=0;i<16;i++){
      const d="2026-03-"+String(10+i);
      p.items.push(item("A",d),item("B",d,"O"));
      p.changes.covers.push({original:"A",worker:"B",date:d});
    }
    expect(placementOptions(p)(src,day,"B").cover).toContain("16");
  });
  it("강조한 모든 배치 방법은 실제 변경 결과와 일치한다",()=>{
    const p=plan();
    for(let n=4;n<10;n++){
      const d="2026-03-0"+n;
      p.items.push(item("A",d,n%2?"O":"N"),item("B",d,n%2?"D":"O"));
    }
    const check=placementOptions(p);
    for(const src of p.items.filter(work))for(const target of p.items){
      const result=check(src,target.workDate,target.employeeCode);
      for(const kind of ["swap","move","cover"] as const){
        if(kind==="cover"&&target.workDate!==src.workDate)continue;
        const op={...blankStep(src.workDate,src.employeeCode),kind,target:target.workDate,to:target.employeeCode};
        let ok=true;
        try{changePlan(p,op);}catch{ok=false;}
        expect(!result[kind],JSON.stringify(op)).toBe(ok);
      }
    }
  });
});

describe("근무 변경과 비교",()=>{
  it("다른 날의 두 자리만 교환하고 원본·조·순서와 비번을 보존",()=>{
    const base=plan(),after=changePlan(base,step);
    expect(base).toEqual(plan());
    expect(after.items.map(i=>[i.employeeCode,i.dutyCode,i.teamLabel,i.sortOrder])).toEqual([
      ["A","O","A조",1],["B","D","B조",2],["A","N","A조",1],["B","O","B조",2]]);
    const r=analyze(env(),after);
    expect(payable(r.total)).toBe(0);
    expect(r.total.legal).toBe(42000);
    expect(r.total.night).toBe(420);
    expect(r.shortage.size).toBe(0);
  });
  it("시간과 구분이 같은 두 자리를 교환해도 기록을 만들지 않음",()=>{
    const base=plan();base.items[1]=item("B",day);
    expect(()=>changePlan(base,{...step,target:day})).toThrow("두 근무가 같습니다");
    expect(base.changes.history).toEqual([]);
  });
  it("재배치 후 원래 날짜의 부족과 필요 인원 표시",()=>{
    const moved=changePlan(plan(),{...step,kind:"move",to:"A"});
    expect(analyze(env(),moved).shortage.get(day)).toContain("주간 1명 부족");
    expect(analyze(env(),moved,{D:2}).shortage.get(day)).toContain("주간 2명 부족");
    expect(()=>changePlan(plan(),{...step,kind:"move"})).toThrow("이미 근무");
  });
  it("대체근무는 원근무자 시간 제거와 투입자 배율 적용 후 취소 가능",()=>{
    const cover={...step,target:day,kind:"cover" as const};
    const after=changePlan(plan(),cover);
    const r=analyze(env(),after);
    expect(r.people[0].total.time).toBe(0);
    expect(r.people[1].total.sub).toBe(240000);
    expect(changePlan(after,{...cover,kind:"undo-cover"}).changes.covers).toEqual([]);
    expect(()=>checkChanges({...noChanges(),covers:Array(17).fill(after.changes.covers[0])},"2026-03")).toThrow("16건");
  });
  it("같은 시각·자정 이후 중첩·다른 달 입력 차단",()=>{
    const extra=blankStep(day,"B");
    expect(()=>changePlan(plan(),{...extra,start:"18:00",end:"18:00"})).toThrow("달라야");
    const edited=changePlan(plan(),{...extra,start:"23:30",end:"06:30"});
    expect(()=>changePlan(edited,{...blankStep(next,"B"),start:"06:00",end:"08:00"})).toThrow("겹칩니다");
    expect(()=>changePlan(plan(),{...extra,target:"2026-04-01"})).toThrow("이 달");
    expect(materialize(edited).filter(work)).toHaveLength(3);
  });
  it("추가근무와 등록 공휴일의 업무 수당, 법정 가산 참고액을 구분",()=>{
    const p=changePlan(plan(),blankStep(day,"A"));
    const r=analyze(env(),p);
    expect(r.total.extra).toBe(30000);
    expect(r.problems.some(w=>w.message.includes("휴식"))).toBe(false);
    expect(r.total.overPay).toBe(10000);
    const ctx=env();ctx.holidays.add(day);
    expect(analyze(ctx,plan()).total.holiday).toBe(120000);
    expect(analyze(ctx,plan()).total.holidayPay).toBe(40000);
  });
  it("시급과 배율 누락은 미확인 처리하고 BP·Pool 시간은 유지",()=>{
    const ctx=env();ctx.holidays.add(day);delete ctx.data.rates[day];
    expect(analyze(ctx,plan()).total.unknown).toBe(true);
    ctx.people.get("A")!.employmentType="BP";
    const report=analyze(ctx,plan());
    expect(report.total.unknown).toBe(false);expect(report.people[0].total.time).toBe(480);
    ctx.data.wages=[];
    expect(analyze(ctx,plan()).problems.some(w=>w.message.includes("시급"))).toBe(true);
    ctx.baseline.items[3].teamLabel="Pool";
    expect(analyze(ctx,ctx.baseline).total.unknown).toBe(false);
  });
  it("근무지별 최신본 한 건과 월 경계 주차를 포함하고 다른 근무지 중복 차단",()=>{
    const record=(siteId:string,generatedAt:string,items:Slot[])=>({siteId,generatedAt,items,scheduleMonth:items[0].workDate.slice(0,7)}) as MonthlyScheduleRecord;
    const d="2026-03-01",feb="2026-02-28";
    const merged=surrounding([record("원본","1",[item("A",d)]),record("타지","1",[item("A",d,"O")]),record("타지","2",[item("A",d)]),record("원본","1",[item("A",feb)])],"원본",[d],new Set(["A"]));
    expect(merged.others).toHaveLength(2);expect(merged.missingMonths).toEqual([]);
    const base={items:[item("A",d)],changes:noChanges()};
    const r=analyze({...env(base),dates:[d],...merged},base);
    expect(r.people[0].weeks.get(weekOf(d))).toBe(1440);
    expect(r.problems.some(w=>w.level==="block")).toBe(true);
  });
  it("주간 한도, 연속 근로와 주간 휴무 위험 검출",()=>{
    const dates=Array.from({length:7},(_,i)=>"2026-03-0"+(i+2));
    const base={items:dates.map(d=>item("A",d)),changes:noChanges()};
    const r=analyze({...env(base),dates},base);
    expect(r.total.over).toBe(960);
    expect(r.problems.some(w=>w.message.includes("56시간"))).toBe(true);
    expect(r.problems.some(w=>w.message.includes("휴무일"))).toBe(true);
  });
});

describe("시뮬레이션 인건비와 근무 분포 비교",()=>{
  it("다른 날의 맞교환은 각 근무일 시급을 사용하고, 업무 수당과 가산액을 중복하지 않는다",()=>{
    const ctx=env();
    const cost=(p:SimPlan)=>laborCost(analyze(ctx,p).total);
    expect(cost(ctx.baseline)).toBe(206000);
    expect(cost(changePlan(ctx.baseline,step))).toBe(244000);
    expect(cost(changePlan(ctx.baseline,blankStep(day,"A")))).toBe(236000);
    expect(cost(changePlan(ctx.baseline,{...step,kind:"cover",target:day}))).toBe(366000);
    ctx.holidays.add(day);
    expect(cost(ctx.baseline)).toBe(246000);
    delete ctx.data.rates[day];
    expect(cost(ctx.baseline)).toBeNull();
    ctx.people.get("A")!.employmentType="BP";
    expect(cost(ctx.baseline)).toBe(126000);
    ctx.baseline.items[3].teamLabel="Pool";
    expect(cost(ctx.baseline)).toBe(0);
  });
  it("소수 시급은 근무별 원 단위 올림, 시급이나 시간이 없으면 미확정으로 구분한다",()=>{
    const ctx=env();
    ctx.data.wages[0][1][day]=10561.41;
    expect(laborCost(analyze(ctx,ctx.baseline).total)).toBe(210492);
    delete ctx.data.wages[0][1][day];
    const noWage=analyze(ctx,ctx.baseline);
    expect(laborCost(noWage.total)).toBeNull();
    expect(noWage.total.timeUnknown).toBe(false);
    ctx.baseline.items[0].startTime=ctx.baseline.items[0].endTime="00:00";
    const pending=analyze(ctx,ctx.baseline);
    expect(pending.total.timeUnknown).toBe(true);
    expect(distribution(pending).night).toBeNull();
    expect(laborCost(pending.total)).toBeNull();
  });
  it("야간과 공휴일은 실제 투입자별로 같은 시작일 한 번만 세며 다른 근무지는 제외한다",()=>{
    const ctx=env();ctx.holidays.add(day);
    ctx.others=[{...item("A",next,"N"),outside:"다른 근무지"}];
    const base=changePlan(ctx.baseline,{...step,kind:"cover",target:day});
    const result=analyze(ctx,changePlan(base,{...blankStep(day,"B"),start:"22:00",end:"23:00"}));
    const d=distribution(result);
    expect(d.rows[0].holiday).toEqual([]);
    expect(d.rows[0].night).toEqual([]);
    expect(d.rows[1].holiday).toEqual([day]);
    expect(d.rows[1].night).toEqual([day,next]);
    expect(d.holiday).toBe(0.5);
    expect(d.night).toBe(1);
    expect(result.total).toMatchObject({siteNight:480,siteHoliday:540,siteTime:960,time:1380});
  });
  it("A·B·C안을 원본에서 각각 계산하고 호환되지 않는 안은 분리한다",()=>{
    const ctx=env(), r=analyze(ctx,ctx.baseline);
    ctx.data.scenarios.entries=[[step],[blankStep(day,"A")],[{...step,to:"미배정"}]].map((steps,i)=>({
      name:"검토 "+i, steps,minimum:{}, savedAt:"2026-03-01T00:00:00Z"
    }));
    const before=JSON.stringify([ctx.baseline,ctx.data.scenarios]);
    const result=comparePlans(ctx,r,r,{});
    expect(result.plans.map(p=>[p.key,laborCost(p.report.total)])).toEqual([
      ["base",206000],["current",206000],["A",244000],["B",236000]
    ]);
    expect(result.unavailable).toEqual([2]);
    expect(JSON.stringify([ctx.baseline,ctx.data.scenarios])).toBe(before);
  });
  it("저장본과 자동 조정, 이번 편집을 구분하고 맞교환 양쪽 날짜와 사번으로 찾는다",()=>{
    const ctx=env();
    ctx.baseline.changes.history=["추가근무 · 03-02 기존 직원 19:00~21:00",day+" A조 · 공휴일 규칙 적용 · 석간 → 비번"];
    ctx.baseline.holidayCorrections=1;
    const rows=changeHistory(ctx,changePlan(ctx.baseline,step),[step]);
    expect(rows.map(r=>r.origin)).toEqual(["이번 편집","공휴일 조정","저장본"]);
    expect(rows[0].points).toEqual([{day,code:"A"},{day:next,code:"B"}]);
    expect(rows[2].points).toEqual([{day}]);
    expect(filterChanges(rows,"직원 b",next,"맞교환","이번 편집")).toEqual([rows[0]]);
    expect(filterChanges(rows,"기존직원",day,"추가근무","저장본")).toEqual([rows[2]]);
    expect(filterChanges(rows,"",next,"공휴일 조정","")).toEqual([]);
    expect(filterChanges(rows,"A",day,"","이번 편집")).toHaveLength(1);
  });
});
