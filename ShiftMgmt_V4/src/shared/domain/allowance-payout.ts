import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { EmployeeRecord } from "./model";
import { employmentPeriodContains } from "./employee-employment";

export interface PayoutLine {
  workDate: string;
  earlyPayoutDate?: string;
  supplemental?: boolean;
}

export function validPayoutDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The work date remains the basis for the rate, historical totals and closing. */
export function regularPayday(workDate: string): string {
  const [year, month] = workDate.split("-").map(Number);
  return new Date(Date.UTC(year, month, 25)).toISOString().slice(0, 10);
}

export const payday = (row: PayoutLine) => row.earlyPayoutDate || regularPayday(row.workDate);
export const payoutKind = (row: PayoutLine) =>
  row.earlyPayoutDate ? "조기" : row.supplemental ? "추가 정산" : "정규";
export const payoutDates = (rows: PayoutLine[]) => [...new Set(rows.map(payday))].sort();
export const workMonthsOf = (rows: Pick<PayoutLine, "workDate">[]) =>
  [...new Set(rows.map(row => row.workDate.slice(0, 7)))].sort();
export const payoutLabel = (row: PayoutLine) => `${payoutKind(row)} ${payday(row)}`;

export function regularPayoutHeading(workMonth: string, rows: PayoutLine[]): string {
  const regular = rows.filter(row => !row.earlyPayoutDate);
  const heading = workMonthsOf(rows).length > 1
    ? `근무분 정규 지급 · ${payoutSummary(regular)}`
    : "지급 요청 내역";
  return `2. ${Number(workMonth.slice(5))}월 ${heading}${regular.some(row => row.supplemental) ? " · 추가 정산 포함" : ""}`;
}
export const workMonthLabel = (rows: PayoutLine[], fallback: string) => {
  const months = workMonthsOf(rows);
  return (months.length ? months : [fallback]).map(m => `${m.slice(0, 4)}년 ${Number(m.slice(5))}월`).join(" · ");
};
export const employeeMonth = (row: { employeeCode: string; workDate: string }) =>
  JSON.stringify([row.employeeCode.trim(), row.workDate.slice(0, 7)]);

export function retirementForWork(employee: EmployeeRecord | undefined, workDate: string) {
  if (!employee) return undefined;
  const end = employee.employmentPeriods?.length
    ? employee.employmentPeriods.find(period => employmentPeriodContains(period, workDate))?.endDate
    : employee.retireDate;
  return end && workDate <= end && end <= regularPayday(workDate) ? end : undefined;
}

export interface PayoutTarget {
  id: string;
  signature: string;
  earlyPayoutDate?: string;
  status: AllowanceCalculationResultRecord["status"];
}
export const payoutTarget = ({ id, signature, earlyPayoutDate, status }: AllowanceCalculationResultRecord): PayoutTarget =>
  ({ id, signature, earlyPayoutDate, status });

export function payoutGroups(rows: AllowanceCalculationResultRecord[]) {
  const groups = new Map<string, AllowanceCalculationResultRecord[]>();
  for (const row of rows) {
    const key = employeeMonth(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    const first = group[0];
    const open = group.filter(r => r.status === "approved");
    const locked = group.filter(r => r.status === "proposal-approved");
    const pending = group.filter(r => r.status === "pending" || r.status === "rejected");
    const retirement = group.find(r => r.retirementDue)?.retirementDue;
    return { first, open, locked, pending, retirement, month: first.workDate.slice(0, 7),
      suggested: Boolean(retirement && open.some(r => !r.earlyPayoutDate && !r.supplemental)),
      supplemental: open.some(r => r.supplemental) };
  });
}

/** Per-line dates on the attachments remain authoritative for long lists. */
export function payoutSummary(rows: PayoutLine[]): string {
  const dates = payoutDates(rows);
  if (dates.length <= 1) return dates[0] ?? "해당 없음";
  const early = payoutDates(rows.filter(row => row.earlyPayoutDate));
  const regular = payoutDates(rows.filter(row => !row.earlyPayoutDate));
  const label = (values: string[]) => values.length <= 2 ? values.join(", ") : `${values.length}개 지급일 (별첨 참조)`;
  return [regular.length ? "정규 " + label(regular) : "", early.length ? "조기 " + label(early) : ""].filter(Boolean).join(" · ");
}
