import { describe, expect, it } from "vitest";
import { generateNocRoster, nocDay, nocTurn, parseNocRoster, type NocRoster } from "./noc-roster";
import type { EmployeeRecord } from "./model";
import { parseHolidayPatternPolicy, validateHolidayPolicy } from "./holiday-pattern";

const startDate = "2026-12-04";
const cycle = {startDate, startTime:"09:00",endTime:"18:00",breakMinutes:60};
const roster:NocRoster = {
  members:[["a","A","H"],["b","B","A"],["e","E",""],["f","F",""],["g","","G"]]
    .map(([employeeId,base,weekend])=>({employeeId,base,weekend})),
  weekday:{...cycle,order:["A","B","AB"]},
  weekend:{...cycle,order:["A","H","G"]},
  night:{...cycle,order:["E","F","E","-"],startTime:"18:00",endTime:"09:00",breakMinutes:90},
  publicDay:{...cycle,order:["AB","B"],startTime:"10:00",endTime:"16:00",breakMinutes:30}
};
const people = roster.members.map(({employeeId:id})=>({id,employeeCode:id,name:id,employmentType:"정규",status:"active",
  createdAt:startDate,updatedAt:startDate} as EmployeeRecord));
const holidays = new Set(["2026-12-05","2026-12-07","2026-12-25"]);
const plan = (date:string) => nocDay(roster,date,holidays);

describe("판교NOC 별도 조 편성",()=>{
  it("금·월 사이 토일은 주말 주간 순번만, 모든 야간은 날짜대로 진행한다",()=>{
    expect(plan("2026-12-04")).toMatchObject({dayTeams:"A",nightTeams:"E"});
    expect(plan("2026-12-05")).toMatchObject({lane:"weekend",dayTeams:"A",nightTeams:"F"});
    expect(plan("2026-12-06")).toMatchObject({dayTeams:"H",nightTeams:"E"});
    expect(plan("2026-12-07")).toMatchObject({lane:"publicDay",dayTeams:"AB",nightTeams:"-",day:{startTime:"10:00"}});
    expect(plan("2026-12-08")).toMatchObject({lane:"weekday",dayTeams:"B",nightTeams:"E"});
    expect(plan("2026-12-12").dayTeams).toBe("G");
    expect(plan("2026-12-25").dayTeams).toBe("B");
    expect(nocDay({...roster,publicDay:undefined},"2026-12-07",holidays)).toMatchObject({lane:"weekday",dayTeams:"B"});
  });
  it("기준일 전과 연말을 지나도 해당 날짜 종류만 세어 이어간다",()=>{
    expect(plan("2026-12-03").dayTeams).toBe("AB");
    expect(plan("2026-11-29").dayTeams).toBe("G");
    const counts={weekday:0,weekend:0,publicDay:0,night:0};
    for(let i=0;i<500;i++){
      const date = new Date(Date.UTC(2026,11,4+i));
      const key=date.toISOString().slice(0,10);
      const lane = date.getUTCDay()%6===0 ? "weekend" : holidays.has(key) ? "publicDay" : "weekday";
      for(const type of [lane,"night"] as const) {
        const order = roster[type]!.order;
        expect(nocTurn(roster,type,key,holidays)).toBe(order[counts[type]++ % order.length]);
      }
    }
  });
  it("같은 직원의 평일 기본조와 주말조를 구분하고 주말 야간에도 기본조를 쓴다",()=>{
    const dates=[startDate,"2026-12-05","2026-12-06","2026-12-07"];
    const {items,errors}=generateNocRoster(roster,dates,people,holidays,undefined,()=>true);
    expect(errors).toEqual([]);
    expect(new Set(items.map(i=>i.employeeCode+i.workDate)).size).toBe(20);
    const shifts=items.filter(i=>i.dutyCode!=="O");
    expect(shifts).toContainEqual(expect.objectContaining({employeeCode:"a",workDate:startDate,teamLabel:"A조",dutyCode:"D"}));
    expect(shifts).toContainEqual(expect.objectContaining({employeeCode:"a",workDate:dates[2],teamLabel:"H조(주말)",dutyCode:"D"}));
    expect(shifts).toContainEqual(expect.objectContaining({employeeCode:"f",workDate:dates[1],teamLabel:"F조",dutyCode:"N"}));
    expect(shifts).toContainEqual(expect.objectContaining({employeeCode:"b",workDate:dates[3],teamLabel:"B조",startTime:"10:00"}));
  });
  it("겹친 주·야간은 자동으로 버리지 않고 개인 예외로 결정하도록 안내한다",()=>{
    const conflict={...roster,night:{...roster.night,order:["A"]}};
    expect(generateNocRoster(conflict,[startDate],people,holidays,undefined,()=>true).errors[0]).toContain("겹칩니다");
    const result=generateNocRoster(conflict,[startDate],people,holidays,[{id:"choice",scope:"employee",employeeId:"a",
      from:startDate,to:startDate,dutyCode:"D",reason:"주간으로 조정"}],()=>true);
    expect(result.errors).toEqual([]);
    expect(result.items.find(i=>i.employeeCode==="a")).toMatchObject({dutyCode:"D",startTime:"09:00"});
    expect(generateNocRoster(roster,[startDate],people,holidays,undefined,p=>p.id!=="a").errors[0]).toContain("유효한 배정");
  });
  it("유효한 정책을 다시 읽고 잘못된 날짜·중복·인원 없는 조·시간은 막는다",()=>{
    expect(parseHolidayPatternPolicy({version:1,rules:{},nocRoster:roster})?.nocRoster).toEqual(roster);
    for(const changes of [{startDate:"2026-02-30"},{order:["AA"]},{order:["H"]},{endTime:"09:30"},{order:[]}])
      expect(()=>parseNocRoster({...roster,weekday:{...roster.weekday,...changes}})).toThrow();
    expect(()=>parseNocRoster({...roster,members:[...roster.members,roster.members[0]]})).toThrow("중복");
  });
  it("주말조를 지정한 날짜 예외가 기본조 야간과 평일 순서에 영향을 주지 않는다",()=>{
    const exception={id:"special",scope:"team" as const,teamLabel:"A조(주말)",from:"2026-12-05",to:"2026-12-06",reason:"주말 별도 운영",dutyCode:"O"};
    const policy={version:1,rules:{},nocRoster:roster,dateExceptions:[exception]};
    expect(validateHolidayPolicy(policy,[],[])).toBeUndefined();
    expect(validateHolidayPolicy({...policy,dateExceptions:[{...exception,dutyCode:"E"}]},[],["D","E","N"])).toBeTruthy();
    const result=generateNocRoster(roster,["2026-12-05","2026-12-06"],people,holidays,[exception],()=>true);
    expect(result.errors).toEqual([]);
    expect(result.items.filter(i=>i.dutyCode==="D").map(i=>i.employeeCode)).toEqual(["a"]);
    expect(result.items.filter(i=>i.dutyCode==="N").map(i=>i.employeeCode)).toEqual(["f","e"]);
  });
  it("2번 양식 주간 12명과 야간 4명의 한도를 넘으면 날짜와 인원을 안내한다",()=>{
    for(const [group,count] of [["A",13],["E",5]] as const) {
      const extra=Array.from({length:count-1},(_,i)=>({...people[0],id:"emp"+i,employeeCode:"emp"+i}));
      const over={...roster,members:roster.members.concat(extra.map(e=>({employeeId:e.id,base:group,weekend:""})))};
      expect(generateNocRoster(over,[startDate],[...people,...extra],holidays,undefined,()=>true).errors[0]).toContain("12명");
    }
  });
});
