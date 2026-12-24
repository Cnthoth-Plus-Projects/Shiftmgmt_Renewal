import { describe, expect, it } from "vitest";
import type { EmployeeSiteAssignment } from "../../shared/domain/model";
import type { PerformanceEntryRecord } from "../../shared/domain/performance-file";
import { coversSiteOnDate, holidayAssignmentIssue } from "./performance-assignment";

const siteName="이천HN_대응";
const assignment={siteName,startDate:"2026-08-01",endDate:"2026-09-01"} as EmployeeSiteAssignment;
const entry={section:"legal-holiday",siteName,workDate:"2026-08-15",employeeName:"검수직원"} as PerformanceEntryRecord;
describe("배포표에서 자동 산출한 휴일 근무 배정",()=>{
  it("배정과 재직 기간이 모두 유효한 날만 인정한다",()=>{
    expect(coversSiteOnDate(assignment,"2026-08-01",siteName)).toBe(true);
    expect(coversSiteOnDate(assignment,"2026-09-01",siteName)).toBe(false);
    expect(coversSiteOnDate(assignment,entry.workDate,"이천HN_OP")).toBe(false);
    for(const changes of [{endDate:"2026-08-01"},{retirementDate:entry.workDate},{employmentPeriodStart:"2026-08-16"},
      {employmentPeriodCancelled:true},{retirementExcluded:true}]){
      expect(holidayAssignmentIssue(entry,[{...assignment,...changes}])).toContain("배정 기록");
    }
    expect(holidayAssignmentIssue(entry,[assignment])).toBeUndefined();
  });
  it("회신에 직접 입력한 대체근무자만 원배정 확인에서 제외한다",()=>{
    const prefix="returned-schedule-source:v1:legal-holiday:";
    const source={workDate:entry.workDate,regularName:"원직원",changedName:entry.employeeName,directScheduleItem:null,dutyScheduleItem:{}};
    const check=(obj:unknown)=>holidayAssignmentIssue({...entry,sourceSignature:prefix+JSON.stringify(obj)},[]);
    expect(check(source)).toBeUndefined();
    expect(check({...source,regularName:entry.employeeName})).toContain("배정 기록");
    expect(check({...source,workDate:"2026-08-17"})).toContain("배정 기록");
    expect(check({...source,changedName:"다른직원"})).toContain("배정 기록");
    expect(check({changedName:entry.employeeName,workDate:entry.workDate})).toContain("배정 기록");
    expect(holidayAssignmentIssue({...entry,sourceSignature:prefix+"{"},[])).toContain("배정 기록");
    expect(holidayAssignmentIssue({...entry,section:"overtime"},[])).toBeUndefined();
  });
});
