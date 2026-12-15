import { describe, expect, it } from "vitest";
import { employeeMonth, payday, payoutDates, payoutGroups, payoutLabel, payoutSummary,
  regularPayday, retirementForWork, validPayoutDate, workMonthsOf } from "./allowance-payout";
import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { EmployeeRecord } from "./model";

describe("지급일 기준 수당 품의", () => {
  it("11월 25일에는 10월 정규분과 11월 조기분만 같은 지급일로 묶인다", () => {
    const regular = {workDate:"2026-10-31"};
    const early = {workDate:"2026-11-20",earlyPayoutDate:"2026-11-25"};
    const later = {workDate:"2026-11-27",supplemental:true};
    expect(payoutDates([regular,early])).toEqual(["2026-11-25"]);
    expect(workMonthsOf([early,regular])).toEqual(["2026-10","2026-11"]);
    expect(payoutLabel(later)).toBe("추가 정산 2026-12-25");
    expect(payoutSummary([early,later])).toBe("정규 2026-12-25 · 조기 2026-11-25");
    expect(payday({workDate:"2026-11-30"})).toBe("2026-12-25");
  });

  it("12월 근무는 이듬해 1월, 윤년과 존재하지 않는 날짜는 구분한다", () => {
    expect(regularPayday("2026-12-31")).toBe("2027-01-25");
    expect(regularPayday("2028-02-29")).toBe("2028-03-25");
    expect(validPayoutDate("2028-02-29")).toBe(true);
    for (const s of ["2026-02-29","2026-11-31","2026-13-01","2026-11",""]) expect(validPayoutDate(s)).toBe(false);
  });

  it("재입사한 직원은 실제 근무 당시 고용 기간의 퇴사일로만 추천한다", () => {
    const employee = {retireDate:"2027-05-01", employmentPeriods:[
      {startDate:"2025-11-01",endDate:"2026-12-01"},
      {startDate:"2026-12-10",endDate:"2026-12-20",cancelled:true},
      {startDate:"2027-03-01",endDate:"2027-05-01"}
    ]} as EmployeeRecord;
    expect(retirementForWork(employee,"2026-11-30")).toBe("2026-12-01");
    expect(retirementForWork(employee,"2026-10-30")).toBeUndefined();
    expect(retirementForWork(employee,"2026-12-12")).toBeUndefined();
    expect(retirementForWork(employee,"2027-04-11")).toBe("2027-05-01");
    expect(retirementForWork(undefined,"2026-11-03")).toBeUndefined();
  });

  it("동명이인과 근무월을 분리하고 품의 완료·미검토·반려는 신규 품의에 넣지 않는다", () => {
    const base = {employeeCode:"T1",employeeName:"동명",workDate:"2026-11-12",status:"approved"} as AllowanceCalculationResultRecord;
    const groups = payoutGroups([{...base,id:"early",status:"proposal-approved",earlyPayoutDate:"2026-11-25"},
      {...base,id:"pending",status:"pending"},{...base,id:"rejected",status:"rejected"},
      {...base,id:"new",workDate:"2026-11-27",supplemental:true}, {...base,id:"other",employeeCode:"T2"},
      {...base,id:"oct",workDate:"2026-10-27"}]);
    expect(groups).toHaveLength(3);
    const work = groups.find(g=>employeeMonth(g.first)===employeeMonth(base))!;
    expect(work.open.map(r=>r.id)).toEqual(["new"]);
    expect(work.pending.map(r=>r.id)).toEqual(["pending","rejected"]);
    expect(work.locked.map(r=>r.id)).toEqual(["early"]);
    expect(work.supplemental).toBe(true);
  });
});
