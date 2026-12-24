import { assignmentEmploymentBounds } from "../../shared/domain/employee-employment";
import type { EmployeeSiteAssignment } from "../../shared/domain/model";
import type { PerformanceEntryRecord } from "../../shared/domain/performance-file";

const key = (value?: string) => value?.replace(/\s+/g, "").toLowerCase() ?? "";

export function coversSiteOnDate(assignment: EmployeeSiteAssignment, date: string, siteName: string) {
  const bounds = assignmentEmploymentBounds(assignment);
  return !!key(siteName) && key(assignment.siteName) === key(siteName) && !bounds.excluded &&
    !!bounds.startDate && bounds.startDate <= date && (!bounds.endDate || date < bounds.endDate);
}

// The changed-slot parser records both the duty slot and the actual worker separately.
// A replacement may come from a different site. Never infer this exception from free text.
function explicitHolidayReplacement(entry: PerformanceEntryRecord) {
  const prefix = "returned-schedule-source:v1:legal-holiday:";
  if (!entry.sourceSignature?.startsWith(prefix)) return false;
  try {
    const source = JSON.parse(entry.sourceSignature.slice(prefix.length));
    return source?.workDate === entry.workDate && "dutyScheduleItem" in source &&
      "directScheduleItem" in source && typeof source.changedName === "string" &&
      typeof source.regularName === "string" && key(source.regularName) !== key(source.changedName) &&
      !!key(source.changedName) && key(source.changedName) === key(entry.employeeName);
  } catch {
    return false;
  }
}

/** Automatic holiday rows come from the original roster, even when no one filled in the workbook. */
export function holidayAssignmentIssue(entry: PerformanceEntryRecord, assignments: readonly EmployeeSiteAssignment[]) {
  if (entry.section !== "legal-holiday" || explicitHolidayReplacement(entry)) return;
  if (assignments.some(a => coversSiteOnDate(a, entry.workDate, entry.siteName))) return;
  return `${entry.workDate}에 ${entry.employeeName}님의 ${entry.siteName} 배정 기록이 없습니다. 인력 관리에서 해당 직원의 ‘근무지 및 조 배정’ 기간을 확인하세요. 실제 배정이 맞으면 기간을 바로잡고 다시 조회하세요. 근무하지 않았다면 회신 엑셀의 해당 날짜 ‘변경 후’ 칸에 None을 입력하고 다시 읽으세요.`;
}
