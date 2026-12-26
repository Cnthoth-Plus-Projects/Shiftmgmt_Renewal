import { createHash } from "node:crypto";
import type { EmployeeRecord, MonthlyScheduleRecord } from "../../shared/domain/model";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import type { PerformanceFileDetail } from "../../shared/domain/performance-file";
import type { DistributionComparison } from "../../shared/domain/performance-distribution";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { compareDistributionRows } from "./performance-distribution-rows";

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

const siteKey = (name?: string) => name?.trim().replace(/\s+/g, " ").toLowerCase();

export function compareDistribution(
  file: PerformanceFileDetail, schedules: MonthlyScheduleRecord[], exports: SchedulePlanExportRecord[],
  employees: Map<string, EmployeeRecord>
): DistributionComparison {
  const report: DistributionComparison = {
    fileId: file.id, fileName: file.fileName, month: file.scheduleMonth ?? "",
    site: file.siteName ?? "", rows: []
  };
  const roster = file.intakeReview?.roster;
  if (!roster) {
    return { ...report, notice: "회신 엑셀의 근무 칸을 읽지 못했습니다. 접수 현황에서 파일을 확인하고 다시 읽어 주세요." };
  }
  const matches = (item: { scheduleMonth: string; siteName?: string }) =>
    item.scheduleMonth === file.scheduleMonth && !!item.siteName && siteKey(item.siteName) === siteKey(file.siteName);
  const history = exports.filter(matches);
  const ids = new Set(history.map(item => item.scheduleId));
  const candidates = schedules.filter(item => matches(item) && ids.has(item.id));
  const marked = roster.reference !== undefined;
  const selected = marked ? candidates.filter(item => distributionReference(item) === roster.reference) : candidates;
  if (!ids.size) {
    return { ...report, notice: "이 근무지와 월의 출력 이력이 없습니다. 배포 이력에서 근무지와 월을 확인하고 해당 근무표로 작성한 회신을 넣어 주세요." };
  }
  if (!marked && ids.size > 1) {
    return { ...report, notice: "같은 달에 출력한 근무표가 여러 개라 이전 양식의 원본을 구분할 수 없습니다. 배포 이력에서 실제 보낸 근무표를 확인해 주세요." };
  }
  if (selected.length !== 1) {
    return { ...report, notice: "배포 당시 근무표를 확인할 수 없습니다. 원본이 바뀌었거나 다른 파일일 수 있습니다. 근무지와 월, 배포 이력을 확인해 주세요." };
  }
  const schedule = selected[0];
  const historyItem = history.find(item => item.scheduleId === schedule.id && item.publishStatus === "published")
    ?? history.find(item => item.scheduleId === schedule.id)!;
  report.baseline = {
    name: historyItem.outputFileName, exportedAt: historyItem.exportedAt,
    legacy: !marked, published: historyItem.publishStatus === "published"
  };
  if (roster.parsedScheduleId && roster.parsedScheduleId !== schedule.id) {
    report.notice = "회신에 연결된 배포본과 실적 계산에 사용한 근무표가 다릅니다. 승인 전에 근무 시간과 근무표 버전을 확인하세요.";
  }
  report.rows = compareDistributionRows(schedule, roster, file.entries, employees, file.templateVariant);
  return report;
}

export function pendingDistributionComparisons(files: PerformanceFileDetail[], employees: Map<string, EmployeeRecord>, month?: string) {
  const returns = files.filter(file => file.directoryType === "pending" && file.templateKind === "schedule-plan" &&
    file.scheduleMonth && file.siteName);
  if (!returns.length) return [];
  const schedules = listStoredMonthlySchedules(undefined, month ? { from: month, to: month } : undefined);
  const history = listStoredSchedulePlanExports();
  return returns.map(file => compareDistribution(file, schedules, history, employees));
}
