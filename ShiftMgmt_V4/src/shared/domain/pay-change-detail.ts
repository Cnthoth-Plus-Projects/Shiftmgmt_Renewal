import type { AllowanceCalculationResultRecord } from "./allowance-service";
import type { PayChange } from "./month-close-progress";
import type { WorkType } from "./model";

export interface PayDay {
  date: string;
  site: string;
  type: WorkType;
  minutes: number;
  rate: number;
  amount: number;
  early?: string;
}
export interface PayChangeDetail {
  code: string;
  month: string;
  previous: PayDay[];
  current: PayDay[];
}

// Keep the presentation separate from the reviewed amounts sent back at approval.
export function explainPayChanges(records: AllowanceCalculationResultRecord[], changes: PayChange[]): PayChangeDetail[] {
  if (!changes.length) return [];
  const rows = new Map<string, PayDay[]>();
  for (const c of changes) {
    rows.set(c.previousMonth + "|" + c.code, []);
    rows.set(c.month + "|" + c.code, []);
  }
  const seen = new Set<string>();
  for (const row of records) {
    if (row.status !== "approved" && row.status !== "proposal-approved") continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const group = rows.get(row.workDate.slice(0, 7) + "|" + row.employeeCode.trim());
    if (!group) continue;
    group.push({
      date: row.workDate, site: row.siteName, type: row.workType, rate: row.hourlyRate,
      minutes: row.snapshot.breakdown.totalWorkMinutes, amount: row.snapshot.totalAllowanceAmount,
      early: row.earlyPayoutDate
    });
  }
  for (const group of rows.values()) group.sort((a,b) => a.date.localeCompare(b.date) || a.site.localeCompare(b.site, "ko"));
  return changes.map(({code, month, previousMonth}) => ({
    code, month, previous: rows.get(previousMonth + "|" + code)!, current: rows.get(month + "|" + code)!
  }));
}
