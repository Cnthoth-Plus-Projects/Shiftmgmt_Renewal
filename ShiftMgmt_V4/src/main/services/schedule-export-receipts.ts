import type { ScheduleReceipt, SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { getStoredPerformanceFileDetail, readIntakeReview } from "./performance-file-storage-service";
import { compareDistribution } from "./performance-distribution-service";
import { distributionSiteKey, resolveDistributionSource } from "./schedule-distribution-source";
import { listStoredEmployees } from "./employee-storage-service";

// Stored intake only. Neither entering history nor opening a comparison starts an Excel scan.
export function scheduleExportReceipts(scheduleId?:string, compare=false): SchedulePlanExportRecord[] {
  const db=getSqliteDatabase();
  const history=listStoredSchedulePlanExports();
  const selected=scheduleId ? history.filter(row=>row.scheduleId===scheduleId) : history;
  if (!db || !selected.length) return selected;
  const groupKey=(month:string,site:string)=>month+"|"+distributionSiteKey(site);
  const groups=new Map<string,SchedulePlanExportRecord[]>();
  const output=selected.map(row=>({...row,receipts:[] as ScheduleReceipt[]}));
  for (const item of output) {
    const key=groupKey(item.scheduleMonth,item.siteName);
    const group=groups.get(key) ?? [];
    group.push(item);
    groups.set(key,group);
  }
  const range=scheduleId ? {from:selected[0].scheduleMonth,to:selected[0].scheduleMonth} : undefined;
  const schedules=listStoredMonthlySchedules(undefined,range);
  const employees=compare && scheduleId ? new Map(listStoredEmployees({includeDeleted:true}).map(e=>[e.employeeCode,e])) : undefined;
  const rows=db.prepare(`
    SELECT id, file_name, directory_type, received_at, schedule_month, site_name, entry_count,
           status, reparse_marker_snapshot_json
    FROM performance_files WHERE template_kind='schedule-plan' AND directory_type IN ('pending','approved')
    ${range ? "AND schedule_month=?" : ""}
    ORDER BY received_at DESC, id
  `).iterate(...(range ? [range.from] : []));
  for (const row of rows) {
    const month=String(row.schedule_month),site=String(row.site_name);
    const related=groups.get(groupKey(month,site));
    if (!related) continue;
    // Approved files may retain the original intake metadata. Older copies can lack it.
    const review=readIntakeReview(row.reparse_marker_snapshot_json);
    const roster=review?.roster;
    const resolved=roster && row.status!=="error"
      ? resolveDistributionSource(month,site,roster.reference,schedules,history).schedule : undefined;
    const source=resolved && (!roster?.parsedScheduleId || roster.parsedScheduleId===resolved.id) ? resolved : undefined;
    const receipt:ScheduleReceipt={
      fileId:String(row.id),fileName:String(row.file_name),scope:row.directory_type==="approved"?"approved":"pending",
      receivedAt:String(row.received_at),entries:Number(row.entry_count),source:"unknown"
    };
    if (employees && source && source.id===scheduleId) {
      const file=getStoredPerformanceFileDetail(receipt.fileId);
      if (file) receipt.comparison=compareDistribution({...file,intakeReview:review},schedules,history,employees);
    }
    for (const item of related) {
      const kind=!source ? "unknown" : source.id!==item.scheduleId ? "other" : roster?.reference ? "matched":"legacy";
      item.receipts?.push({...receipt,source:kind});
    }
  }
  return output;
}
