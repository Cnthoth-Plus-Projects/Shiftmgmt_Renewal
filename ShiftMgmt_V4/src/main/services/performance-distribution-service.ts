import { resolveDistributionSource } from "./schedule-distribution-source";
export { distributionReference } from "./schedule-distribution-source";
import type { EmployeeRecord, MonthlyScheduleRecord } from "../../shared/domain/model";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import type { PerformanceFileDetail } from "../../shared/domain/performance-file";
import type { DistributionComparison } from "../../shared/domain/performance-distribution";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { compareDistributionRows } from "./performance-distribution-rows";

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
  const {schedule, historyItem, notice} = resolveDistributionSource(report.month, report.site, roster.reference, schedules, exports);
  if (!schedule || !historyItem) return {...report,notice};
  report.baseline = {
    scheduleId: schedule.id, name: historyItem.outputFileName, exportedAt: historyItem.exportedAt,
    legacy: roster.reference === undefined, published: historyItem.publishStatus === "published"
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
