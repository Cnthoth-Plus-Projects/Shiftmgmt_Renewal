import { explainPayChanges } from "./pay-change-detail";
import { it,expect } from "vitest";
import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { MonthCloseSite } from "./month-close";
import { payChanges, closeStages, payReview, missingPerformance, payChangeLine } from "./month-close-progress";
function row(id:string, amount:number, month="2027-01", status="approved",code="001") {
  return {id,employeeCode:code,employeeName:"이름",workDate:month+"-01",status,
    snapshot:{totalAllowanceAmount:amount}} as AllowanceCalculationResultRecord;
}
it("compares across years, combines advance payments, and excludes rejected, pending and duplicate records",()=>{
  const selected=row("r",160000);
  const records=[row("old",200000,"2026-12","proposal-approved"),selected,selected,
    row("later",100000,"2027-01","proposal-approved"),row("pending",40000,"2027-01","pending"),
    row("invalid",80000,"2027-01","rejected"),row("other",80000,"2027-01","approved","002")];
  expect(payChanges(records,[selected,selected])).toEqual([{month:"2027-01",previousMonth:"2026-12",name:"이름",code:"001",current:260000,previous:200000}]);
});
it("does not invent a comparison when there is no base or when either threshold is not reached",()=>{
  for (const [old,now] of [[0,100000],[10000,59999],[200000,259999]]) {
    const current=row("now",now);
    expect(payChanges([row("old",old,"2026-12"),current],[current])).toEqual([]);
  }
});
it("distinguishes an actual drop from a change in payroll date",()=>{
  const current=row("now",0);
  expect(payChanges([row("old",50000,"2026-12"),current],[current])[0].current).toBe(0);
});
it("does not declare an unapproved, returned or unprinted site complete",()=>{
  const site={published:false,exported:true,returned:true,pending:1,issues:[],finalized:0,approved:0} as unknown as MonthCloseSite;
  expect(closeStages(site).map(s=>s.done)).toEqual([true,true,false,false]);
  expect(closeStages({...site,pending:0,approved:1,finalized:1,issues:[{action:"documents",label:"",guide:""}]})[3].done).toBe(false);
  expect(closeStages({...site,pending:0}).every(s=>s.done)).toBe(true);
});

it("shows pending reviews separately and compares only approved amounts across sites",()=>{
  const previous=row("prev",300000,"2026-12","proposal-approved");
  const current=row("now",150000), open=row("open",150000,"2027-01","pending");
  const priorOpen=row("prior-open",30000,"2026-12","pending");
  const snapshot=payReview([previous,current,open,open,priorOpen,row("excluded",5,"2027-01","rejected")],[current]);
  expect(snapshot.pending.map(p=>[p.month,p.amount,p.count])).toEqual([["2026-12",30000,1],["2027-01",150000,1]]);
  expect(snapshot.changes).toEqual([{month:"2027-01",previousMonth:"2026-12",code:"001",name:"이름",current:150000,previous:300000,pending:snapshot.pending}]);
  expect(payChangeLine(snapshot.changes[0])).toContain("잠정");
  expect(payReview([previous,current,{...open,status:"approved"}],[current])).toEqual({changes:[],pending:[]});
  expect(payReview([current,open],[current]).pending).toHaveLength(1);
});
it("separates complete absence from a received zero, a return at another site, pending, rejection and retirement",()=>{
  const prior=row("prev",300000,"2026-12","proposal-approved");
  const people=[{id:"p1",employeeCode:"001",name:"직원",status:"active",hireDate:"2024-01-01"}] as import("./model").EmployeeRecord[];
  const check=(records:AllowanceCalculationResultRecord[],present:string[]=[],staff=people)=>
    missingPerformance("2027-01",records,new Set(present),staff);
  expect(check([prior,prior])).toEqual([{code:"001",name:"직원",previousMonth:"2026-12",amount:300000}]);
  expect(check([prior],["001"])).toEqual([]);
  for (const status of ["rejected","pending","approved","proposal-approved"])
    expect(check([prior,{...row("now",0,"2027-01",status),siteName:"다른 근무지"}])).toEqual([]);
  expect(check([{...prior,status:"approved"}])).toEqual([]);
  expect(check([prior],[],[{...people[0],status:"retired",retireDate:"2027-01-01"}])).toEqual([]);
  expect(check([prior],[],[{...people[0],status:"leave"}])).toEqual([]);
  expect(check([prior],[],[{...people[0],status:"retired",retireDate:"2027-01-09"}])).toHaveLength(1);
});

it("keeps approved dates, sites, split rates and early payout visible without changing the reviewed totals",()=>{
  const detail=(id:string,amount:number,month:string,rate:number,siteName:string,status="approved")=>{
    const item=row(id,amount,month,status);
    item.siteName=siteName;
    item.hourlyRate=rate;
    item.workType="holiday";
    item.snapshot.breakdown={totalWorkMinutes:120} as typeof item.snapshot.breakdown;
    return item;
  };
  const old=detail("base",200000,"2026-12",10000,"서쪽","proposal-approved");
  const advance=detail("advance",50000,"2027-01",10000,"동쪽","proposal-approved");
  advance.earlyPayoutDate="2027-01-25";
  const now=detail("now",60000,"2027-01",12000,"서쪽");
  now.workDate="2027-01-26";
  now.workType="overtime";
  const rows=[old,now,now,advance,detail("ignored",999999,"2027-01",20000,"북쪽","pending"),row("bad",50000,"2027-01","rejected")];
  const changes=payChanges(rows,[now]);
  const [result]=explainPayChanges(rows,changes);
  expect(changes[0]).toMatchObject({previous:200000,current:110000});
  expect(result.previous).toMatchObject([{date:"2026-12-01",minutes:120,amount:200000}]);
  expect(result.current).toMatchObject([{site:"동쪽",early:"2027-01-25",rate:10000,type:"holiday",amount:50000},
    {date:"2027-01-26",site:"서쪽",rate:12000,type:"overtime",amount:60000}]);
});
