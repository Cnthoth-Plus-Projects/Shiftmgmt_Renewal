import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getStoredAppSettingsSnapshot, saveStoredAppSettings } from "./app-settings-storage-service";
import { listStoredEmployees } from "./employee-storage-service";
import {
  resetMonthlyScheduleStorageForTest,
  saveStoredMonthlySchedule
} from "./monthly-schedule-storage-service";
import { exportMonthlySchedulePlan } from "./schedule-plan-export-service";
import {
  listStoredSchedulePlanExports,
  resetSchedulePlanExportHistoryForTest
} from "./schedule-plan-export-history-service";
import { inspectPublication, publishSchedulePlanExport } from "./schedule-plan-publish-service";
import { listStoredShiftPatterns } from "./shift-pattern-storage-service";
import { listStoredSites } from "./site-storage-service";
import { initializeSqliteStorage, resetSqliteStorageForTest } from "./sqlite-storage-service";

const exportDir = path.resolve(process.cwd(), "artifacts", "tests", "schedule-publish", "exports");
const publishDir = path.resolve(process.cwd(), "artifacts", "tests", "schedule-publish", "approved");

describe("schedule-plan-publish-service", () => {
  afterEach(() => {
    resetMonthlyScheduleStorageForTest();
    resetSchedulePlanExportHistoryForTest();
    resetSqliteStorageForTest();
    rmSync(path.resolve(process.cwd(), "artifacts", "tests", "schedule-publish"), {
      recursive: true,
      force: true
    });
  });

  it("should copy an exported schedule file into a separate publish directory", async () => {
    initializeSqliteStorage({
      dbPath: path.resolve(process.cwd(), "artifacts", "tests", "schedule-plan-publish.test.sqlite")
    });

    const site = listStoredSites().find((item) => item.name === "보라매DC");
    const pattern = listStoredShiftPatterns(site?.id)[0];
    const employee = listStoredEmployees({ siteId: site?.id }).find(
      (item) => item.employeeCode === "EMP-001"
    );
    const schedule = saveStoredMonthlySchedule({
      siteId: site!.id,
      scheduleMonth: "2024-10",
      patternId: pattern!.id,
      generatedBy: "admin",
      items: [
        {
          employeeCode: employee!.employeeCode,
          workDate: "2024-10-27",
          dutyCode: "D",
          startTime: "06:00",
          endTime: "18:00",
          breakMinutes: 60
        }
      ]
    });

    saveStoredAppSettings(
      {
        holidayApiBaseUrl: "https://example.com/holidays",
        pendingDir: path.resolve(process.cwd(), "artifacts", "tests", "schedule-publish", "pending"),
        approvedDir: publishDir,
        scheduleExportDir: exportDir,
        allowanceProposalExportDir: path.resolve(
          process.cwd(),
          "artifacts",
          "tests",
          "schedule-publish",
          "allowance",
          "proposal"
        ),
        allowanceAttachment1ExportDir: path.resolve(
          process.cwd(),
          "artifacts",
          "tests",
          "schedule-publish",
          "allowance",
          "attachment1"
        ),
        allowanceAttachment2ExportDir: path.resolve(
          process.cwd(),
          "artifacts",
          "tests",
          "schedule-publish",
          "allowance",
          "attachment2"
        ),
        databaseBackupDir: path.resolve(
          process.cwd(),
          "artifacts",
          "tests",
          "schedule-publish",
          "backups"
        ),
        databaseBackupSchedule: "daily",
        databaseBackupTime: "02:00",
        migrationFilePath: ""
      },
      {
        userDataPath: process.cwd()
      }
    );

    const exported = await exportMonthlySchedulePlan({
      scheduleId: schedule.id,
      userDataPath: process.cwd()
    });
    const invalid=path.join(exported!.outputPath,"하위폴더");
    const original=readFileSync(exported!.outputPath);
    const settings=getStoredAppSettingsSnapshot({userDataPath:process.cwd()});
    const inspect=()=>inspectPublication(exported!.id,publishDir,settings).checks.find(c=>c.key==="folder");
    expect(inspect()?.blocked).toBe(false);
    const other=await exportMonthlySchedulePlan({scheduleId:saveStoredMonthlySchedule({
      siteId:site!.id,patternId:pattern!.id,scheduleMonth:"2024-08",generatedBy:"admin",
      items:schedule.items.map(i=>({...i,workDate:"2024-08-27"}))
    }).id,userDataPath:process.cwd(),outputDir:exportDir});
    for (const bytes of [readFileSync(other!.outputPath),Buffer.from("broken"),Buffer.alloc(0)]) {
      writeFileSync(exported!.outputPath,bytes);
      expect(inspect()).toMatchObject({blocked:true,regenerate:true});
      expect(()=>publishSchedulePlanExport({exportId:exported!.id,userDataPath:process.cwd(),outputDir:publishDir})).toThrow("엑셀");
      expect(existsSync(path.join(publishDir,exported!.outputFileName))).toBe(false);
      expect(listStoredSchedulePlanExports(schedule.id)[0].publishStatus).toBe("draft");
    }
    writeFileSync(exported!.outputPath,original);
    expect(()=>publishSchedulePlanExport({exportId:exported!.id,userDataPath:process.cwd(),outputDir:invalid})).toThrow("게시 폴더");
    expect(listStoredSchedulePlanExports(schedule.id)[0]?.publishStatus).not.toBe("published");
    const published = publishSchedulePlanExport({
      exportId: exported!.id,
      userDataPath: process.cwd()
    });

    expect(published?.publishStatus).toBe("published");
    expect(published?.publishedPath).toBeTruthy();
    expect(published?.templateVersionLabel).toBe("근무표 양식 1");
    expect(existsSync(published!.publishedPath!)).toBe(true);
    expect(listStoredSchedulePlanExports(schedule.id)[0]?.publishStatus).toBe("published");
    expect(readFileSync(published!.publishedPath!).equals(original)).toBe(true);
    expect(path.dirname(exported!.outputPath)).toBe(path.resolve(exportDir, "2024년", "10월"));
    expect(path.dirname(published!.publishedPath!)).toBe(path.resolve(exportDir, "배포"));
    expect(existsSync(path.join(publishDir, exported!.outputFileName))).toBe(false);
  });

  it("publishes against the last posted adjacent roster including a repost, not a newer draft",async()=>{
    const userDataPath=path.dirname(publishDir);
    initializeSqliteStorage({dbPath:path.join(userDataPath,"boundary.sqlite")});
    const site=listStoredSites().find(s=>s.name==="보라매DC")!;
    const pattern=listStoredShiftPatterns(site.id)[0];
    const employee=listStoredEmployees({siteId:site.id}).find(e=>e.employeeCode==="EMP-001")!;
    const make=async (date:string,start:string,end:string)=>{
      const saved=saveStoredMonthlySchedule({siteId:site.id,patternId:pattern.id,generatedBy:"admin",scheduleMonth:date.slice(0,7),
        items:[{employeeCode:employee.employeeCode,workDate:date,dutyCode:start==="19:00"?"N":"D",startTime:start,endTime:end,breakMinutes:60}]});
      const file=await exportMonthlySchedulePlan({scheduleId:saved.id,outputDir:exportDir,userDataPath});
      return {exportId:file!.id,outputDir:publishDir,userDataPath};
    };
    const early=await make("2024-10-31","19:00","09:00");
    expect(publishSchedulePlanExport(early)?.publishedAt).toBeTruthy();
    const revised=await make("2024-10-31","08:00","17:00");
    const next=await make("2024-11-01","08:00","18:00");
    expect(()=>publishSchedulePlanExport(next)).toThrow("60분 겹칩니다");
    expect(publishSchedulePlanExport(revised)?.publishStatus).toBe("published");
    const settings=getStoredAppSettingsSnapshot({userDataPath});
    const overlap=()=>inspectPublication(next.exportId,publishDir,settings).checks.find(c=>c.key==="overlap")!;
    expect(overlap().blocked).toBe(false);
    // Repost is blocked in the reverse direction too when the next roster is already saved.
    expect(()=>publishSchedulePlanExport(early)).toThrow("60분 겹칩니다");
    expect(publishSchedulePlanExport(next)?.publishStatus).toBe("published");
  },30000);

  it("같은 달 다른 근무지의 최근 게시본만 대조하고 중복 게시를 막는다",async()=>{
    const userDataPath=path.dirname(publishDir);
    initializeSqliteStorage({dbPath:path.join(userDataPath,"cross-site.sqlite")});
    const sites=listStoredSites();
    const base=sites.find(site=>site.name==="보라매DC")!;
    const other=sites.find(site=>site.name==="동탄센터")!;
    const employee=listStoredEmployees({siteId:base.id}).find(e=>e.employeeCode==="EMP-001")!;
    const make=async (siteId:string,date:string,start:string,end:string)=>{
      const saved=saveStoredMonthlySchedule({siteId,patternId:listStoredShiftPatterns(siteId)[0].id,generatedBy:"admin",
        scheduleMonth:date.slice(0,7),items:[{employeeCode:employee.employeeCode,workDate:date,
          dutyCode:start==="20:00"?"N":"D",startTime:start,endTime:end,breakMinutes:60}]});
      const file=await exportMonthlySchedulePlan({scheduleId:saved.id,outputDir:exportDir,userDataPath});
      return {exportId:file!.id,outputDir:publishDir,userDataPath};
    };
    const first=await make(other.id,"2024-10-15","20:00","09:00");
    const day=await make(base.id,"2024-10-16","08:00","17:00");
    const settings=getStoredAppSettingsSnapshot({userDataPath});
    const check=()=>inspectPublication(day.exportId,publishDir,settings).checks.find(item=>item.key==="overlap")!;
    expect(check().blocked).toBe(false);
    expect(publishSchedulePlanExport(first)?.publishedAt).toBeTruthy();
    const revision=await make(other.id,"2024-10-15","08:00","17:00");
    expect(check().blocked).toBe(true);
    expect(()=>publishSchedulePlanExport(day)).toThrow("60분 겹칩니다");
    expect(listStoredSchedulePlanExports().find(item=>item.id===day.exportId)?.publishStatus).toBe("draft");
    expect(publishSchedulePlanExport(revision)?.publishedAt).toBeTruthy();
    expect(check().blocked).toBe(false);
    expect(publishSchedulePlanExport(day)?.publishedAt).toBeTruthy();
  },30000);

  it("should avoid overwriting an existing file in the approved directory", async () => {
    initializeSqliteStorage({
      dbPath: path.resolve(process.cwd(), "artifacts", "tests", "schedule-plan-publish.test.sqlite")
    });

    const site = listStoredSites().find((item) => item.name === "보라매DC");
    const pattern = listStoredShiftPatterns(site?.id)[0];
    const employee = listStoredEmployees({ siteId: site?.id }).find(
      (item) => item.employeeCode === "EMP-001"
    );
    const schedule = saveStoredMonthlySchedule({
      siteId: site!.id,
      scheduleMonth: "2024-10",
      patternId: pattern!.id,
      generatedBy: "admin",
      items: [
        {
          employeeCode: employee!.employeeCode,
          workDate: "2024-10-27",
          dutyCode: "D",
          startTime: "06:00",
          endTime: "18:00",
          breakMinutes: 60
        }
      ]
    });

    const exported = await exportMonthlySchedulePlan({
      scheduleId: schedule.id,
      userDataPath: process.cwd(),
      outputDir: exportDir
    });

    const existingTargetPath = path.resolve(publishDir, exported!.outputFileName);
    mkdirSync(publishDir, { recursive: true });
    closeSync(openSync(existingTargetPath, "w"));

    const published = publishSchedulePlanExport({
      exportId: exported!.id,
      userDataPath: process.cwd(),
      outputDir: publishDir
    });

    expect(published?.publishedPath).not.toBe(existingTargetPath);
    expect(published?.publishedPath?.includes("_dup01")).toBe(true);
    const reposted = publishSchedulePlanExport({exportId: exported!.id, userDataPath: process.cwd(), outputDir: publishDir});
    expect(reposted?.publishedPath).toContain("_dup02");
    expect(reposted?.id).not.toBe(published!.id);
    const history = listStoredSchedulePlanExports(schedule.id);
    expect(history).toHaveLength(2);
    expect(history).toContainEqual(published);
    expect(history).toContainEqual(reposted);
    expect(reposted?.exportedAt).toBe(published?.exportedAt);
    expect(readFileSync(reposted!.publishedPath!)).toEqual(readFileSync(published!.publishedPath!));
    expect(existsSync(existingTargetPath)).toBe(true);
    expect(existsSync(published!.publishedPath!)).toBe(true);
  });
});
