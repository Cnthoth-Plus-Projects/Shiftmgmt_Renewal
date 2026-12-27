import type { SchedulePlanWorkingDutyCode } from "./schedule-plan";

/** Non-payroll cells from the same workbook read as the intake. No second read of a mutable file. */
export interface ReturnedRoster {
  reference?: string;
  parsedScheduleId?: string;
  dates: { address: string; date: string }[];
  columns: { duty: SchedulePlanWorkingDutyCode; regular: string; changed: string }[];
  cells: { day: number; column: number; regular: string; changed: string }[];
  substitutes: { row: number; date: string; original: string; worker: string }[];
  unreadOvertime?: { row: number; date: string; worker: string }[];
}

export type DistributionChange = "same" | "replacement" | "cancelled" | "added" | "missing" | "time";
export interface DistributionShift {
  name: string;
  start?: string;
  end?: string;
  minutes: number | null;
}
export interface DistributionRow {
  date: string;
  duty: string;
  source: string;
  plan?: DistributionShift;
  actual?: DistributionShift;
  change: DistributionChange;
  duplicate?: boolean;
  issue?: string;
  entryId?: string;
}
export interface DistributionComparison {
  fileId: string;
  fileName: string;
  month: string;
  site: string;
  baseline?: { scheduleId?: string; name: string; exportedAt: string; legacy: boolean; published: boolean };
  notice?: string;
  rows: DistributionRow[];
}
