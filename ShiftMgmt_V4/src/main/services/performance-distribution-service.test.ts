import path from "node:path";
import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { listStoredMonthlySchedules, saveStoredMonthlySchedule } from "./monthly-schedule-storage-service";
import { inspectMonth } from "./month-close-service";
import { closeStages } from "../../shared/domain/month-close-progress";
import { exportMonthlySchedulePlan } from "./schedule-plan-export-service";
import { markStoredSchedulePlanExportPublished, listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { listPerformanceOverview, getPerformanceComparison } from "./performance-management-service";
import { listPerformanceApprovalHistory } from "./performance-approval-service";
import { prepareReturnedScheduleFixture, resetPreparedReturnedScheduleRoot, syncPreparedReturnedSchedule, testAdminSession } from "./performance-test-helpers";
import { approvePerformanceFile } from "./performance-approval-flow-service";
import { SCHEDULE_LAYOUT_METADATA_SHEET_NAME } from "./schedule-plan-adapter";
import { scheduleExportReceipts } from "./schedule-export-receipts";
import { getSqliteDatabase, resetSqliteStorageForTest } from "./sqlite-storage-service";
import { compareDistribution } from "./performance-distribution-service";
import { compareDistributionRows } from "./performance-distribution-rows";
import type { ReturnedRoster } from "../../shared/domain/performance-distribution";

const rootDir = path.resolve("artifacts", "tests", "distribution-return");
const month = "2026-03";
afterEach(() => {
  resetSqliteStorageForTest();
  resetPreparedReturnedScheduleRoot(rootDir);
});

describe("배포본과 회신 비교", () => {
  it("배포 이력에서 회신은 원본별로 연결하고 승인 후 비교하며 구 양식과 불분명한 자료를 구분한다",async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir});
    const [original]=listStoredSchedulePlanExports();
    expect(scheduleExportReceipts()[0].receipts).toEqual([]);
    const detail=await syncPreparedReturnedSchedule(fixture);
    const summary=()=>scheduleExportReceipts(original.scheduleId)[0].receipts!;
    expect(summary()).toMatchObject([{source:"matched",fileId:detail.id,scope:"pending"}]);
    expect(summary()[0].comparison).toBeUndefined();
    const comparison=()=>scheduleExportReceipts(original.scheduleId,true)[0].receipts![0]?.comparison;
    expect(comparison()?.baseline?.scheduleId).toBe(original.scheduleId);
    expect(comparison()?.rows.length).toBeGreaterThan(0);
    const db=getSqliteDatabase()!;
    const patch=db.prepare("UPDATE performance_files SET reparse_marker_snapshot_json=? WHERE id=?");
    const old={...detail.intakeReview,roster:{...detail.intakeReview!.roster,reference:undefined}};
    patch.run(JSON.stringify(old),detail.id);
    expect(summary()[0].source).toBe("legacy");
    const previous=listStoredMonthlySchedules().find(item=>item.id===original.scheduleId)!;
    const newer=saveStoredMonthlySchedule({siteId:previous.siteId,patternId:previous.patternId,scheduleMonth:month,generatedBy:"admin",
      items:previous.items.map(item=>({...item,employeeCode:item.employeeCode!}))});
    await exportMonthlySchedulePlan({scheduleId:newer.id,outputDir:fixture.exportDir,userDataPath:fixture.userDataPath});
    expect(summary()[0].source).toBe("unknown");
    expect(comparison()).toBeUndefined();
    patch.run(JSON.stringify(detail.intakeReview),detail.id);
    db.prepare("UPDATE performance_files SET directory_type='approved' WHERE id=?").run(detail.id);
    expect(summary()).toMatchObject([{scope:"approved",source:"matched"}]);
    expect(comparison()?.baseline?.scheduleId).toBe(original.scheduleId);
    expect(scheduleExportReceipts(newer.id,true)[0].receipts).toMatchObject([{source:"other"}]);
    expect(scheduleExportReceipts(newer.id,true)[0].receipts![0].comparison).toBeUndefined();
    patch.run("{}",detail.id);
    expect(summary()[0].source).toBe("unknown");
    db.prepare("UPDATE performance_files SET site_name='다른 근무지' WHERE id=?").run(detail.id);
    expect(summary()).toHaveLength(0);
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
  });

  it.each(["sample1","sample2"] as const)("회신 원본과 다른 임시 저장본이 생겨도 근무시간이 바뀌지 않는다 %s",async templateVariant=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir,templateVariant,withHolidayWarning:true});
    const original=listStoredMonthlySchedules().find(item=>item.siteName===fixture.siteName&&item.scheduleMonth===month)!;
    const newer=saveStoredMonthlySchedule({siteId:original.siteId,patternId:original.patternId,scheduleMonth:month,generatedBy:"admin",
      items:original.items.map(item=>({...item,employeeCode:item.employeeCode!,...(item.workDate==="2026-03-01"?{startTime:"09:00"}:{})}))});
    expect(newer.id).not.toBe(original.id);
    const detail=await syncPreparedReturnedSchedule(fixture);
    const row=detail.entries.find(entry=>entry.workDate==="2026-03-01"&&entry.section==="legal-holiday");
    expect(row).toMatchObject({startTime:"06:00",endTime:"18:00",totalWorkMinutes:660});
    expect(detail.intakeReview?.roster?.parsedScheduleId).toBe(original.id);
    expect((await listPerformanceOverview({scheduleMonth:month})).distributionComparisons?.[0].notice).toBeUndefined();
    const approved=await approvePerformanceFile({fileId:detail.id,entryId:row!.id},testAdminSession,{userDataPath:fixture.userDataPath});
    expect(approved).toMatchObject({ok:true});
    const saved=listPerformanceApprovalHistory();
    expect(saved).toHaveLength(1);
    expect(JSON.parse(saved[0].snapshotJson).entry).toMatchObject({startTime:"06:00",totalWorkMinutes:660});
    expect(listApprovedAllowanceCalculationResults()).toMatchObject([{entryId:row!.id,employeeCode:row!.employeeCode}]);
  });
  it("이전 게시본 회신으로 새 저장본의 전달을 확인하지 않는다", async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir,withHolidayWarning:true});
    const [first]=listStoredSchedulePlanExports();
    const previous=listStoredMonthlySchedules().find(item=>item.id===first.scheduleId)!;
    markStoredSchedulePlanExportPublished({exportId:first.id,publishedPath:fixture.exportedPath});
    await syncPreparedReturnedSchedule(fixture);
    const check=async()=>(await inspectMonth(month,fixture)).sites.find(site=>site.name===fixture.siteName)!;
    expect(closeStages(await check())[0].label).toBe("게시 완료");
    const saved=saveStoredMonthlySchedule({siteId:previous.siteId,patternId:previous.patternId,scheduleMonth:month,generatedBy:"admin",
      items:previous.items.map(item=>({...item,employeeCode:item.employeeCode!}))});
    expect((await check()).issues.some(issue=>issue.label==="최근 게시본과 저장본 다름")).toBe(true);
    const revised=await exportMonthlySchedulePlan({scheduleId:saved.id,outputDir:fixture.exportDir,userDataPath:fixture.userDataPath});
    const status=await check();
    expect(status).toMatchObject({scheduleId:saved.id,exported:true,published:false,returned:true});
    expect(closeStages(status)[0].done).toBe(false);
    expect(closeStages(status)[1].label).toBe("다른 버전 회신");
    markStoredSchedulePlanExportPublished({exportId:revised!.id,publishedPath:revised!.outputPath});
    const posted=await check();
    expect(closeStages(posted)[0].done).toBe(true);
    expect(posted.issues.some(issue=>issue.label==="회신 버전 확인")).toBe(true);
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
  });
  it("조회 이후 회신의 원본 표시가 달라지면 같은 근무시각이라도 재확인한다",async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir,withHolidayWarning:true});
    const detail=await syncPreparedReturnedSchedule(fixture);
    const holiday=detail.entries.find(item=>item.section==="legal-holiday")!;
    const book=new ExcelJS.Workbook();
    await book.xlsx.readFile(fixture.filePath);
    book.getWorksheet(SCHEDULE_LAYOUT_METADATA_SHEET_NAME)!.getCell("B1").value="schedule-v1/changed-after-review";
    await book.xlsx.writeFile(fixture.filePath);
    const result=await approvePerformanceFile({fileId:detail.id,entryId:holiday.id},testAdminSession,{userDataPath:fixture.userDataPath});
    expect(result.ok).toBe(false);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
  });
  it("원본 표시가 손상되면 근무표에 의존한 실적을 승인하지 않고 직접 기입한 연장은 구분한다",async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir,withHolidayWarning:true});
    const book=new ExcelJS.Workbook();
    await book.xlsx.readFile(fixture.filePath);
    book.getWorksheet(SCHEDULE_LAYOUT_METADATA_SHEET_NAME)!.getCell("B1").value="schedule-v1/not-the-export";
    await book.xlsx.writeFile(fixture.filePath);
    const detail=await syncPreparedReturnedSchedule(fixture);
    const holiday=detail.entries.find(item=>item.section==="legal-holiday")!;
    expect(holiday.alerts.some(a=>a.severity==="error"&&a.message.includes("배포 당시"))).toBe(true);
    const result=await approvePerformanceFile({fileId:detail.id,entryId:holiday.id,manualHourlyRate:12000},testAdminSession,{userDataPath:fixture.userDataPath});
    expect(result.ok).toBe(false);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
    const extra=detail.entries.find(item=>item.section==="overtime")!;
    expect(extra.totalWorkMinutes).toBe(270);
    expect(extra.alerts.some(a=>a.message.includes("배포 당시"))).toBe(false);
  });
  it("밤샘 근무와 다음 날 같은 사람의 겹침은 양쪽을 표시하고 연속되는 근무는 제외한다", () => {
    const schedule = {
      id: "s", siteId: "site", patternId: "p", generatedBy: "test", generatedAt: "2026-02-20",
      scheduleMonth: month,
      items: [
        {id:"n", employeeId:"1", employeeCode:"01", employeeName:"김가람", workDate:"2026-03-01",
          dutyCode:"N", startTime:"20:00", endTime:"08:00", breakMinutes:60},
        {id:"d", employeeId:"2", employeeCode:"02", employeeName:"이하늘", workDate:"2026-03-02",
          dutyCode:"D", startTime:"07:00", endTime:"16:00", breakMinutes:60}
      ]
    };
    const roster: ReturnedRoster = {
      dates: Array.from({length: 31}, (_, day) => ({ address: "Y" + (12 + day),
        date: month + "-" + String(day + 1).padStart(2, "0") })),
      columns: [{ duty:"N", regular:"AH", changed:"AT" }, { duty:"D", regular:"Z", changed:"AL" }],
      cells: [{ day:0, column:0, regular:"김가람", changed:"" },
        { day:1, column:1, regular:"이하늘", changed:"김가람" }],
      substitutes: []
    };
    const run = () => compareDistributionRows(schedule, roster, [], new Map(), "sample1");
    expect(run().map(row => [row.change, row.duplicate])).toEqual([["same", true], ["replacement", true]]);
    schedule.items[1].startTime = "08:00";
    expect(run().filter(row => row.duplicate)).toHaveLength(0);
    roster.cells[1].changed = "None";
    expect(run()[1]).toMatchObject({change: "cancelled", actual: undefined});
    roster.cells[1].changed = "None_A3";
    const read = (siteName: string, variant?: "sample1"|"sample2") =>
      compareDistributionRows({...schedule,siteName,templateVersionId:"template-schedule-sample1-2026-1"},roster,[],new Map(),variant)[1];
    expect(read("판교NOC","sample2")).toMatchObject({change:"cancelled",actual:undefined});
    expect(read("판교NOC","sample1").actual?.name).toBe("None_A3");
    expect(read("판교NOC").actual?.name).toBe("None_A3");
    expect(read("일반 근무지","sample2").actual?.name).toBe("None_A3");
    roster.cells[1].changed = "None";
    roster.dates[1].date = "2026-03-03";
    expect(run()[1]).toMatchObject({change: "missing", issue: expect.stringContaining("Y13")});
  });

  it.each(["sample1", "sample2"] as const)("승인 이력이 없는 첫 회신도 실물 배포 엑셀과 비교한다 %s", async templateVariant => {
    const fixture = await prepareReturnedScheduleFixture({ rootDir, templateVariant, withHolidayWarning: true });
    const original = readFileSync(fixture.exportedPath);
    const workbook = readFileSync(fixture.filePath);
    const detail = await syncPreparedReturnedSchedule(fixture);
    const snapshot = await listPerformanceOverview({ scheduleMonth: month, section: "overtime" });
    expect(snapshot.groups.flatMap(group => group.rows)).toHaveLength(1);
    const report = snapshot.distributionComparisons?.[0];
    expect(report?.baseline).toMatchObject({ legacy: false, name: fixture.fileName });
    expect(report?.rows.map(row => [row.change, row.actual?.name, row.actual?.minutes])).toEqual([
      ["replacement", fixture.workers.holidayReplacement.name, 660],
      ["replacement", fixture.workers.substituteReplacement.name, templateVariant === "sample1" ? 420 : 660],
      ["added", fixture.workers.overtime.name, 270]
    ]);
    expect(getPerformanceComparison({fileId: detail.id, entryId: detail.entries[0].id})?.approvedRecord).toBeNull();
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
    expect(readFileSync(fixture.exportedPath)).toEqual(original);
    expect(readFileSync(fixture.filePath)).toEqual(workbook);
    expect((await listPerformanceOverview({ scheduleMonth: "2026-04" })).distributionComparisons).toEqual([]);
    expect((await listPerformanceOverview({ scheduleMonth: month, approvalScope: "approved" })).distributionComparisons).toBeUndefined();
  });

  it("일반 근무만 있거나 수당 실적이 없어도 취소와 누락을 구분하고 수정 후 다시 읽는다", async () => {
    const fixture = await prepareReturnedScheduleFixture({ rootDir });
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(fixture.exportedPath);
    const sheet = book.worksheets[0];
    sheet.getCell("Z12").value = "None";
    sheet.getCell("AD13").value = null;
    await book.xlsx.writeFile(fixture.filePath);
    const query = () => listPerformanceOverview({ scheduleMonth: month, forceReparse: true }, fixture);
    const first = await query();
    expect(first.rowCount).toBe(0);
    expect(first.distributionComparisons?.[0].rows.map(row => row.change)).toEqual(["cancelled", "missing"]);
    sheet.getCell("AD13").value = fixture.workers.substituteOriginal.name;
    sheet.getCell("AP13").value = "-";
    await book.xlsx.writeFile(fixture.filePath);
    const second = await query();
    expect(second.distributionComparisons?.[0].rows.map(row => row.change)).toEqual(["cancelled", "same"]);
    expect(second.distributionComparisons?.[0].rows[1].actual?.minutes).toBe(420);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
  });

  it("변경된 원본·다른 근무지·변조한 참조·구판 다중 출력에는 임의로 최신 근무표를 쓰지 않는다", async () => {
    const fixture = await prepareReturnedScheduleFixture({rootDir});
    const detail = await syncPreparedReturnedSchedule(fixture);
    const history = listStoredSchedulePlanExports();
    const original = listStoredMonthlySchedules().find(s => s.id === history[0].scheduleId)!;
    const revised = { ...original, id: "revised", generatedAt: "2099-01-01" };
    const exports = [...history, { ...history[0], scheduleId: revised.id }];
    const run = () => compareDistribution(detail, [revised, original], exports, new Map());
    expect(run().baseline?.legacy).toBe(false);
    expect(compareDistribution(detail, [{...original, items: []}], history, new Map()).baseline).toBeUndefined();
    expect(compareDistribution(detail, [original], [{...history[0], siteName:"다른 현장"}], new Map()).baseline).toBeUndefined();
    detail.intakeReview!.roster!.reference = "tampered";
    expect(run().baseline).toBeUndefined();
    delete detail.intakeReview!.roster!.reference;
    expect(run().notice).toContain("여러 개");
    expect(compareDistribution(detail, [original], history, new Map()).baseline?.legacy).toBe(true);
    expect(compareDistribution(detail, [original], [], new Map()).notice).toContain("출력 이력");
  });

  it("근무일이 빠진 연장은 수당에 포함하지 않고 원본 행과 수정 방법을 표시한다", async () => {
    const fixture = await prepareReturnedScheduleFixture({rootDir});
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(fixture.filePath);
    book.worksheets[0].getCell("BA34").value = null;
    await book.xlsx.writeFile(fixture.filePath);
    const snapshot = await listPerformanceOverview({scheduleMonth: month, forceReparse:true}, fixture);
    expect(snapshot.groups.flatMap(group => group.rows).some(row => row.entry.section === "overtime")).toBe(false);
    const ot = snapshot.distributionComparisons?.[0].rows.filter(row => row.duty === "OT");
    expect(ot).toMatchObject([{source:"연장 34행", change:"missing", actual:{name:fixture.workers.overtime.name},
      issue:expect.stringContaining("근무일과 실제 근무자")}]);
  });
});
