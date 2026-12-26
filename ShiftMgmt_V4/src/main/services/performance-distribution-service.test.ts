import path from "node:path";
import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { listPerformanceOverview, getPerformanceComparison } from "./performance-management-service";
import { listPerformanceApprovalHistory } from "./performance-approval-service";
import { prepareReturnedScheduleFixture, resetPreparedReturnedScheduleRoot, syncPreparedReturnedSchedule } from "./performance-test-helpers";
import { resetSqliteStorageForTest } from "./sqlite-storage-service";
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
