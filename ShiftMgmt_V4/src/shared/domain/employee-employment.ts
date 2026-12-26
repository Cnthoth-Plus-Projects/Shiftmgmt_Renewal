import type { EmployeeEmploymentPeriod, EmployeeRecord, EmployeeSiteAssignment } from "./model";

// Assignment end_date is exclusive. Operators enter and read the last day worked.
function offsetDay(day: string, step: number) {
  const date = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(date.getTime())) return "";
  date.setUTCDate(date.getUTCDate() + step);
  return date.toISOString().slice(0, 10);
}
export const lastAssignmentDay = (endExclusive: string) => offsetDay(endExclusive, -1);
export const assignmentEndAfter = (lastDay: string) => offsetDay(lastDay, 1);

export const employmentPeriodContains = (period: EmployeeEmploymentPeriod, day: string): boolean =>
  !period.cancelled && period.startDate <= day && (!period.endDate || day < period.endDate);

export const isEmployeeEmployedOnDate = (employee: Pick<EmployeeRecord, "hireDate" | "retireDate" | "employmentPeriods">, day: string): boolean => {
  if (employee.employmentPeriods) return employee.employmentPeriods.some(period => employmentPeriodContains(period, day));
  return (!employee.hireDate || employee.hireDate <= day) && (!employee.retireDate || day < employee.retireDate);
};

export const employmentPhaseOnDate = (periods: EmployeeEmploymentPeriod[], day: string): "employed" | "scheduled" | "retired" =>
  periods.some(period => employmentPeriodContains(period, day)) ? "employed" :
    periods.some(period => !period.cancelled && !period.endDate && period.startDate > day) ? "scheduled" : "retired";

type AssignmentWindow = Pick<EmployeeSiteAssignment,
  "startDate" | "endDate" | "retirementDate" | "retirementExcluded" | "employmentPeriodStart" | "employmentPeriodCancelled">;

export const assignmentEmploymentBounds = (assignment: AssignmentWindow): { startDate: string; endDate?: string; excluded: boolean } => {
  const startDate = assignment.employmentPeriodStart && assignment.employmentPeriodStart > assignment.startDate ? assignment.employmentPeriodStart : assignment.startDate;
  const endDate = assignment.retirementDate && (!assignment.endDate || assignment.retirementDate < assignment.endDate) ? assignment.retirementDate : assignment.endDate;
  return { startDate, endDate, excluded: Boolean(assignment.employmentPeriodCancelled || assignment.retirementExcluded || endDate && endDate <= startDate) };
};

// A recorded end can still be in the future. Only an open-ended, ended row lacks usable dates.
export const isAssignmentOnDate = (assignment: EmployeeSiteAssignment, day: string): boolean => {
  const bounds = assignmentEmploymentBounds(assignment);
  return (assignment.status === "active" || Boolean(assignment.endDate)) && !bounds.excluded &&
    bounds.startDate <= day && (!bounds.endDate || day < bounds.endDate);
};


/** Only assignments that actually share a boundary in the same employment period can be joined. */
export function adjacentAssignments(history: EmployeeSiteAssignment[], row: EmployeeSiteAssignment) {
  const others = history.filter(other => other.id !== row.id && other.employeeId === row.employeeId &&
    other.employmentPeriodId === row.employmentPeriodId && !assignmentEmploymentBounds(other).excluded);
  return {
    previous: others.find(other => other.endDate === row.startDate),
    following: row.endDate ? others.find(other => other.startDate === row.endDate) : undefined
  };
}

export const isManagedEmployeeEmployedOnDate = (employee: Pick<EmployeeRecord, "employmentPeriods" | "hireDate" | "retireDate">, day: string): boolean =>
  !employee.employmentPeriods || isEmployeeEmployedOnDate(employee, day);

/** Managed histories use their dated phase; scheduled filter also finds a booking while prior work is still current. */
export const matchesEmployeeEmploymentStatus = (employee: EmployeeRecord, status?: string, today?: string): boolean => {
  if(!status||status==="all")return true;
  const phase=employee.employmentPeriods && today ? employmentPhaseOnDate(employee.employmentPeriods,today) : employee.employmentPhase;
  if(status==="scheduled")return Boolean(employee.scheduledRehire && (!today || employee.scheduledRehire.startDate>today));
  if(!employee.employmentPeriods)return employee.status===status;
  if(phase==="scheduled")return false;
  if(phase==="retired")return status==="retired";
  return (employee.status==="leave"?"leave":"active")===status;
};
