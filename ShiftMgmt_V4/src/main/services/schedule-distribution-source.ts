import { createHash } from "node:crypto";
import type { MonthlyScheduleRecord } from "../../shared/domain/model";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";

// A reference is only a lookup hint. Always recompute it from a locally exported schedule.
// Even when the same schedule ID is edited in place, the old workbook must not compare as current.
export function distributionReference(schedule: MonthlyScheduleRecord): string {
  const rows = schedule.items.map(item => [
    item.workDate, item.dutyCode, item.employeeCode, item.employeeName, item.teamLabel,
    item.sortOrder, item.startTime, item.endTime, item.breakMinutes
  ]);
  const hash = createHash("sha256").update(JSON.stringify([
    schedule.id, schedule.siteId, schedule.scheduleMonth, rows,
    schedule.simulation?.covers, schedule.simulation?.extras
  ])).digest("hex");
  return "schedule-v1/" + hash;
}

export const distributionSiteKey = (name?: string) => name?.trim().replace(/\s+/g, " ").toLowerCase();

// A workbook identifies a saved schedule, not simply the most recently edited month.
export function resolveDistributionSource(
  month: string, site: string, reference: string | undefined,
  schedules: MonthlyScheduleRecord[], exportedPlans: SchedulePlanExportRecord[]
) {
  const matches = (row: {scheduleMonth:string; siteName?:string}) =>
    row.scheduleMonth === month && !!row.siteName && distributionSiteKey(row.siteName) === distributionSiteKey(site);
  const history = exportedPlans.filter(matches);
  const ids = new Set(history.map(row => row.scheduleId));
  const local = schedules.filter(matches);
  const candidates = local.filter(item => ids.has(item.id));
  const marked = reference !== undefined;
  const selected = marked ? candidates.filter(item => distributionReference(item) === reference) : candidates;
  if (!ids.size) {
    return {notice:"이 근무지와 월의 출력 이력이 없습니다. 배포 이력에서 근무지와 월을 확인하고 해당 근무표로 작성한 회신을 넣어 주세요."};
  }
  if (!marked && ids.size > 1) {
    return {notice:"같은 달에 출력한 근무표가 여러 개라 이전 양식의 원본을 구분할 수 없습니다. 배포 이력에서 실제 보낸 근무표를 확인해 주세요."};
  }
  if (selected.length !== 1) {
    return {notice:"배포 당시 근무표를 확인할 수 없습니다. 원본이 바뀌었거나 다른 파일일 수 있습니다. 근무지와 월, 배포 이력을 확인해 주세요."};
  }
  const schedule = selected[0];
  const copies = history.filter(item => item.scheduleId === schedule.id);
  const historyItem = copies.filter(item=>item.publishStatus==="published")
    .sort((a,b)=>(b.publishedAt??b.exportedAt).localeCompare(a.publishedAt??a.exportedAt))[0] ?? copies[0];
  return {schedule, historyItem};
}
