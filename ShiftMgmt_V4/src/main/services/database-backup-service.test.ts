import crypto from "node:crypto";
import { blankStep } from "../../shared/domain/schedule-simulation";
import { readGuide, saveGuide } from "./guide-service";
import { saveScenario, scenarios } from "./schedule-simulation-service";
import { captureWorkspace, parseWorkspace, replaceWithWorkspace } from "./workspace-backup";
import { writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

let mockPublishFailure: Error | null = null;
let mockWriteFailure: Error | null = null;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (oldPath: string, newPath: string) => {
      if (mockPublishFailure) {
        throw mockPublishFailure;
      }
      return actual.rename(oldPath, newPath);
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2]
    ) => {
      if (mockWriteFailure) {
        throw mockWriteFailure;
      }
      return actual.writeFile(file, data, options);
    }
  };
});

import type { JsonDatabaseBackupSummary } from "../../shared/bridge/contracts";
import { getStoredAppSettingsSnapshot, saveStoredAppSettings } from "./app-settings-storage-service";
import { runDatabaseBackupNow } from "./database-backup-service";
import { checkDatabaseMigrationRequirements, previewDatabaseMigrationUpdate, runDatabaseMigrationUpdate } from "./database-migration-service";
import { getSqliteDatabase, initializeSqliteStorage, resetSqliteStorageForTest } from "./sqlite-storage-service";

const testRoot = path.resolve(process.cwd(), "artifacts", "tests", "database-backup");
const dataDir = path.resolve(testRoot, "data");
const dbPath = path.resolve(dataDir, "database-backup.test.sqlite");
const userDataPath = path.resolve(testRoot, "user-data");
const env = {
  DATA_DIR: dataDir
};

describe("database-backup-service", () => {
  afterEach(() => {
    mockPublishFailure = null;
    mockWriteFailure = null;
    resetSqliteStorageForTest();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it("MIG-03: fresh settings-free backup and automatic pre-restore backup can both actually restore", async () => {
    const context = { userDataPath, env };
    initializeSqliteStorage(context);
    const before = getStoredAppSettingsSnapshot(context);
    const first = await runDatabaseBackupNow(context);
    const bytes = readFileSync(first.jsonBackupPath);
    expect(getSqliteDatabase()!.prepare("SELECT COUNT(*) AS n FROM app_setting_entries").get()).toMatchObject({ n: 0 });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: first.jsonBackupPath }).isReady).toBe(true);
    const preview = previewDatabaseMigrationUpdate({ ...context, backupFilePath: first.jsonBackupPath });
    const restored = await runDatabaseMigrationUpdate({ ...context, backupFilePath: first.jsonBackupPath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" });
    expect(getStoredAppSettingsSnapshot(context)).toMatchObject({
      scheduleConsecutiveNightLimit: before.scheduleConsecutiveNightLimit,
      scheduleMinimumRestMinutes: before.scheduleMinimumRestMinutes,
      scheduleRequireWeeklyHoliday: before.scheduleRequireWeeklyHoliday,
      scheduleWeeklyMaxMinutes: before.scheduleWeeklyMaxMinutes,
      substituteAllowancePolicyEffectiveFrom: before.substituteAllowancePolicyEffectiveFrom,
      changedSlotPriorityEffectiveFrom: before.changedSlotPriorityEffectiveFrom
    });
    const automatic = restored.backupBeforeRestore.jsonBackupPath;
    expect(checkDatabaseMigrationRequirements({ backupFilePath: automatic }).isReady).toBe(true);
    const recovery = previewDatabaseMigrationUpdate({ ...context, backupFilePath: automatic });
    await runDatabaseMigrationUpdate({ ...context, backupFilePath: automatic, backupSha256: recovery.backupSha256, previewToken: recovery.previewToken, confirmationText: "교체" });
    expect(readFileSync(first.jsonBackupPath).equals(bytes)).toBe(true);
    expect(getSqliteDatabase()!.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
  });

  it("recovers edited guides with history and sim slots; stale preview and legacy backups preserve newer work",async()=>{
    const ctx={userDataPath,env};
    initializeSqliteStorage(ctx);
    const edit=(version:number, title:string)=>saveGuide(userDataPath,{note:"수정",version,doc:{
      id:"home",font:"Pretendard",size:16,title,chapters:[{key:"a",label:"안내",body:[title]}]
    }},"관리자");
    edit(0,"첫 안내");edit(1,"개정 안내");
    const request={site:"site",month:"2026-03",source:"1".repeat(64),workers:["a"]};
    const entry={name:"첫 안",steps:[blankStep("2026-03-03","a")],minimum:{D:1},savedAt:""};
    saveScenario(userDataPath,{...request,slot:2,revision:0,entry});
    const original=await runDatabaseBackupNow({...ctx,purpose:"logout"});
    const raw=JSON.parse(readFileSync(original.jsonBackupPath,"utf8"));
    expect(raw.workspace.documents).toHaveLength(2);
    const preview=(backupFilePath:string)=>previewDatabaseMigrationUpdate({...ctx,backupFilePath});
    const apply=(p:ReturnType<typeof preview>)=>runDatabaseMigrationUpdate({...ctx,backupFilePath:p.backupFilePath,
      previewToken:p.previewToken,backupSha256:p.backupSha256,confirmationText:"교체"});
    const stale=preview(original.jsonBackupPath);
    expect(stale.warningMessages.join(" ")).toContain("가이드 1권");
    edit(2,"수정 중");
    await expect(apply(stale)).rejects.toThrow("미리보기 이후 가이드");
    saveScenario(userDataPath,{...request,slot:2,revision:1,entry:{...entry,name:"새 안"}});
    const result=await apply(preview(original.jsonBackupPath));
    expect(readGuide(userDataPath,"home",undefined,true).history.map(r=>r.title)).toEqual(["개정 안내","첫 안내"]);
    expect(scenarios(userDataPath,request).entries[2].name).toBe("첫 안");
    await apply(preview(result.backupBeforeRestore.jsonBackupPath));
    expect(readGuide(userDataPath,"home").current?.title).toBe("수정 중");
    expect(scenarios(userDataPath,request).entries[2].name).toBe("새 안");
    const legacy=path.join(testRoot,"legacy.json");
    delete raw.workspace;
    writeFileSync(legacy,JSON.stringify(raw));
    await apply(preview(legacy));
    expect(readGuide(userDataPath,"home").current?.title).toBe("수정 중");
    expect(scenarios(userDataPath,request).entries[2].name).toBe("새 안");
  });

  it("rejects tampered documents and unsafe names, and restores the old files on DB rename failure",async()=>{
    initializeSqliteStorage({userDataPath,env,dbPath});
    const input={site:"s",month:"2026-03",source:"a".repeat(64),workers:["A"]};
    const entry={name:"비교안",steps:[blankStep("2026-03-03","A")],minimum:{D:1},savedAt:""};
    saveScenario(userDataPath,{...input,revision:0,slot:0,entry});
    const original=captureWorkspace(userDataPath);
    const file=original.documents[0];
    const bad=(patch:object)=>parseWorkspace({version:1,documents:[{...file,...patch}]});
    expect(()=>bad({id:"../other"})).toThrow();
    expect(()=>bad({kind:"backups"})).toThrow();
    expect(()=>bad({text:"{}"})).toThrow();
    expect(()=>bad({text:"{}",sha256:crypto.createHash("sha256").update("{}").digest("hex")})).toThrow();
    expect(()=>parseWorkspace({version:1,documents:[file,file]})).toThrow();
    saveScenario(userDataPath,{...input,revision:1,slot:0,entry:{...entry,name:"기존 안"}});
    const tmp=path.join(testRoot,"candidate");
    writeFileSync(tmp,readFileSync(dbPath));
    expect(()=>replaceWithWorkspace(userDataPath,dbPath,tmp,original,()=>{
      expect(scenarios(userDataPath,input).entries[0].name).toBe("비교안");
      throw Error("실패 시험");
    })).toThrow("실패 시험");
    expect(scenarios(userDataPath,input).entries[0].name).toBe("기존 안");
  });

  it("MIG-03: snapshot fills only missing business defaults without persisting or overwriting stored rules", async () => {
    const context = { userDataPath, env };
    initializeSqliteStorage(context);
    const database = getSqliteDatabase()!;
    database.prepare("INSERT INTO app_setting_entries (setting_key,value,updated_at) VALUES (?,?,?)").run("schedule_weekly_max_minutes", "2340", "2026-01-01T00:00:00.000Z");
    const before = database.prepare("SELECT * FROM app_setting_entries").all();
    const result = await runDatabaseBackupNow(context);
    const parsed = JSON.parse(readFileSync(result.jsonBackupPath, "utf8"));
    const rules = parsed.tables.app_setting_entries as Array<{ setting_key: string; value: string; updated_at: string }>;
    expect(rules).toHaveLength(6);
    expect(rules.find(row => row.setting_key === "schedule_weekly_max_minutes")).toEqual(before[0]);
    expect(database.prepare("SELECT * FROM app_setting_entries").all()).toEqual(before);
    expect(checkDatabaseMigrationRequirements({ backupFilePath: result.jsonBackupPath }).isReady).toBe(true);
  });

  it("should write a single JSON backup file with 43 tables, row count, and verified SHA-256 (J1, N8)", async () => {
    initializeSqliteStorage({ dbPath, env });

    saveStoredAppSettings(
      {
        holidayApiBaseUrl: "https://example.com/holidays",
        pendingDir: path.resolve(testRoot, "pending"),
        approvedDir: path.resolve(testRoot, "approved"),
        scheduleExportDir: path.resolve(testRoot, "exports"),
        allowanceProposalExportDir: path.resolve(testRoot, "allowance", "proposal"),
        allowanceAttachment1ExportDir: path.resolve(testRoot, "allowance", "attachment1"),
        allowanceAttachment2ExportDir: path.resolve(testRoot, "allowance", "attachment2"),
        databaseBackupDir: path.resolve(testRoot, "backups"),
        databaseBackupSchedule: "daily",
        databaseBackupTime: "02:00",
        migrationFilePath: ""
      },
      { userDataPath, env }
    );

    const result = await runDatabaseBackupNow({ userDataPath, env });

    // 1. JSON backup file exists
    expect(existsSync(result.jsonBackupPath)).toBe(true);

    // 2. Real file SHA-256 matches returned backupSha256
    const fileBytes = readFileSync(result.jsonBackupPath);
    const computedSha = crypto.createHash("sha256").update(fileBytes).digest("hex");
    expect(result.backupSha256).toBe(computedSha);

    // 3. Schema version and table count
    expect(result.schemaVersion).toBe("3");
    expect(result.tableCount).toBe(43);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.warningMessages).toHaveLength(0);

    // 4. Verify JSON content structure
    const parsed = JSON.parse(fileBytes.toString("utf8")) as {
      schemaVersion: number;
      createdAt: string;
      tables: Record<string, unknown[]>;
    };
    expect(parsed.schemaVersion).toBe(3);
    expect(Object.keys(parsed.tables)).toHaveLength(43);
    expect(Array.isArray(parsed.tables.app_setting_entries)).toBe(true);

    // 5. Excel and Access directories/files are NOT created (N8)
    const backupDir = path.resolve(testRoot, "backups");
    expect(existsSync(path.resolve(backupDir, "excel"))).toBe(false);
    expect(existsSync(path.resolve(backupDir, "access"))).toBe(false);
  });

  it("should generate distinct filenames without overwriting when executed multiple times in the same second (J1, N8)", async () => {
    initializeSqliteStorage({ dbPath, env });

    saveStoredAppSettings(
      {
        holidayApiBaseUrl: "https://example.com/holidays",
        pendingDir: path.resolve(testRoot, "pending"),
        approvedDir: path.resolve(testRoot, "approved"),
        scheduleExportDir: path.resolve(testRoot, "exports"),
        allowanceProposalExportDir: path.resolve(testRoot, "allowance", "proposal"),
        allowanceAttachment1ExportDir: path.resolve(testRoot, "allowance", "attachment1"),
        allowanceAttachment2ExportDir: path.resolve(testRoot, "allowance", "attachment2"),
        databaseBackupDir: path.resolve(testRoot, "backups"),
        databaseBackupSchedule: "daily",
        databaseBackupTime: "02:00",
        migrationFilePath: ""
      },
      { userDataPath, env }
    );

    const firstResult = await runDatabaseBackupNow({ userDataPath, env });
    const secondResult = await runDatabaseBackupNow({ userDataPath, env });

    expect(firstResult.jsonBackupPath).not.toBe(secondResult.jsonBackupPath);
    expect(existsSync(firstResult.jsonBackupPath)).toBe(true);
    expect(existsSync(secondResult.jsonBackupPath)).toBe(true);

    const jsonDir = path.resolve(testRoot, "backups", "json");
    const jsonFiles = readdirSync(jsonDir).filter((name) => name.endsWith(".json"));
    expect(jsonFiles.length).toBe(2);

    // No leftover temporary files (.tmp*)
    const tempFiles = readdirSync(jsonDir).filter((name) => name.startsWith(".tmp"));
    expect(tempFiles).toHaveLength(0);
  });

  it("should handle concurrent backups in the same second with Promise.allSettled without EPERM or collision (C04, J1, N8)", async () => {
    initializeSqliteStorage({ dbPath, env });

    saveStoredAppSettings(
      {
        holidayApiBaseUrl: "https://example.com/holidays",
        pendingDir: path.resolve(testRoot, "pending"),
        approvedDir: path.resolve(testRoot, "approved"),
        scheduleExportDir: path.resolve(testRoot, "exports"),
        allowanceProposalExportDir: path.resolve(testRoot, "allowance", "proposal"),
        allowanceAttachment1ExportDir: path.resolve(testRoot, "allowance", "attachment1"),
        allowanceAttachment2ExportDir: path.resolve(testRoot, "allowance", "attachment2"),
        databaseBackupDir: path.resolve(testRoot, "backups"),
        databaseBackupSchedule: "daily",
        databaseBackupTime: "02:00",
        migrationFilePath: ""
      },
      { userDataPath, env }
    );

    const settledResults = await Promise.allSettled([
      runDatabaseBackupNow({ userDataPath, env }),
      runDatabaseBackupNow({ userDataPath, env })
    ]);

    expect(settledResults[0].status).toBe("fulfilled");
    expect(settledResults[1].status).toBe("fulfilled");

    const first = (settledResults[0] as PromiseFulfilledResult<JsonDatabaseBackupSummary>).value;
    const second = (settledResults[1] as PromiseFulfilledResult<JsonDatabaseBackupSummary>).value;

    expect(first.jsonBackupPath).not.toBe(second.jsonBackupPath);
    expect(existsSync(first.jsonBackupPath)).toBe(true);
    expect(existsSync(second.jsonBackupPath)).toBe(true);

    const firstBytes = readFileSync(first.jsonBackupPath);
    const secondBytes = readFileSync(second.jsonBackupPath);
    const firstComputedSha = crypto.createHash("sha256").update(firstBytes).digest("hex");
    const secondComputedSha = crypto.createHash("sha256").update(secondBytes).digest("hex");

    expect(first.backupSha256).toBe(firstComputedSha);
    expect(second.backupSha256).toBe(secondComputedSha);

    const firstParsed = JSON.parse(firstBytes.toString("utf8"));
    const secondParsed = JSON.parse(secondBytes.toString("utf8"));

    expect(firstParsed.schemaVersion).toBe(3);
    expect(secondParsed.schemaVersion).toBe(3);
    expect(Object.keys(firstParsed.tables)).toHaveLength(43);
    expect(Object.keys(secondParsed.tables)).toHaveLength(43);
    expect(first.rowCount).toBe(second.rowCount);

    const jsonDir = path.resolve(testRoot, "backups", "json");
    const tempFiles = readdirSync(jsonDir).filter((name) => name.startsWith(".tmp"));
    expect(tempFiles).toHaveLength(0);
  });

  it("C04: should preserve existing completed backup and leave zero temporary files when subsequent backup fails during write or publish", async () => {
    initializeSqliteStorage({ dbPath, env });

    saveStoredAppSettings(
      {
        holidayApiBaseUrl: "https://example.com/holidays",
        pendingDir: path.resolve(testRoot, "pending"),
        approvedDir: path.resolve(testRoot, "approved"),
        scheduleExportDir: path.resolve(testRoot, "exports"),
        allowanceProposalExportDir: path.resolve(testRoot, "allowance", "proposal"),
        allowanceAttachment1ExportDir: path.resolve(testRoot, "allowance", "attachment1"),
        allowanceAttachment2ExportDir: path.resolve(testRoot, "allowance", "attachment2"),
        databaseBackupDir: path.resolve(testRoot, "backups"),
        databaseBackupSchedule: "daily",
        databaseBackupTime: "02:00",
        migrationFilePath: ""
      },
      { userDataPath, env }
    );

    // 1. Initial successful backup
    const initialResult = await runDatabaseBackupNow({ userDataPath, env });
    expect(existsSync(initialResult.jsonBackupPath)).toBe(true);

    const initialBytes = readFileSync(initialResult.jsonBackupPath);
    const initialSha = crypto.createHash("sha256").update(initialBytes).digest("hex");
    expect(initialResult.backupSha256).toBe(initialSha);

    const jsonDir = path.resolve(testRoot, "backups", "json");

    // 2. Failure injection during publish (rename failure)
    mockPublishFailure = new Error("Injected publish/rename failure");

    await expect(runDatabaseBackupNow({ userDataPath, env })).rejects.toThrow("Injected publish/rename failure");
    mockPublishFailure = null;

    // Verify existing completed backup is untouched (bytes and SHA-256 identical)
    expect(existsSync(initialResult.jsonBackupPath)).toBe(true);
    const currentBytesAfterRenameFail = readFileSync(initialResult.jsonBackupPath);
    expect(currentBytesAfterRenameFail).toEqual(initialBytes);
    const currentShaAfterRenameFail = crypto.createHash("sha256").update(currentBytesAfterRenameFail).digest("hex");
    expect(currentShaAfterRenameFail).toBe(initialSha);

    // Verify zero temporary files left (.tmp*) and only 1 file in directory
    const tempFilesAfterRename = readdirSync(jsonDir).filter((name) => name.startsWith(".tmp"));
    expect(tempFilesAfterRename).toHaveLength(0);
    expect(readdirSync(jsonDir)).toEqual([path.basename(initialResult.jsonBackupPath)]);

    // 3. Failure injection during write (writeFile failure)
    mockWriteFailure = new Error("Injected disk write failure");

    await expect(runDatabaseBackupNow({ userDataPath, env })).rejects.toThrow("Injected disk write failure");
    mockWriteFailure = null;

    // Verify existing completed backup is still untouched
    const currentBytesAfterWriteFail = readFileSync(initialResult.jsonBackupPath);
    expect(currentBytesAfterWriteFail).toEqual(initialBytes);
    const currentShaAfterWriteFail = crypto.createHash("sha256").update(currentBytesAfterWriteFail).digest("hex");
    expect(currentShaAfterWriteFail).toBe(initialSha);

    // Verify zero temporary files left and only 1 file in directory
    const tempFilesAfterWrite = readdirSync(jsonDir).filter((name) => name.startsWith(".tmp"));
    expect(tempFilesAfterWrite).toHaveLength(0);
    expect(readdirSync(jsonDir)).toEqual([path.basename(initialResult.jsonBackupPath)]);
  });
});
