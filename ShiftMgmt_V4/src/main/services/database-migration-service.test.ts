import { createHash } from "node:crypto";
import { initializePolicyHistory } from "./policy-history-service";
import { listStoredShiftPatterns } from "./shift-pattern-storage-service";
import { prepareReturnedScheduleFixture, syncPreparedReturnedSchedule, testAdminSession } from "./performance-test-helpers";
import { approvePerformanceFile } from "./performance-approval-flow-service";
import { createPerformanceApprovalRecord, getLatestPerformanceApprovalByLogicalKey, resetPerformanceApprovalStateForTest } from "./performance-approval-service";
import { resolvePerformanceEntryApprovalState } from "./performance-approval-resolution-service";
import { getStoredPerformanceFileDetail, resetPerformanceFileStorageForTest } from "./performance-file-storage-service";
import { applyPerformanceFileWatchEventToStorage, syncPendingPerformanceFilesToStorage } from "./performance-file-intake-service";
import { listStoredPatternPresets, saveStoredPatternPreset, deleteStoredPatternPreset } from "./pattern-preset-storage-service";
import { create4Team3ShiftTemplate } from "../../web/screens/sites-pattern-model";
import { makePatternPreset } from "../../web/screens/sites-team-pattern";
import crypto from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";
import * as databaseBackupService from "./database-backup-service";

import { getStoredAppSettingsSnapshot, saveStoredAppSettings } from "./app-settings-storage-service";
import { runDatabaseBackupNow } from "./database-backup-service";
import { listStoredEmployees, resetEmployeeStorageForTest, saveStoredEmployee } from "./employee-storage-service";
import { listStoredEmployeeWageRates, saveStoredEmployeeWageRate } from "./employee-history-service";
import { listStoredSiteNameOptions, saveStoredSiteNameOption } from "./operations-storage-service";
import {
  checkDatabaseMigrationRequirements,
  computeDatabaseContentFingerprint,
  previewDatabaseMigrationUpdate,
  runDatabaseMigrationUpdate
} from "./database-migration-service";
import { LEGACY_IDENTITY_SETTING_KEY } from "../../shared/domain/legacy-identity";
import {
  listLegacyIdentities,
  prepareLegacyIdentityBackup,
  resolveLegacyIdentity
} from "./legacy-identity-service";
import {
  closeSqliteStorage,
  getSqliteDatabase,
  initializeSqliteStorage,
  resetSqliteStorageForTest
} from "./sqlite-storage-service";

const testRoot = path.resolve(process.cwd(), "artifacts", "tests", "database-migration");
const userDataPath = path.resolve(testRoot, "user-data");
const dataDir = path.resolve(testRoot, "data");
const dbPath = path.resolve(dataDir, "shiftmgmt.sqlite");
const env = {
  DATA_DIR: dataDir
};

const setupTestEnvironment = () => {
  mkdirSync(testRoot, { recursive: true });
  initializeSqliteStorage({
    dbPath,
    userDataPath,
    env
  });

  saveStoredAppSettings(
    {
      holidayApiBaseUrl: "https://example.com/holidays",
      pendingDir: path.resolve(dataDir, "pending"),
      approvedDir: path.resolve(dataDir, "approved"),
      scheduleExportDir: path.resolve(dataDir, "exports"),
      allowanceProposalExportDir: path.resolve(dataDir, "allowance", "proposal"),
      allowanceAttachment1ExportDir: path.resolve(dataDir, "allowance", "attachment1"),
      allowanceAttachment2ExportDir: path.resolve(dataDir, "allowance", "attachment2"),
      databaseBackupDir: path.resolve(dataDir, "backups"),
      databaseBackupSchedule: "daily",
      databaseBackupTime: "02:00",
      migrationFilePath: ""
    },
    {
      userDataPath,
      env
    }
  );
};

const createBaselineBackupFile = async (
  filename: string,
  modifier?: (tables: Record<string, unknown[]>, parsed?: Record<string, unknown>) => void
): Promise<{ filePath: string; sha256: string }> => {
  setupTestEnvironment();
  const backupSummary = await runDatabaseBackupNow({ userDataPath, env });
  const raw = readFileSync(backupSummary.jsonBackupPath, "utf8");
  const parsed = JSON.parse(raw) as {
    schemaVersion: number;
    sourceType: string;
    generatedAt: string;
    tableCount: number;
    rowCount: number;
    tables: Record<string, unknown[]>;
  };

  if (modifier) {
    modifier(parsed.tables, parsed);
    let totalRows = 0;
    for (const rows of Object.values(parsed.tables)) {
      if (Array.isArray(rows)) totalRows += rows.length;
    }
    parsed.rowCount = totalRows;
  }

  const filePath = path.resolve(testRoot, filename);
  const updatedBuffer = Buffer.from(JSON.stringify(parsed, null, 2), "utf8");
  writeFileSync(filePath, updatedBuffer);
  const sha256 = crypto.createHash("sha256").update(updatedBuffer).digest("hex");
  return { filePath, sha256 };
};

const createNativeLegacyV1Backup = (filename: string, modifier?: (tables: Record<string, unknown[]>) => void) =>
  createBaselineBackupFile(filename, (tables, parsed) => {
    parsed!.schemaVersion = 1;
    for (const table of ["policy_revisions", "policy_events", "performance_return_history", "shift_pattern_duty_types"]) delete tables[table];
    for (const [table, column] of [["employees", "email"], ["shift_patterns", "holiday_policy_json"], ["performance_files", "policy_context_fingerprint"], ["performance_entries", "policy_snapshot_json"]]) {
      for (const row of tables[table] as Array<Record<string, unknown>>) delete row[column];
    }
    modifier?.(tables);
  });

const createValidPerformanceFile = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "file-1",
  file_name: "test.xlsx",
  file_path: "C:\\test\\test.xlsx",
  directory_type: "approved",
  template_kind: "schedule-plan",
  template_variant: "default",
  sheet_name: "Sheet1",
  row_count: 5,
  column_count: 10,
  file_size: 5,
  modified_time_ms: 1000,
  duplicate_key: "dup-1",
  received_at: "2026-03-01T00:00:00.000Z",
  schedule_month: "2024-08",
  site_name: "SK증권",
  schedule_key: "sk",
  entry_count: 1,
  approved_entry_count: 1,
  warning_count: 0,
  is_effective: 1,
  completed_at: "2026-03-01T00:00:00.000Z",
  status: "approved",
  error_message: null,
  preview_json: JSON.stringify([{ 근무지: "SK증권", 직원명: "홍길동1", 근무날짜: "2024-08-15" }]),
  reparse_marker_snapshot_json: null,
  policy_context_fingerprint: null,
  ...overrides
});

const createValidPerformanceEntry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "entry-nocode",
  performance_file_id: "file-1",
  logical_key: "key-1",
  employee_code: "",
  employee_name: "홍길동1",
  employee_rank: "사원",
  work_date: "2024-08-15",
  work_hours: 8,
  schedule_month: "2024-08",
  schedule_key: "sk",
  site_name: "SK증권",
  work_type: "holiday",
  section: "legal-holiday",
  duty_code: "D",
  start_time: "09:00",
  end_time: "18:00",
  break_minutes: 0,
  total_work_minutes: 480,
  base_work_minutes: 480,
  overtime_minutes: 0,
  night_minutes: 0,
  department: "보안팀",
  category: "일반",
  reason_text: null,
  evidence_text: null,
  source_signature: "sig-1",
  source_row_number: 1,
  sort_order: 1,
  team_label: "A",
  alert_json: "[]",
  hourly_rate: 10000,
  note: null,
  is_pool_worker: 0,
  substitute_work_type: null,
  target_work_type: null,
  substitute_allowance_eligible: 1,
  substitute_allowance_reason_code: null,
  substitute_allowance_policy_version: null,
  policy_snapshot_json: null,
  ...overrides
});

const createValidPerformanceApproval = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "approval-1",
  file_id: "file-1",
  entry_id: "entry-nocode",
  logical_key: "key-1",
  file_name: "test.xlsx",
  schedule_key: "sk",
  employee_code: "",
  employee_name: "홍길동1",
  work_date: "2024-08-15",
  work_type: "holiday",
  decision: "approved",
  processed_at: "2024-08-16T00:00:00.000Z",
  processed_by: "tester",
  processed_by_name: "테스터",
  comment: null,
  rejection_reason: null,
  snapshot_json: "{}",
  archived_file_name: null,
  archived_file_path: null,
  ...overrides
});

describe("database-migration-service", () => {
  it("MIG-01: native 0.5.8 JSON39 restores unchanged source bytes without the newer duty-code table", async () => {
    const source = await createNativeLegacyV1Backup("native-v058.json");
    const bytes = readFileSync(source.filePath);
    expect(Object.keys(JSON.parse(bytes.toString("utf8")).tables)).toHaveLength(39);
    const requirement = checkDatabaseMigrationRequirements({ backupFilePath: source.filePath });
    expect(requirement.isReady).toBe(true);
    expect(requirement.tableCount).toBe(39);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, env });
    expect(preview.warningMessages.some(message => message.includes("이전 버전"))).toBe(true);
    const restored = await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, backupSha256: source.sha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    expect(restored.tableResults).toHaveLength(43);
    expect(getSqliteDatabase()!.prepare("SELECT COUNT(*) n FROM shift_pattern_duty_types").get()).toMatchObject({ n: 0 });
    expect(readFileSync(source.filePath).equals(bytes)).toBe(true);
  });

  it("REL-03: keeps restored pending rows and approval links through cleanup and a JSON round trip", async () => {
    const pendingPath = path.resolve(dataDir, "pending", "old-return.xlsx");
    const source = await createNativeLegacyV1Backup("restored-pending.json", tables => {
      tables.performance_files = [createValidPerformanceFile({
        file_path: pendingPath, status: "pending", directory_type: "pending", entry_count: 2, approved_entry_count: 1
      })];
      tables.performance_entries = [
        createValidPerformanceEntry({ id: "approved-entry", employee_code: "EMP-001" }),
        createValidPerformanceEntry({ id: "pending-entry", employee_code: "EMP-001", logical_key: "key-2", source_row_number: 2 })
      ];
      tables.performance_approvals = [createValidPerformanceApproval({ entry_id: "approved-entry", employee_code: "EMP-001" })];
    });
    const restore = async (filePath: string) => {
      const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: filePath, env });
      expect(preview.tableImpacts.find(row => row.tableName === "performance_entries")?.nextRowCount).toBe(2);
      await runDatabaseMigrationUpdate({ userDataPath, env, backupFilePath: filePath, backupSha256: preview.backupSha256,
        previewToken: preview.previewToken, confirmationText: "교체" });
    };

    await restore(source.filePath);
    const backup = await runDatabaseBackupNow({ userDataPath, env });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: backup.jsonBackupPath }).isReady).toBe(true);
    await restore(backup.jsonBackupPath);
    closeSqliteStorage();
    initializeSqliteStorage({ dbPath, userDataPath, env });
    const settings = getStoredAppSettingsSnapshot({ userDataPath, env });
    expect(existsSync(pendingPath)).toBe(false);
    await syncPendingPerformanceFilesToStorage({ settings });
    await applyPerformanceFileWatchEventToStorage({ type: "file-removed", filePath: pendingPath, settings });

    const db = getSqliteDatabase()!;
    expect(db.prepare("SELECT id FROM performance_entries ORDER BY id").all()).toEqual([{ id: "approved-entry" }, { id: "pending-entry" }]);
    expect(db.prepare(`SELECT a.id FROM performance_approvals a
      JOIN performance_entries e ON e.id = a.entry_id
      JOIN performance_files f ON f.id = e.performance_file_id`).all()).toEqual([{ id: "approval-1" }]);
  });

  it("MIG-02: all five legacy marker/progress pairs become a fresh pending-only reparse request", async () => {
    const prefixes = ["substitute_allowance_policy", "employee_master", "team_work_type", "monthly_schedule", "wage_rate"];
    const source = await createNativeLegacyV1Backup("legacy-reparse-markers.json", tables => {
      for (const prefix of prefixes) for (const suffix of ["marker", "progress"]) tables.app_setting_entries.push({ setting_key: `${prefix}_reparse_${suffix}`, value: suffix === "marker" ? "old-device-marker" : '{"oldDeviceProgress":true}', updated_at: "2026-01-01T00:00:00.000Z" });
    });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: source.filePath }).isReady).toBe(true);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, env });
    expect(preview.warningMessages.some(message => message.includes("미승인"))).toBe(true);
    await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, backupSha256: source.sha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    const rows = getSqliteDatabase()!.prepare("SELECT setting_key,value FROM app_setting_entries WHERE setting_key LIKE '%reparse%'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0].setting_key).toBe("substitute_allowance_policy_reparse_marker");
    expect(rows[0].value).not.toBe("old-device-marker");
    expect(Number.isFinite(Date.parse(String(rows[0].value)))).toBe(true);
  });

  it.each(["missing", "unknown", "unknown-marker"])("MIG-01/02: legacy adaptation still rejects %s source contract corruption", async kind => {
    const source = await createNativeLegacyV1Backup(`legacy-bad-${kind}.json`, tables => {
      if (kind === "missing") delete tables.sites;
      if (kind === "unknown") tables.mystery_table = [];
      if (kind === "unknown-marker") tables.app_setting_entries.push({ setting_key: "wage_rate_reparse_marker_extra", value: "bad", updated_at: "2026-01-01" });
    });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: source.filePath }).isReady).toBe(false);
    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, env })).toThrow();
  });

  it.each([2, 3])("MIG-01/02: schema%s retains strict duty-table and unknown legacy-marker rejection", async version => {
    const source = await createBaselineBackupFile(`modern-${version}-bad-marker.json`, (tables, parsed) => {
      parsed!.schemaVersion = version;
      if (version === 2) delete tables.performance_return_history;
      tables.app_setting_entries.push({ setting_key: "wage_rate_reparse_marker", value: "old-device-marker", updated_at: "2026-01-01" });
    });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: source.filePath }).isReady).toBe(false);
    const parsed = JSON.parse(readFileSync(source.filePath, "utf8"));
    parsed.tables.app_setting_entries = parsed.tables.app_setting_entries.filter((row: {setting_key: string}) => row.setting_key !== "wage_rate_reparse_marker");
    delete parsed.tables.shift_pattern_duty_types;
    writeFileSync(source.filePath, JSON.stringify(parsed));
    expect(checkDatabaseMigrationRequirements({ backupFilePath: source.filePath }).isReady).toBe(false);
  });

  afterEach(() => {
    resetPerformanceApprovalStateForTest();
    resetPerformanceFileStorageForTest();
    resetEmployeeStorageForTest();
    resetSqliteStorageForTest();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it("W11 preview reports source dates, blanks and invalid dates without inventing an actual hire date",async()=>{
    const {filePath,sha256}=await createBaselineBackupFile("w11-hire-dates.json",tables=>{
      tables.employees=["2020-01-01",null,"","2026-02-30"].map((hireDate,index)=>({id:`w11-${index}`,employee_code:`W11-${index}`,name:`입사일 확인 ${index}`,contact:null,email:null,rank:"사원",employment_type:"정규",status:"active",hire_date:hireDate,retire_date:null,deleted_at:index===3?"2026-03-01":null,created_at:"2026-03-01T00:00:00Z",updated_at:null}));
    });
    const preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env});
    expect(preview).toMatchObject({employeeHireDateReview:{sourceBackupSha256:sha256,totalEmployeeCount:4,sourceDateCount:1,missingDateCount:2,invalidDateCount:1}});
  });
  it.each(["garbage","2026-04-01"])("W11 preview rejects date ordering %s that cannot reopen safely before replacing the live database",async hireDate=>{
    const {filePath}=await createBaselineBackupFile("w11-cannot-open.json",tables=>{tables.employees=[{id:"w11-order",employee_code:"W11-ORDER",name:"기간 확인",contact:null,email:null,rank:"사원",employment_type:"정규",status:"retired",hire_date:hireDate,retire_date:"2026-03-16",deleted_at:null,created_at:"2026-03-01T00:00:00Z",updated_at:null}];tables.employee_employment_periods=[];});
    const before=computeDatabaseContentFingerprint(getSqliteDatabase()!);
    expect(()=>previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env})).toThrow(/기존 데이터는 교체하지 않았습니다/);
    expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(before);
  });
  it("W11 actual restore retains January1, absent, whitespace and invalid calendar source values and the exact review hash",async()=>{
    const dates=["2020-01-01",null,""," ","2026-02-30"];
    const {filePath,sha256}=await createBaselineBackupFile("w11-roundtrip.json",tables=>{tables.employees=dates.map((hireDate,index)=>({id:`w11-${index}`,employee_code:`W11-${index}`,name:`원본 입사일 ${index}`,contact:null,email:null,rank:"사원",employment_type:"정규",status:"active",hire_date:hireDate,retire_date:null,deleted_at:null,created_at:"2026-03-01T00:00:00Z",updated_at:null}));tables.employee_employment_periods=[];});
    const bytes=readFileSync(filePath),preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env});
    const summary=await runDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체",env});
    expect(summary.employeeHireDateReview).toEqual(preview.employeeHireDateReview);expect(summary.employeeHireDateReview?.sourceBackupSha256).toBe(sha256);
    expect(getSqliteDatabase()!.prepare("SELECT hire_date FROM employees ORDER BY id").all().map(row=>row.hire_date)).toEqual(dates);expect(readFileSync(filePath)).toEqual(bytes);
    expect(getSqliteDatabase()!.prepare("SELECT start_date FROM employee_employment_periods ORDER BY employee_id").all().map(row=>row.start_date)).toEqual(["2020-01-01","2026-02-30"]);
  });
  it("W11 changing an employee date after preview rejects the old report and leaves live dates unchanged",async()=>{
    const {filePath}=await createBaselineBackupFile("w11-stale-date.json");const preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env}),before=computeDatabaseContentFingerprint(getSqliteDatabase()!);
    const source=JSON.parse(readFileSync(filePath,"utf8"));source.createdAt="2040-01-01T00:00:00Z";source.tables.employees=[{id:"new-date",employee_code:"W11-NEW",name:"변경된 날짜",hire_date:"2025-01-01"}];writeFileSync(filePath,JSON.stringify(source),"utf8");
    await expect(runDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체",env})).rejects.toThrow("미리보기 이후 백업 파일이 변경되었습니다");expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(before);
  });
  it("W11 actual Excel approval, calculations, wages and assignment histories survive reviewed backup/restore unchanged",async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir:path.join(testRoot,"w11-actual-financial")}),detail=await syncPreparedReturnedSchedule(fixture),entry=detail.entries.find(row=>row.section==="overtime")!;
    expect((await approvePerformanceFile({fileId:detail.id,entryId:entry.id},testAdminSession,{userDataPath:fixture.userDataPath})).ok).toBe(true);
    closeSqliteStorage();mkdirSync(dataDir,{recursive:true});copyFileSync(fixture.dbPath,dbPath);setupTestEnvironment();
    const tables=["employees","wage_rates","employee_site_assignments","employee_employment_periods","employee_employment_period_events","performance_approvals","allowance_calculations","allowance_calculation_items"],snapshot=()=>tables.map(table=>getSqliteDatabase()!.prepare(`SELECT * FROM ${table} ORDER BY id`).all()),before=snapshot();expect(before[5].length).toBe(1);expect(before[6].length).toBeGreaterThan(0);
    const backup=await runDatabaseBackupNow({userDataPath,env}),preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:backup.jsonBackupPath,env});
    const result=await runDatabaseMigrationUpdate({userDataPath,backupFilePath:backup.jsonBackupPath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체",env});
    expect(result.employeeHireDateReview).toEqual(preview.employeeHireDateReview);expect(result.employeeHireDateReview!.totalEmployeeCount).toBe(before[0].length);const after=snapshot();tables.forEach((table,index)=>expect(after[index],table).toEqual(before[index]));
  },30_000);
  it("W10 JSON backup/restore preserves actual rehire and cancelled reservation periods with their raw histories",async()=>{
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    try{setupTestEnvironment();listStoredEmployees();listStoredShiftPatterns();closeSqliteStorage();initializeSqliteStorage({dbPath,userDataPath,env});const employee=listStoredEmployees().find(e=>e.employeeCode==="EMP-001")!,retired=saveStoredEmployee({...employee,status:"retired",retireDate:"2026-03-16",hourlyRate:undefined},testAdminSession);
      const booked=saveStoredEmployee({...retired,rehire:{operation:"start",startDate:"2026-11-10",siteId:employee.currentSiteId!,shiftGroup:"A조",hourlyRate:15000,expectedUpdatedAt:retired.updatedAt,expectedRetireDate:retired.retireDate!}},testAdminSession);
      saveStoredEmployee({...booked,rehire:{operation:"reschedule",periodId:booked.scheduledRehire!.periodId,expectedRevision:booked.scheduledRehire!.revisionToken,startDate:"2026-11-20",siteId:employee.currentSiteId!,shiftGroup:"A조",hourlyRate:16000}},testAdminSession);
      const tables=["employees","employee_employment_periods","employee_employment_period_events","employee_retirement_history_closures","wage_rates","employee_site_assignments"],snapshot=()=>tables.map(table=>getSqliteDatabase()!.prepare(`SELECT * FROM ${table} ORDER BY id`).all()),before=snapshot();
      const backup=await runDatabaseBackupNow({userDataPath,env}),preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:backup.jsonBackupPath,env});
      await runDatabaseMigrationUpdate({userDataPath,backupFilePath:backup.jsonBackupPath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체",env});const after=snapshot();tables.forEach((table,index)=>expect(after[index],table).toEqual(before[index]));const restored=listStoredEmployees().find(e=>e.id===employee.id)!;expect(restored.scheduledRehire?.startDate).toBe("2026-11-20");expect(restored.employmentPeriods?.filter(p=>p.cancelled)).toHaveLength(1);
    }finally{vi.useRealTimers();}
  },30_000);
  it("W-04: actual JSON round-trip preserves corrected hire metadata and existing dependent date rows", async () => {
    setupTestEnvironment();
    const employee = listStoredEmployees().find(e => e.employeeCode === "EMP-001")!;
    closeSqliteStorage(); initializeSqliteStorage({ dbPath, userDataPath, env });
    const tables = ["wage_rates", "wage_rate_history", "employee_site_assignments", "employee_employment_periods", "employee_employment_period_events"];
    const snapshot = () => tables.map(table => getSqliteDatabase()!.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = snapshot();
    const payload = { id: employee.id, employeeCode: employee.employeeCode, name: employee.name, employmentType: employee.employmentType, rank: employee.rank, status: employee.status, retireDate: employee.retireDate };
    expect(saveStoredEmployee({ ...payload, hireDate: "2023-04-01" }).hireDate).toBe("2023-04-01");
    expect(snapshot()).toEqual(before);
    const backup = await runDatabaseBackupNow({ userDataPath, env });
    const json = JSON.parse(readFileSync(backup.jsonBackupPath, "utf8"));
    expect(json.tables.employees.find((row: { id: string }) => row.id === employee.id).hire_date).toBe("2023-04-01");
    saveStoredEmployee({ ...payload, hireDate: "2023-05-01" });
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: backup.jsonBackupPath, env });
    await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: backup.jsonBackupPath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    expect(listStoredEmployees().find(e => e.id === employee.id)?.hireDate).toBe("2023-04-01");
    expect(snapshot()).toEqual(before);
  }, 30_000);

  it("W-02: round-trips actually produced same-date corrections through JSON backup and restore", async () => {
    setupTestEnvironment();
    const employee = listStoredEmployees().find(e => e.employeeCode === "EMP-001")!;
    const initial = listStoredEmployeeWageRates(employee.id)[0]!;
    const actor = { userId: "w02-restore", loginId: "w02-restore", displayName: "복원검증", role: "admin" as const };
    saveStoredEmployeeWageRate({ employeeId: employee.id, hourlyRate: 13600, effectiveFrom: initial.effectiveFrom, reason: "첫 정정 사유" }, actor);
    saveStoredEmployeeWageRate({ employeeId: employee.id, hourlyRate: 14000, effectiveFrom: initial.effectiveFrom }, actor);
    const before = getSqliteDatabase()!.prepare("SELECT * FROM wage_rate_history ORDER BY id").all();
    expect(before).toHaveLength(2);
    const backup = await runDatabaseBackupNow({ userDataPath, env });
    const raw = JSON.parse(readFileSync(backup.jsonBackupPath, "utf8"));
    expect(raw.tables.wage_rate_history).toHaveLength(2);
    saveStoredEmployeeWageRate({ employeeId: employee.id, hourlyRate: 15000, effectiveFrom: initial.effectiveFrom, reason: "복원 전 다른 값" }, actor);
    expect(getSqliteDatabase()!.prepare("SELECT * FROM wage_rate_history").all()).toHaveLength(3);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: backup.jsonBackupPath, env });
    await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: backup.jsonBackupPath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    expect(getSqliteDatabase()!.prepare("SELECT * FROM wage_rate_history ORDER BY id").all()).toEqual(before);
    const restored = listStoredEmployeeWageRates(employee.id)[0]!;
    expect(restored).toMatchObject({ id: initial.id, hourlyRate: 14000 });
    expect(restored.history?.map(h => h.hourlyRate).sort((a,b)=>a-b)).toEqual([initial.hourlyRate,13600].sort((a,b)=>a-b));
  }, 30_000);

  it.each([true,false])("restores an actual schedule export and never invents a checksum for a legacy file, legacy=%s",async legacy=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir:path.join(testRoot,"sheet-restore")});
    closeSqliteStorage();
    mkdirSync(dataDir,{recursive:true});
    copyFileSync(fixture.dbPath,dbPath);
    const {filePath}=await createBaselineBackupFile("schedule-export.json",tables=>{
      const rows=tables.schedule_plan_exports as Record<string,unknown>[];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.output_sha256).toMatch(/^[0-9a-f]{64}$/);
        if (legacy) { delete row.output_sha256; delete row.published_at; }
      }
    });
    const before=getSqliteDatabase()!.prepare("SELECT id,output_sha256 FROM schedule_plan_exports ORDER BY id").all();
    const preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env});
    await runDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,backupSha256:preview.backupSha256,
      previewToken:preview.previewToken,confirmationText:"교체",env});
    const after=getSqliteDatabase()!.prepare("SELECT id,output_sha256 FROM schedule_plan_exports ORDER BY id").all();
    expect(after).toEqual(legacy ? before.map(r=>({...r,output_sha256:null})) : before);
    if (legacy) {
      const {inspectPublication}=await import("./schedule-plan-publish-service");
      const report=inspectPublication(String(after[0].id),testRoot,getStoredAppSettingsSnapshot({userDataPath,env}));
      expect(report.checks.find(c=>c.key==="folder")).toMatchObject({blocked:true,regenerate:true});
    }
  },30_000);

  it("restores holiday policy JSON and accepts older backups without the optional column",async()=>{
    setupTestEnvironment();listStoredShiftPatterns();
    const policy={version:1,rules:{saturday:{mode:"off",excludedDutyCodes:[],teamTimes:{"A조":{D:{startTime:"08:00",endTime:"18:00",breakMinutes:60}}}}},dateExceptions:[{id:"restore-special",from:"2027-01-01",to:"2027-01-02",scope:"site",reason:"백업 예외",dutyCode:"O"}]};
    const {filePath}=await createBaselineBackupFile("holiday-policy.json",(tables, parsed)=>{
      if (parsed) {
        parsed.schemaVersion = 1;
        delete tables.performance_return_history;
        delete tables.policy_revisions;
        delete tables.policy_events;
        parsed.tableCount = Object.keys(tables).length;
      }
      (tables.shift_patterns as Array<Record<string,unknown>>).forEach((r,i)=>{if(i===0)r.holiday_policy_json=JSON.stringify(policy);else delete r.holiday_policy_json;});
    });
    const preview=previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env});
    await runDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체",env});
    const rows=getSqliteDatabase()!.prepare("SELECT holiday_policy_json FROM shift_patterns").all() as Array<{holiday_policy_json:string|null}>;
    expect(rows.some(r=>r.holiday_policy_json&&JSON.parse(r.holiday_policy_json).rules.saturday.mode==="off")).toBe(true);expect(rows.some(r=>r.holiday_policy_json===null)).toBe(true);
    expect(rows.map(r=>r.holiday_policy_json&&JSON.parse(r.holiday_policy_json)).find(p=>p?.dateExceptions)).toEqual(policy);
  });
  it("rejects malformed holiday policy in backup before replacing the live DB",async()=>{
    setupTestEnvironment();listStoredShiftPatterns();
    const {filePath}=await createBaselineBackupFile("holiday-invalid.json",tables=>{(tables.shift_patterns[0] as Record<string,unknown>).holiday_policy_json=JSON.stringify({version:2,rules:{}});});
    const before=computeDatabaseContentFingerprint(getSqliteDatabase()!);expect(()=>previewDatabaseMigrationUpdate({userDataPath,backupFilePath:filePath,env})).toThrow();expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(before);
  });

  it("should replace the current sqlite database with a json backup while preserving current settings", async () => {
    const { filePath } = await createBaselineBackupFile("backup-simple.json", (tables) => {
      tables.sites = [
        {
          id: "site-restored",
          site_code: "RESTORE-001",
          name: "복원근무지",
          customer_name: "고객사",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-03-24T01:00:00.000Z",
          updated_at: null
        }
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    expect(preview.sourceType).toBe("json");
    expect(preview.tableImpacts).toHaveLength(43);
    expect(preview.previewToken).toBeDefined();

    const summary = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: preview.backupSha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    expect(summary.sourceType).toBe("json");
    expect(summary.tableResults).toHaveLength(43);
    expect(summary.databasePath).toBe(dbPath);
    expect(existsSync(summary.backupBeforeRestore.jsonBackupPath)).toBe(true);

    const restoredDatabase = getSqliteDatabase()!;
    const rows = restoredDatabase.prepare(`
      SELECT site_code, name
      FROM sites
      ORDER BY name ASC
    `).all() as Array<{ site_code: string; name: string }>;

    expect(rows).toEqual([
      {
        site_code: "RESTORE-001",
        name: "복원근무지"
      }
    ]);

    const settings = getStoredAppSettingsSnapshot({
      userDataPath,
      env
    });

    expect(settings.pendingDir).toBe(path.resolve(dataDir, "pending"));
    expect(settings.approvedDir).toBe(path.resolve(dataDir, "approved"));
    expect(settings.migrationFilePath).toBe(filePath);
  });

  it("should preserve approval and audit history tables across a backup→restore round trip", async () => {
    setupTestEnvironment();
    const database = getSqliteDatabase()!;

    database
      .prepare(
        `INSERT INTO access_logs
          (id, user_id, login_id, display_name, role, action_type, action_label, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "access-1",
        "user-1",
        "reviewer1",
        "검토자",
        "reviewer",
        "performance-approve",
        "실적 승인",
        "2026-06-14T01:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO allowance_approvals
          (id, calculation_id, work_month, employee_name, work_date, decision, processed_at, processed_by, processed_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "appr-1",
        "calc-1",
        "2026-03",
        "홍길동",
        "2026-03-02",
        "approved",
        "2026-06-14T01:05:00.000Z",
        "user-1",
        "검토자"
      );

    database
      .prepare(
        `INSERT INTO allowance_proposal_approvals
          (id, work_month, calculation_ids_json, calculation_count, employee_count, total_allowance_amount, export_record_id, approved_at, approved_by, approved_by_name, preview_snapshot_json, backup_summary_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "prop-1",
        "2026-03",
        JSON.stringify(["calc-1"]),
        1,
        1,
        135450,
        "export-1",
        "2026-06-14T01:10:00.000Z",
        "user-1",
        "검토자",
        JSON.stringify({ rows: [] }),
        JSON.stringify({ jsonBackupPath: "" })
      );

    database
      .prepare(
        `INSERT INTO hidden_approved_performance_rows
          (id, approval_id, logical_key, file_id, entry_id, hidden_at, hidden_by, hidden_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "hidden-1",
        "approval-1",
        "2026-03:yuseong:OT",
        "file-1",
        "entry-1",
        "2026-06-14T01:15:00.000Z",
        "user-1",
        "검토자"
      );

    database
      .prepare(
        `INSERT INTO sites (id, site_code, name, status, timezone, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        "site-sentinel-1",
        "S-SENTINEL",
        "센티널근무지",
        "active",
        "Asia/Seoul",
        "2026-06-14T01:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO employees (id, employee_code, name, employment_type, status, hire_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "emp-sentinel-1",
        "E-SENTINEL",
        "센티널직원",
        "regular",
        "active",
        "2024-01-01",
        "2024-01-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO employee_employment_periods
          (id, employee_id, start_date, end_date, closure_provenance_complete, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        "period-sentinel-1",
        "emp-sentinel-1",
        "2024-01-01",
        "2024-12-31",
        1,
        "2024-01-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO employee_retirement_history_closures
          (id, employment_period_id, history_kind, history_id, previous_status, previous_end_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "closure-sentinel-1",
        "period-sentinel-1",
        "assignment",
        "asgn-sentinel-1",
        "active",
        "2024-06-30",
        "2024-07-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO employee_employment_period_events
          (id, employee_id, employment_period_id, event_type, event_date, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "event-sentinel-1",
        "emp-sentinel-1",
        "period-sentinel-1",
        "hire",
        "2024-01-01",
        "입사",
        "2024-01-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO employee_site_assignments
          (id, employee_id, employment_period_id, site_id, start_date, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "asgn-sentinel-1",
        "emp-sentinel-1",
        "period-sentinel-1",
        "site-sentinel-1",
        "2024-01-01",
        "active",
        "2024-01-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO wage_rates
          (id, employee_id, employment_period_id, hourly_rate, effective_from, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "wage-sentinel-1",
        "emp-sentinel-1",
        "period-sentinel-1",
        12500,
        "2024-01-01",
        "초임",
        "2024-01-01T00:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO wage_rate_history
          (id, wage_rate_id, employee_id, employment_period_id, employee_code, employee_name, action_type, hourly_rate, effective_from, wage_reason, change_reason, actor_user_id, actor_login_id, actor_display_name, actor_role, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "wrh-sentinel-1",
        "wage-sentinel-1",
        "emp-sentinel-1",
        "period-sentinel-1",
        "E-SENTINEL",
        "센티널직원",
        "create",
        12500,
        "2024-01-01",
        "초임",
        "신규",
        "user-1",
        "reviewer1",
        "검토자",
        "reviewer",
        "2024-01-01T09:00:00.000Z"
      );

    database
      .prepare(
        `INSERT INTO performance_files
          (id, file_name, file_path, directory_type, template_kind, sheet_name, row_count, column_count, file_size, modified_time_ms, duplicate_key, received_at, status, preview_json, reparse_marker_snapshot_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        "file-sentinel-1",
        "test.xlsx",
        "c:/test.xlsx",
        "approved",
        "normal",
        "Sheet1",
        1,
        1,
        100,
        1000,
        "dup-sentinel-1",
        "2024-01-01T00:00:00.000Z",
        "approved",
        "[]",
        '{"marker":"sentinel-snapshot"}'
      );

    const backupSummary = await runDatabaseBackupNow({ userDataPath, env });
    const migrationFilePath = path.resolve(testRoot, "restore-source.json");
    copyFileSync(backupSummary.jsonBackupPath, migrationFilePath);

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: migrationFilePath,
      env
    });

    const summary = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: migrationFilePath,
      backupSha256: preview.backupSha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    expect(summary.tableResults).toHaveLength(43);

    const restoredDatabase = getSqliteDatabase()!;
    const hasId = (tableName: string, id: string) =>
      (
        restoredDatabase
          .prepare(`SELECT COUNT(*) AS count FROM ${tableName} WHERE id = ?`)
          .get(id) as { count: number }
      ).count;

    expect(hasId("allowance_approvals", "appr-1")).toBe(1);
    expect(hasId("allowance_proposal_approvals", "prop-1")).toBe(1);
    expect(hasId("hidden_approved_performance_rows", "hidden-1")).toBe(1);
    expect(hasId("access_logs", "access-1")).toBe(1);

    expect(hasId("employee_employment_periods", "period-sentinel-1")).toBe(1);
    expect(hasId("employee_retirement_history_closures", "closure-sentinel-1")).toBe(1);
    expect(hasId("employee_employment_period_events", "event-sentinel-1")).toBe(1);
    expect(hasId("wage_rate_history", "wrh-sentinel-1")).toBe(1);

    const asgnRow = restoredDatabase
      .prepare(`SELECT employment_period_id FROM employee_site_assignments WHERE id = ?`)
      .get("asgn-sentinel-1") as { employment_period_id: string | null };
    expect(asgnRow.employment_period_id).toBe("period-sentinel-1");

    const wageRow = restoredDatabase
      .prepare(`SELECT employment_period_id FROM wage_rates WHERE id = ?`)
      .get("wage-sentinel-1") as { employment_period_id: string | null };
    expect(wageRow.employment_period_id).toBe("period-sentinel-1");

    const fileRow = restoredDatabase
      .prepare(`SELECT reparse_marker_snapshot_json FROM performance_files WHERE id = ?`)
      .get("file-sentinel-1") as { reparse_marker_snapshot_json: string | null };
    expect(fileRow.reparse_marker_snapshot_json).toBe('{"marker":"sentinel-snapshot"}');
  });

  it("should preview a json backup without replacing the current database", async () => {
    const { filePath } = await createBaselineBackupFile("preview-backup.json", (tables) => {
      tables.sites = [
        {
          id: "site-preview",
          site_code: "PREVIEW-001",
          name: "미리보기근무지",
          customer_name: "고객사",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-03-24T01:00:00.000Z",
          updated_at: null
        }
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    expect(preview.sourceType).toBe("json");
    expect(preview.tableImpacts).toHaveLength(43);
    expect(preview.previewToken).toBeDefined();

    const siteImpact = preview.tableImpacts.find((t) => t.tableName === "sites");
    expect(siteImpact?.nextRowCount).toBe(1);

    const currentRows = getSqliteDatabase()!.prepare(`
      SELECT site_code, name FROM sites WHERE site_code = 'PREVIEW-001'
    `).all();
    expect(currentRows).toHaveLength(0);
  });

  it("should keep the live connection usable when another connection holds a write lock", async () => {
    for (const phase of ["before", "during-backup"]) {
    const { filePath } = await createBaselineBackupFile(`write-lock-${phase}.json`);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, env, backupFilePath: filePath });
    const live = getSqliteDatabase()!;
    const before = computeDatabaseContentFingerprint(live);
    const locker = new DatabaseSync(dbPath);
    const originalBackup = databaseBackupService.runDatabaseBackupNow;
    const backupSpy = phase === "during-backup" ? vi.spyOn(databaseBackupService, "runDatabaseBackupNow").mockImplementation(async input => {
      const result = await originalBackup(input);
      locker.exec("BEGIN IMMEDIATE");
      return result;
    }) : null;
    try {
      if (phase === "before") locker.exec("BEGIN IMMEDIATE");
      await expect(runDatabaseMigrationUpdate({ userDataPath, env, backupFilePath: filePath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" })).rejects.toThrow(/locked|busy/i);
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
      backupSpy?.mockRestore();
    }
    expect(getSqliteDatabase()).toBe(live);
    expect(computeDatabaseContentFingerprint(live)).toBe(before);
    }
  });

  it("should restore site name options from an actual application backup", async () => {
    setupTestEnvironment();
    saveStoredSiteNameOption({ name: '복원할 "근무지"' });
    const expected = listStoredSiteNameOptions().map(({ id, name }) => ({ id, name }));
    const backup = await runDatabaseBackupNow({ userDataPath, env });
    saveStoredSiteNameOption({ name: "백업 후 추가한 근무지" });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: backup.jsonBackupPath }).isReady).toBe(true);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, env, backupFilePath: backup.jsonBackupPath });
    await runDatabaseMigrationUpdate({ userDataPath, env, backupFilePath: backup.jsonBackupPath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" });
    expect(listStoredSiteNameOptions().map(({ id, name }) => ({ id, name }))).toEqual(expected);
  });

  it("keeps the PC pattern library through an actual JSON backup and restore", async () => {
    setupTestEnvironment();
    const preset=saveStoredPatternPreset({name:"복원할 반복 패턴",definition:makePatternPreset(create4Team3ShiftTemplate("not-a-stored-site"))});
    const backup=await runDatabaseBackupNow({userDataPath,env});deleteStoredPatternPreset({id:preset.id,expectedRevision:preset.revision});expect(listStoredPatternPresets()).toEqual([]);
    const preview=previewDatabaseMigrationUpdate({userDataPath,env,backupFilePath:backup.jsonBackupPath});
    await runDatabaseMigrationUpdate({userDataPath,env,backupFilePath:backup.jsonBackupPath,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체"});expect(listStoredPatternPresets()).toEqual([preset]);
  });
  it("rejects a malformed PC pattern library before restore", async () => {
    for(const value of ["broken","{}",'[{"id":"bad"}]']){const {filePath}=await createBaselineBackupFile("bad-pattern-presets.json",tables=>{tables.app_setting_entries.push({setting_key:"shift_pattern_presets_json",value,updated_at:new Date().toISOString()});});expect(checkDatabaseMigrationRequirements({backupFilePath:filePath}).isReady).toBe(false);}
  });

  it("should reject malformed site name settings and unknown setting keys", async () => {
    for (const value of ["invalid JSON", "{}", '[{"id":"site","name":3}]']) {
      const { filePath } = await createBaselineBackupFile("bad-site-options.json", tables => {
        tables.app_setting_entries.push({ setting_key: "site_name_options_json", value, updated_at: new Date().toISOString() });
      });
      const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
      expect(check.isReady).toBe(false);
      expect(check.details.join(" ")).toContain("site_name_options_json");
    }
    const { filePath } = await createBaselineBackupFile("unknown-setting.json", tables => {
      tables.app_setting_entries.push({ setting_key: "unregistered_setting_key", value: "[]", updated_at: new Date().toISOString() });
    });
    expect(checkDatabaseMigrationRequirements({ backupFilePath: filePath }).isReady).toBe(false);
  });

  it("should mark json migration requirements as ready without additional runtime checks", async () => {
    const { filePath } = await createBaselineBackupFile("requirements-backup.json");

    const requirementCheck = checkDatabaseMigrationRequirements({
      backupFilePath: filePath
    });

    expect(requirementCheck.sourceType).toBe("json");
    expect(requirementCheck.isReady).toBe(true);
    expect(requirementCheck.status).toBe("ready");
  });

  it("should reject directory paths before checking migration requirements", () => {
    const migrationDirectoryPath = path.resolve(testRoot, "migration-dir");
    mkdirSync(migrationDirectoryPath, { recursive: true });

    const requirementCheck = checkDatabaseMigrationRequirements({
      backupFilePath: migrationDirectoryPath
    });

    expect(requirementCheck.isReady).toBe(false);
    expect(requirementCheck.status).toBe("check-failed");
  });

  // N1: .accdb / .xlsx 파일 거부
  it("N1: should reject non-json files (.accdb, .xlsx) in requirement check, preview, and update", async () => {
    mkdirSync(testRoot, { recursive: true });
    const accdbPath = path.resolve(testRoot, "legacy.accdb");
    const xlsxPath = path.resolve(testRoot, "sample.xlsx");
    writeFileSync(accdbPath, "mock accdb content");
    writeFileSync(xlsxPath, "mock xlsx content");

    const check = checkDatabaseMigrationRequirements({ backupFilePath: accdbPath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");

    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: accdbPath, env })).toThrow(
      "지원하지 않는 복원 파일 형식입니다. JSON 백업(.json)만 사용할 수 있습니다."
    );
    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: xlsxPath,
        backupSha256: "sha-1",
        previewToken: "tok-1",
        confirmationText: "교체",
        env
      })
    ).rejects.toThrow("지원하지 않는 복원 파일 형식입니다. JSON 백업(.json)만 사용할 수 있습니다.");
  });

  // N2: JSON 구문 오류, schemaVersion!=1, 필수 40표 누락 거절
  it("N2: should reject invalid json syntax, schemaVersion != 1, or missing tables", async () => {
    mkdirSync(testRoot, { recursive: true });
    const invalidJsonPath = path.resolve(testRoot, "syntax-error.json");
    writeFileSync(invalidJsonPath, "{ invalid json text }");

    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: invalidJsonPath, env })).toThrow(
      "백업 파일 JSON 구문 분석에 실패했습니다"
    );

    const wrongVersionPath = path.resolve(testRoot, "wrong-version.json");
    writeFileSync(wrongVersionPath, JSON.stringify({ schemaVersion: 99, tables: {} }));
    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: wrongVersionPath, env })).toThrow(
      "지원하지 않는 백업 버전입니다. (지원 버전: 1, 2, 3, 백업 파일 버전: 99)"
    );

    const missingTablesPath = path.resolve(testRoot, "missing-tables.json");
    writeFileSync(missingTablesPath, JSON.stringify({ schemaVersion: 1, tables: { sites: [] } }));
    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: missingTablesPath, env })).toThrow(
      "백업 JSON에 필수 표가 누락되었습니다"
    );
  });

  // N3: 업무 설정 6키 누락 시 거절
  it("N3: should reject backup when required business settings (6 keys) are missing", async () => {
    const { filePath } = await createBaselineBackupFile("missing-biz-key.json", (tables) => {
      tables.app_setting_entries = (tables.app_setting_entries as Array<{ setting_key: string }>).filter(
        (r) => r.setting_key !== "schedule_consecutive_night_limit"
      );
    });

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("백업 JSON에 필수 업무 규칙 설정 키가 누락되었습니다: schedule_consecutive_night_limit");
  });

  // N4: confirmationText 오타, 변조된 토큰, 변조된 SHA 거절
  it("N4: should reject restore when confirmationText is invalid, token is invalid, or file is modified", async () => {
    const { filePath } = await createBaselineBackupFile("token-test.json");

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    // 1. 확인 문구 오타
    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        backupSha256: preview.backupSha256,
        previewToken: preview.previewToken,
        confirmationText: "교체확인" as "교체",
        env
      })
    ).rejects.toThrow("확인 문구가 올바르지 않습니다. 정확히 '교체'를 입력해야 합니다.");

    // 2. 잘못된 토큰
    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        backupSha256: preview.backupSha256,
        previewToken: "invalid-random-token",
        confirmationText: "교체",
        env
      })
    ).rejects.toThrow("유효하지 않거나 만료된 미리보기 토큰입니다.");

    // 3. 파일 내용 변경 (SHA 불일치)
    writeFileSync(filePath, readFileSync(filePath, "utf8") + " ");
    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        backupSha256: preview.backupSha256,
        previewToken: preview.previewToken,
        confirmationText: "교체",
        env
      })
    ).rejects.toThrow("미리보기 이후 백업 파일이 변경되었습니다.");
  });

  // N5: HTTP preview 콜백이 access_logs를 추가해도 토큰이 유효하게 실행 성공
  it("N5: should succeed when preview onPreviewSuccess callback records access_logs before token issuance", async () => {
    const { filePath } = await createBaselineBackupFile("preview-activity.json");

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      onPreviewSuccess: () => {
        const liveDb = getSqliteDatabase()!;
        liveDb
          .prepare(
            `INSERT INTO access_logs (id, user_id, login_id, display_name, role, action_type, action_label, occurred_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            `log-${Date.now()}`,
            "admin-1",
            "admin",
            "관리자",
            "admin",
            "database-migration-preview",
            "DB 복원 미리보기",
            new Date().toISOString()
          );
      },
      env
    });

    // 활동 이록 추가 후 발급된 토큰으로 실행이 정상 완료되어야 함 (자기 무효화 없음)
    const result = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: preview.backupSha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    expect(result.tableResults).toHaveLength(43);
  });

  // N7 (DEC-001): 사번 없는 실적에 승인/숨김/수당 계산 이력이 있으면 롤백 및 거절
  it("N7: should fail and rollback JSON restore if unassigned non-BP entry has linked approvals or calculations", async () => {
    const { filePath } = await createBaselineBackupFile("n7-linked-entry.json", (tables) => {
      tables.performance_files = [
        createValidPerformanceFile()
      ];
      tables.performance_entries = [
        createValidPerformanceEntry()
      ];
      tables.performance_approvals = [
        createValidPerformanceApproval()
      ];
    });

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("승인/숨김/수당 계산 이력이 연결되어 있어");
  });

  // N8 (DEC-001): 사번 없는 안전한 비-BP 실적 1건 제거 및 파일 메타데이터 갱신
  it("N8: should safely remove unassigned non-BP entry and update performance_files metadata", async () => {
    const { filePath } = await createBaselineBackupFile("n8-safe-entry.json", (tables) => {
      tables.performance_files = [
        createValidPerformanceFile({
          entry_count: 2,
          approved_entry_count: 2,
          warning_count: 1,
          preview_json: JSON.stringify([
            { 근무지: "SK증권", 직원명: "오영빈", 근무날짜: "2024-08-16" },
            { 근무지: "SK증권", 직원명: "홍길동1", 근무날짜: "2024-08-15" }
          ])
        })
      ];
      tables.performance_entries = [
        createValidPerformanceEntry({
          id: "entry-valid",
          logical_key: "key-valid",
          employee_name: "오영빈",
          employee_code: "EMP-001",
          work_date: "2024-08-16",
          work_type: "substitute",
          section: "substitute",
          source_row_number: 1,
          sort_order: 1
        }),
        createValidPerformanceEntry({
          id: "entry-nocode",
          logical_key: "key-nocode",
          employee_name: "홍길동1",
          employee_code: "",
          work_date: "2024-08-15",
          work_type: "holiday",
          section: "legal-holiday",
          source_row_number: 2,
          sort_order: 2,
          alert_json: JSON.stringify([{ severity: "warning", message: "경고 메시지" }])
        })
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    expect(
      preview.warningMessages.some((msg) =>
        msg.includes("백업 JSON의 사번 없는 실적 1건을 V4 복원 대상에서 제거했습니다")
      )
    ).toBe(true);

    const summary = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: preview.backupSha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    expect(
      summary.warningMessages.some((msg) =>
        msg.includes("백업 JSON의 사번 없는 실적 1건을 V4 복원 대상에서 제거했습니다")
      )
    ).toBe(true);

    const db = getSqliteDatabase()!;
    const remainingEntries = db.prepare("SELECT * FROM performance_entries WHERE performance_file_id = 'file-1'").all() as Array<{ id: string }>;
    expect(remainingEntries).toHaveLength(1);
    expect(remainingEntries[0]?.id).toBe("entry-valid");

    const updatedFile = db.prepare("SELECT * FROM performance_files WHERE id = ?").get("file-1") as {
      entry_count: number;
      approved_entry_count: number;
      warning_count: number;
      preview_json: string;
    } | undefined;
    expect(updatedFile).toBeDefined();
    expect(updatedFile?.entry_count).toBe(1);
    expect(updatedFile?.approved_entry_count).toBe(1);
    expect(updatedFile?.warning_count).toBe(0);

    const previewJson = JSON.parse(updatedFile?.preview_json ?? "[]") as Array<{ 직원명: string }>;
    expect(previewJson).toHaveLength(1);
    expect(previewJson[0]?.직원명).toBe("오영빈");
  });

  // N7 ambiguity: preview 대응 행이 2개 이상일 때 모호성으로 거절
  it("N7: should abort and rollback JSON restore when unassigned entry has multiple matching preview rows", async () => {
    const { filePath } = await createBaselineBackupFile("n7-ambiguity.json", (tables) => {
      tables.performance_files = [
        createValidPerformanceFile({
          preview_json: JSON.stringify([
            { 근무지: "SK증권", 직원명: "홍길동1", 근무날짜: "2024-08-15" },
            { 근무지: "SK증권", 직원명: "홍길동1", 근무날짜: "2024-08-15" }
          ])
        })
      ];
      tables.performance_entries = [
        createValidPerformanceEntry({
          id: "entry-nocode",
          logical_key: "key-nocode",
          employee_name: "홍길동1",
          employee_code: "",
          work_date: "2024-08-15",
          work_type: "holiday",
          section: "legal-holiday",
          source_row_number: 1,
          sort_order: 1
        })
      ];
    });

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("preview 행이 2개로 모호하여 복원을 중단했습니다");
  });

  // --- C01: 대상 운영 설정 보존 및 업무 규칙 복원 ---
  it("C01: should preserve existing operating settings (patch note/skip version/existing marker) and restore business rule keys from JSON", async () => {
    setupTestEnvironment();
    const liveDb = getSqliteDatabase()!;
    liveDb.prepare("INSERT OR REPLACE INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)").run("update_last_seen_patch_note_version", "v1.5.0", "2026-09-01T00:00:00.000Z");
    liveDb.prepare("INSERT OR REPLACE INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)").run("update_last_skipped_version", "v1.4.0", "2026-09-01T00:00:00.000Z");
    liveDb.prepare("INSERT OR REPLACE INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)").run("substitute_allowance_policy_reparse_marker", "2026-09-10T12:00:00.000Z", "2026-09-10T12:00:00.000Z");

    const { filePath, sha256 } = await createBaselineBackupFile("c01-operating.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      const nightLimitRow = settings.find((r) => r.setting_key === "schedule_consecutive_night_limit");
      if (nightLimitRow) nightLimitRow.value = "5";
      const patchRow = settings.find((r) => r.setting_key === "update_last_seen_patch_note_version");
      if (patchRow) patchRow.value = "v9.9.9";
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    const previewSettingsImpact = preview.tableImpacts.find((t) => t.tableName === "app_setting_entries");
    expect(previewSettingsImpact).toBeDefined();

    const result = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: sha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    const resultSettingsImpact = result.tableResults.find((t) => t.tableName === "app_setting_entries");
    expect(resultSettingsImpact?.nextRowCount).toBe(previewSettingsImpact?.nextRowCount);

    const afterDb = getSqliteDatabase()!;
    const rows = afterDb.prepare("SELECT setting_key, value FROM app_setting_entries").all() as Array<{ setting_key: string; value: string }>;
    const settingMap = new Map(rows.map((r) => [r.setting_key, r.value]));

    expect(settingMap.get("update_last_seen_patch_note_version")).toBe("v1.5.0");
    expect(settingMap.get("update_last_skipped_version")).toBe("v1.4.0");
    expect(settingMap.get("substitute_allowance_policy_reparse_marker")).toBe("2026-09-10T12:00:00.000Z");
    expect(settingMap.get("schedule_consecutive_night_limit")).toBe("5");
  });

  it("C01: should NOT create optional operating keys when absent from target device DB", async () => {
    setupTestEnvironment();
    const liveDb = getSqliteDatabase()!;
    liveDb.prepare("DELETE FROM app_setting_entries WHERE setting_key IN ('update_last_seen_patch_note_version', 'update_last_skipped_version', 'substitute_allowance_policy_reparse_marker')").run();

    const { filePath, sha256 } = await createBaselineBackupFile("c01-no-optional.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      settings.push({ setting_key: "update_last_seen_patch_note_version", value: "v9.9.9", updated_at: "2026-09-01T00:00:00.000Z" });
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: sha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    const afterDb = getSqliteDatabase()!;
    const rows = afterDb.prepare("SELECT setting_key, value FROM app_setting_entries").all() as Array<{ setting_key: string; value: string }>;
    const settingMap = new Map(rows.map((r) => [r.setting_key, r.value]));

    expect(settingMap.has("update_last_seen_patch_note_version")).toBe(false);
    expect(settingMap.has("update_last_skipped_version")).toBe(false);
    expect(settingMap.has("substitute_allowance_policy_reparse_marker")).toBe(false);
  });

  it("C01: should generate new reparse marker when policy date is changed", async () => {
    setupTestEnvironment();
    const { filePath, sha256 } = await createBaselineBackupFile("c01-policy-changed.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      const policyRow = settings.find((r) => r.setting_key === "substitute_allowance_policy_effective_from");
      if (policyRow) {
        policyRow.value = "2025-01-01";
      }
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: sha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    const afterDb = getSqliteDatabase()!;
    const markerRow = afterDb.prepare("SELECT value FROM app_setting_entries WHERE setting_key = 'substitute_allowance_policy_reparse_marker'").get() as { value: string } | undefined;
    expect(markerRow).toBeDefined();
    expect(markerRow?.value).toBeTruthy();
  });

  // --- C02: JSON 데이터 유효성 및 행/열 무결성 검증 ---
  it("C02: should reject backup containing unknown tables (e.g. 41st table) in check and preview", async () => {
    const { filePath } = await createBaselineBackupFile("c02-unknown-table.json", (tables) => {
      (tables as Record<string, unknown[]>).unknown_extra_table = [{ id: "extra-1", col: "val" }];
    });

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("정규 스키마와 일치하지 않습니다");
  });

  it("C02: should reject backup when app_setting_entries value is a number (e.g. 3) in check and preview (execution blocked without token)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-setting-number-val.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      const row = settings.find((r) => r.setting_key === "schedule_consecutive_night_limit");
      if (row) {
        row.value = 3; // number instead of string "3"
      }
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    // 1. checkDatabaseMigrationRequirements: isReady false, status check-failed
    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("문자열"))).toBe(true);

    // 2. previewDatabaseMigrationUpdate: throw error
    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("문자열");

    // Live DB unmodified
    const liveDbAfter = getSqliteDatabase()!;
    const fpAfter = computeDatabaseContentFingerprint(liveDbAfter);
    expect(fpAfter).toBe(fpBefore);
  });

  it("C02: should reject backup when sites row is missing updated_at in check and preview (execution blocked without token)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-missing-updated-at.json", (tables) => {
      tables.sites = [
        {
          id: "site-no-updated-at",
          site_code: "S01",
          name: "지점1",
          customer_name: "고객사1",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01"
          // updated_at missing!
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    // 1. checkDatabaseMigrationRequirements: isReady false, status check-failed
    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("누락 컬럼: updated_at"))).toBe(true);

    // 2. previewDatabaseMigrationUpdate: throw error
    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("누락 컬럼: updated_at");

    // Live DB unmodified
    const liveDbAfter = getSqliteDatabase()!;
    const fpAfter = computeDatabaseContentFingerprint(liveDbAfter);
    expect(fpAfter).toBe(fpBefore);
  });

  it("C02: should reject backup when sites row has mystery_col in check and preview (execution blocked without token)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-unknown-col.json", (tables) => {
      tables.sites = [
        {
          id: "site-extra-col",
          site_code: "S01",
          name: "지점1",
          customer_name: "고객사1",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01",
          mystery_col: "unknown_value"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    // 1. checkDatabaseMigrationRequirements: isReady false, status check-failed
    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("알 수 없는 컬럼: mystery_col"))).toBe(true);

    // 2. previewDatabaseMigrationUpdate: throw error
    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("알 수 없는 컬럼: mystery_col");

    // Live DB unmodified
    const liveDbAfter = getSqliteDatabase()!;
    const fpAfter = computeDatabaseContentFingerprint(liveDbAfter);
    expect(fpAfter).toBe(fpBefore);
  });

  it("C02: should reject backup when subsequent row has extra or missing columns", async () => {
    const { filePath } = await createBaselineBackupFile("c02-extra-col.json", (tables) => {
      tables.sites = [
        { id: "site-1", site_code: "S01", name: "지점1", customer_name: "고객1", status: "active", timezone: "Asia/Seoul", deleted_at: null, created_at: "2026-01-01", updated_at: "2026-01-01" },
        { id: "site-2", site_code: "S02", name: "지점2", customer_name: "고객2", status: "active", timezone: "Asia/Seoul", deleted_at: null, created_at: "2026-01-01", updated_at: "2026-01-01", extra_column_bad: "surprise" }
      ];
    });

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("알 수 없는 컬럼: extra_column_bad");
  });

  it("C02: should reject non-integer, non-positive or invalid business rule numbers", async () => {
    const { filePath } = await createBaselineBackupFile("c02-bad-number.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      const row = settings.find((r) => r.setting_key === "schedule_consecutive_night_limit");
      if (row) row.value = "0";
    });

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.details.some((d) => d.includes("1 이상 정수"))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("1 이상 정수");
  });

  it("C02: should reject non-existent calendar dates (e.g. 2026-02-30)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-bad-date.json", (tables) => {
      const settings = tables.app_setting_entries as Array<Record<string, unknown>>;
      const row = settings.find((r) => r.setting_key === "substitute_allowance_policy_effective_from");
      if (row) row.value = "2026-02-30";
    });

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("존재하지 않는 달력일");
  });


  it.each([1, 2])("restores legacy JSON version %i with an empty cancellation archive", async version => {
    const { filePath } = await createBaselineBackupFile(`legacy-cancellation-${version}.json`, (tables, parsed) => {
      parsed!.schemaVersion = version;
      delete tables.performance_return_history;
      if (version === 1) { delete tables.policy_revisions; delete tables.policy_events; }
    });
    expect(checkDatabaseMigrationRequirements({ userDataPath, backupFilePath: filePath, env }).isReady).toBe(true);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: filePath, env });
    const result = await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: filePath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    expect(result.tableResults).toHaveLength(43);
    expect(getSqliteDatabase()!.prepare("SELECT * FROM performance_return_history").all()).toEqual([]);
  });

  // --- C02: 43표 496열 전체 계약 정합성 및 타입/NULL 엄격 검증 (§4.2, §4.5) ---
  it("C02: should verify 43 tables / 498 columns contract against isolated DB PRAGMA table_info", async () => {
    const inspectDbDir = path.resolve(testRoot, "pragma-inspect");
    mkdirSync(inspectDbDir, { recursive: true });
    const inspectDbPath = path.resolve(inspectDbDir, "inspect.sqlite");
    if (existsSync(inspectDbPath)) rmSync(inspectDbPath, { force: true });

    const inspectStorage = initializeSqliteStorage({
      dbPath: inspectDbPath,
      userDataPath: inspectDbDir,
      env: { DATA_DIR: inspectDbDir }
    });
    const inspectDb = inspectStorage.database;

    const tables = (inspectDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables.length).toBe(43);

    const schemaInfo: Record<string, Array<{ name: string; type: string; notnull: number }>> = {};
    let totalCols = 0;
    let textCols = 0;
    let intCols = 0;
    let realCols = 0;
    let notNullCols = 0;

    for (const t of tables) {
      const cols = inspectDb.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string; type: string; notnull: number }>;
      schemaInfo[t] = cols;
      totalCols += cols.length;
      for (const c of cols) {
        const type = c.type.toUpperCase();
        if (type.includes("INT")) intCols++;
        else if (type.includes("REAL")) realCols++;
        else textCols++;
        if (c.notnull === 1) notNullCols++;
      }
    }

    // 기존 496열을 유지하고 근무표 원본 확인값과 게시 시각만 선택 열로 확장한다.
    expect(schemaInfo.monthly_schedules.map(c=>c.name)).toEqual([
      "id","site_id","schedule_month","pattern_id","generated_at","generated_by","template_version_id","simulation_json"
    ]);
    expect(schemaInfo.monthly_schedules.at(-1)).toMatchObject({name:"simulation_json",type:"TEXT",notnull:0});
    expect(schemaInfo.schedule_plan_exports.map(c=>c.name)).toEqual([
      "id","schedule_id","schedule_month","site_name","pattern_name","template_version_id","template_version_label",
      "output_file_name","output_path","update_count","publish_status","published_path","exported_at","output_sha256","published_at"
    ]);
    expect(schemaInfo.schedule_plan_exports.slice(-2)).toMatchObject([
      {name:"output_sha256",type:"TEXT",notnull:0,dflt_value:null,pk:0},
      {name:"published_at",type:"TEXT",notnull:0,dflt_value:null,pk:0}
    ]);
    expect(totalCols).toBe(498);
    expect(textCols).toBe(419);
    expect(intCols).toBe(73);
    expect(realCols).toBe(6);
    expect(notNullCols).toBe(297);

    initializePolicyHistory(inspectDb);
    const policyTables = Object.fromEntries(["policy_revisions", "policy_events"].map(table => [table, inspectDb.prepare(`SELECT * FROM ${table}`).all()]));

    closeSqliteStorage();
    rmSync(inspectDbDir, { recursive: true, force: true });

    // 기본 40표 fixture (39표 빈 배열, app_setting_entries는 유효한 6개 업무 설정)
    const validBusinessSettings = [
      { setting_key: "schedule_consecutive_night_limit", value: "2", updated_at: "2026-01-01T00:00:00.000Z" },
      { setting_key: "schedule_minimum_rest_minutes", value: "660", updated_at: "2026-01-01T00:00:00.000Z" },
      { setting_key: "schedule_require_weekly_holiday", value: "true", updated_at: "2026-01-01T00:00:00.000Z" },
      { setting_key: "schedule_weekly_max_minutes", value: "3120", updated_at: "2026-01-01T00:00:00.000Z" },
      { setting_key: "substitute_allowance_policy_effective_from", value: "2026-01-01", updated_at: "2026-01-01T00:00:00.000Z" },
      { setting_key: "changed_slot_priority_effective_from", value: "2026-01-01", updated_at: "2026-01-01T00:00:00.000Z" }
    ];

    const baseTables: Record<string, unknown[]> = {};
    for (const t of tables) {
      if (t === "app_setting_entries") {
        baseTables[t] = [...validBusinessSettings];
      } else if (t === "policy_revisions" || t === "policy_events") {
        baseTables[t] = policyTables[t];
      } else {
        baseTables[t] = [];
      }
    }

    // Windows에서 파일 하나를 매번 덮어쓰고 즉시 다시 열 때 발생하는 지연을 피한다.
    // 실제 JSON 파일과 공개 복원 검사를 모든 사례에 그대로 사용한다.
    const cases: Array<() => void> = [];
    const dir = path.join(testRoot, "contract-check");
    mkdirSync(dir, { recursive: true });
    const stage = (obj: Record<string, unknown[]>, verify: (result: ReturnType<typeof checkDatabaseMigrationRequirements>) => void) => {
      const backupFilePath = path.join(dir, `${cases.length}.json`);
      writeFileSync(backupFilePath, JSON.stringify({
        schemaVersion: 3, sourceType: "sqlite-json", createdAt: new Date().toISOString(), tables: obj
      }));
      cases.push(() => verify(checkDatabaseMigrationRequirements({ backupFilePath })));
    };

    // 각 표와 열의 타입 및 NOT NULL 위반 검사
    for (const t of tables) {
      if (t === "app_setting_entries") continue; // 업무 설정은 전용 테스트로 검증

      const cols = schemaInfo[t];
      const validRow: Record<string, unknown> = {};
      for (const c of cols) {
        const type = c.type.toUpperCase();
        if (type.includes("INT") || type.includes("REAL")) {
          validRow[c.name] = 1;
        } else {
          validRow[c.name] = c.notnull === 1 ? "valid_str" : null;
        }
      }
      if (t === "policy_revisions" || t === "policy_events") Object.assign(validRow, baseTables[t][0]);
      if (t === "performance_return_history") {
        const originalFile = Object.fromEntries(schemaInfo.performance_files.map(column => [column.name, column.type.includes("INT") || column.type.includes("REAL") ? 1 : column.notnull ? "valid_str" : null]));
        originalFile.id = "valid_str"; originalFile.directory_type = "approved";
        const snapshot = JSON.stringify({version:1, actor:{userId:"valid_str",loginId:"admin",displayName:"valid_str",role:"admin"}, tables:{performance_files:[originalFile],performance_entries:[],performance_approvals:[],allowance_calculations:[],allowance_calculation_items:[],allowance_approvals:[]}});
        Object.assign(validRow, {occurred_at:new Date().toISOString(), snapshot_json:snapshot, snapshot_sha256:createHash("sha256").update(snapshot).digest("hex")});
      }
      const withRow = (row: Record<string, unknown>) => ({ ...baseTables, [t]: [row, ...baseTables[t].slice(1)] });

      // 1. 해당 표에 완전한 합성 1행을 넣었을 때 check 통과
      stage(withRow(validRow), result => expect(result.isReady).toBe(true));

      // 2. 각 열의 타입 위반과 NOT NULL 위반을 모두 거절하고 표·열 이름을 명시한다.
      for (const c of cols) {
        const isNum = c.type.toUpperCase().includes("INT") || c.type.toUpperCase().includes("REAL");
        const rejectColumn = (result: ReturnType<typeof checkDatabaseMigrationRequirements>) => {
          expect(result.isReady).toBe(false);
          expect(result.status).toBe("check-failed");
          expect(result.details.some(d => d.includes(t) && d.includes(c.name))).toBe(true);
        };
        stage(withRow({ ...validRow, [c.name]: isNum ? "bad_str" : 99999 }), rejectColumn);
        if (c.notnull === 1) stage(withRow({ ...validRow, [c.name]: null }), rejectColumn);
      }

      // 3. 표별 열 누락 시험
      const missingColRow = { ...validRow };
      delete missingColRow[cols[0].name];
      stage(withRow(missingColRow), result => {
        expect(result.isReady).toBe(false);
        expect(result.details.some(d => d.includes("누락 컬럼"))).toBe(true);
      });

      // 4. 표별 열 추가 시험
      stage(withRow({ ...validRow, mystery_extra_column: "extra" }), result => {
        expect(result.isReady).toBe(false);
        expect(result.details.some(d => d.includes("알 수 없는 컬럼"))).toBe(true);
      });
    }

    const settings = schemaInfo.app_setting_entries;
    expect(cases).toHaveLength(3 * (tables.length - 1) + totalCols - settings.length +
      notNullCols - settings.filter(c => c.notnull === 1).length);
    try {
      for (const run of cases) run();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C02: should reject sites.id=42 (number in TEXT column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-sites-id-42.json", (tables) => {
      tables.sites = [
        {
          id: 42, // number instead of string
          site_code: "S01",
          name: "지점1",
          customer_name: "고객사1",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("sites") && d.includes("id") && (d.includes("TEXT") || d.includes("문자열")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("TEXT");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02: should reject sites.id={bad: 'object'} (object in TEXT column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-sites-id-object.json", (tables) => {
      tables.sites = [
        {
          id: { bad: "object" }, // object instead of string
          site_code: "S01",
          name: "지점1",
          customer_name: "고객사1",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("sites") && d.includes("id") && (d.includes("TEXT") || d.includes("문자열")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("TEXT");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02: should reject NOT NULL violation when null is provided to non-nullable column in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-not-null-violation.json", (tables) => {
      tables.sites = [
        {
          id: "site-1",
          site_code: null, // NOT NULL column given null!
          name: "지점1",
          customer_name: null, // customer_name is nullable (allowed)
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("sites") && d.includes("site_code") && d.includes("NOT NULL"))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("NOT NULL");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02: should reject type violation in subsequent rows (e.g. 2nd row)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-bad-second-row.json", (tables) => {
      tables.sites = [
        {
          id: "site-1",
          site_code: "S01",
          name: "지점1",
          customer_name: "고객1",
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        },
        {
          id: "site-2",
          site_code: "S02",
          name: "지점2",
          customer_name: "고객2",
          status: 12345, // 2nd row has invalid number in TEXT column
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("2번째 행") && d.includes("status"))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("2번째 행");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02-T1: should reject sites.id=true (boolean in TEXT column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-t1-text-bool.json", (tables) => {
      tables.sites = [
        {
          id: true, // boolean in TEXT column
          site_code: "S01",
          name: "지점1",
          customer_name: null,
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("sites") && d.includes("id") && (d.includes("TEXT") || d.includes("문자열")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("TEXT");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02-T1: should reject employee_site_assignments.sort_order={bad: 'object'} (object in INTEGER column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-t1-int-obj.json", (tables) => {
      tables.employee_site_assignments = [
        {
          id: "assign-1",
          employee_id: "emp-1",
          employment_period_id: null,
          site_id: "site-1",
          team_name: null,
          shift_group: null,
          sort_order: { bad: "object" }, // object in INTEGER column
          start_date: "2026-01-01",
          end_date: null,
          status: "active",
          created_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("employee_site_assignments") && d.includes("sort_order") && (d.includes("INTEGER") || d.includes("숫자")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("INTEGER");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02-T1: should reject employee_site_assignments.sort_order=false (boolean in INTEGER column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-t1-int-bool.json", (tables) => {
      tables.employee_site_assignments = [
        {
          id: "assign-1",
          employee_id: "emp-1",
          employment_period_id: null,
          site_id: "site-1",
          team_name: null,
          shift_group: null,
          sort_order: false, // boolean in INTEGER column
          start_date: "2026-01-01",
          end_date: null,
          status: "active",
          created_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("employee_site_assignments") && d.includes("sort_order") && (d.includes("INTEGER") || d.includes("숫자")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("INTEGER");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02-T1: should reject allowance_calculation_items.multiplier={bad: 'object'} (object in REAL column) in check, preview, and keep live DB intact", async () => {
    const { filePath } = await createBaselineBackupFile("c02-t1-real-obj.json", (tables) => {
      tables.allowance_calculation_items = [
        {
          id: "item-1",
          calculation_id: "calc-1",
          allowance_code: "OT",
          work_minutes: 120,
          multiplier: { bad: "object" }, // object in REAL column
          amount: 15000,
          detail_json: null
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("allowance_calculation_items") && d.includes("multiplier") && (d.includes("REAL") || d.includes("숫자")))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("REAL");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02: should reject invalid types in INTEGER and REAL columns (string, object, boolean)", async () => {
    const { filePath } = await createBaselineBackupFile("c02-bad-number-types.json", (tables) => {
      tables.employee_site_assignments = [
        {
          id: "assign-1",
          employee_id: "emp-1",
          employment_period_id: null,
          site_id: "site-1",
          team_name: null,
          shift_group: null,
          sort_order: "first", // string in INTEGER column
          start_date: "2026-01-01",
          end_date: null,
          status: "active",
          created_at: "2026-01-01"
        }
      ];
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(false);
    expect(check.status).toBe("check-failed");
    expect(check.details.some((d) => d.includes("sort_order") && d.includes("INTEGER"))).toBe(true);

    expect(() =>
      previewDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        env
      })
    ).toThrow("INTEGER");

    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  it("C02: should permit floating-point numbers in INTEGER declared columns as observed in real V3 data", async () => {
    const { filePath } = await createBaselineBackupFile("c02-v3-float-in-int.json", (tables) => {
      // V3 INTEGER 선언 열의 실제 소수 데이터 패턴 재현
      tables.wage_rates = [
        {
          id: "wage-1",
          employee_id: "emp-1",
          employment_period_id: null,
          hourly_rate: 12500.5, // float in INTEGER declared column
          effective_from: "2026-01-01",
          effective_to: null,
          reason: "테스트",
          created_at: "2026-01-01"
        }
      ];
      tables.allowance_calculation_items = [
        {
          id: "item-1",
          calculation_id: "calc-1",
          allowance_code: "OT",
          work_minutes: 120,
          multiplier: 1.5,
          amount: 25410.75, // float in INTEGER declared column
          detail_json: null
        }
      ];
    });

    const check = checkDatabaseMigrationRequirements({ backupFilePath: filePath });
    expect(check.isReady).toBe(true);
    expect(check.status).toBe("ready");

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });
    expect(preview.sourceType).toBe("json");
  });

  it("C02: should block execution with modified corrupted backup file via previewToken SHA mismatch and preserve live DB and pre-backup", async () => {
    setupTestEnvironment();
    const { filePath, sha256 } = await createBaselineBackupFile("c02-tampered-execute.json", (tables) => {
      tables.sites = [
        {
          id: "site-valid",
          site_code: "S-VALID",
          name: "정상지점",
          customer_name: null,
          status: "active",
          timezone: "Asia/Seoul",
          deleted_at: null,
          created_at: "2026-01-01",
          updated_at: "2026-01-01"
        }
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    const liveDbBefore = getSqliteDatabase()!;
    const fpBefore = computeDatabaseContentFingerprint(liveDbBefore);

    // C02-T2: 실행 직전 dataDir/backups/json 파일명 및 바이트 SHA-256 스냅샷
    const backupJsonDir = path.resolve(dataDir, "backups", "json");
    const getBackupSnapshot = () => {
      if (!existsSync(backupJsonDir)) return [];
      const files = readdirSync(backupJsonDir).filter((f) => f.endsWith(".json")).sort();
      return files.map((file) => {
        const fullPath = path.resolve(backupJsonDir, file);
        const bytes = readFileSync(fullPath);
        const hash = crypto.createHash("sha256").update(bytes).digest("hex");
        return { file, hash };
      });
    };

    const backupSnapshotBefore = getBackupSnapshot();

    // 미리보기 토큰 발급 후 백업 파일에 불량 값(sites.id=42)을 주입하여 변조
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    parsed.tables.sites[0].id = 42;
    writeFileSync(filePath, JSON.stringify(parsed, null, 2), "utf8");

    // 실행 시도 시 SHA 불일치로 차단 (실행 단계 셀 타입 직접 검사가 아닌 실시간 파일 SHA 대조로 차단)
    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        backupSha256: sha256,
        previewToken: preview.previewToken,
        confirmationText: "교체",
        env
      })
    ).rejects.toThrow("미리보기 이후 백업 파일이 변경되었습니다");

    // C02-T2: 실행 직후 백업 파일명 및 바이트 SHA-256 불변 단언 (기존 파일 불변 및 새 사전 백업 미생성)
    const backupSnapshotAfter = getBackupSnapshot();
    expect(backupSnapshotAfter).toEqual(backupSnapshotBefore);

    // 라이브 DB 내용 불변 단언
    const liveDbAfter = getSqliteDatabase()!;
    expect(computeDatabaseContentFingerprint(liveDbAfter)).toBe(fpBefore);
  });

  // --- C03: 지문 구분자 충돌 방지 및 await 중 DB 쓰기 감지 ---
  it("C03: should prevent delimiter collision in database fingerprint calculation", () => {
    const db1 = new DatabaseSync(":memory:");
    db1.exec("CREATE TABLE test_tab (a TEXT, b TEXT);");
    db1.prepare("INSERT INTO test_tab (a, b) VALUES (?, ?)").run("x;b=y", "z");

    const db2 = new DatabaseSync(":memory:");
    db2.exec("CREATE TABLE test_tab (a TEXT, b TEXT);");
    db2.prepare("INSERT INTO test_tab (a, b) VALUES (?, ?)").run("x", "y;b=z");

    const fp1 = computeDatabaseContentFingerprint(db1);
    const fp2 = computeDatabaseContentFingerprint(db2);

    expect(fp1).not.toBe(fp2);
    db1.close();
    db2.close();
  });

  it("C03: should reject restore if live database is modified before runDatabaseMigrationUpdate call", async () => {
    setupTestEnvironment();
    const { filePath, sha256 } = await createBaselineBackupFile("c03-before-call-write.json", (tables) => {
      tables.sites = [
        {
          id: "site-ok", site_code: "S-OK", name: "지점OK", customer_name: "고객OK",
          status: "active", timezone: "Asia/Seoul", deleted_at: null, created_at: "2026-01-01", updated_at: "2026-01-01"
        }
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    // Modify live DB before calling runDatabaseMigrationUpdate
    const liveDb = getSqliteDatabase()!;
    liveDb.prepare("INSERT INTO sites (id, site_code, name, status, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("site-before-call", "PRECALL", "사전쓰기", "active", "Asia/Seoul", "2026-09-27", "2026-09-27");

    await expect(
      runDatabaseMigrationUpdate({
        userDataPath,
        backupFilePath: filePath,
        backupSha256: sha256,
        previewToken: preview.previewToken,
        confirmationText: "교체",
        env
      })
    ).rejects.toThrow("미리보기 이후 데이터베이스 내용이 변경되었습니다");

    const checkDb = getSqliteDatabase()!;
    const insertedSite = checkDb.prepare("SELECT id FROM sites WHERE id = 'site-before-call'").get();
    expect(insertedSite).toBeDefined();
  });

  it("C03: should abort restore if live database is modified during pre-backup await and preserve inserted rows", async () => {
    setupTestEnvironment();
    const { filePath, sha256 } = await createBaselineBackupFile("c03-await-write.json", (tables) => {
      tables.sites = [
        {
          id: "site-ok", site_code: "S-OK", name: "지점OK", customer_name: "고객OK",
          status: "active", timezone: "Asia/Seoul", deleted_at: null, created_at: "2026-01-01", updated_at: "2026-01-01"
        }
      ];
    });

    const preview = previewDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      env
    });

    // Start restore asynchronously (reaches pre-backup await)
    const restorePromise = runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: filePath,
      backupSha256: sha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });

    // Synchronously insert a row into live database during pre-backup await
    const liveDb = getSqliteDatabase()!;
    liveDb.prepare("INSERT INTO sites (id, site_code, name, status, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("site-during-await", "CONCURRENT", "동시쓰기", "active", "Asia/Seoul", "2026-09-27", "2026-09-27");

    await expect(restorePromise).rejects.toThrow(
      "사전 백업 진행 중 데이터베이스 내용이 변경되었습니다"
    );

    const checkDb = getSqliteDatabase()!;
    const concurrentSite = checkDb.prepare("SELECT id FROM sites WHERE id = 'site-during-await'").get();
    expect(concurrentSite).toBeDefined();
  });
  it.each([false, true])("restores employee email and legacy backups without that column (email=%s)", async (hasEmail) => {
    const { filePath } = await createBaselineBackupFile(`employee-email-${hasEmail}.json`, (tables, parsed) => {
      if (!hasEmail && parsed) {
        parsed.schemaVersion = 1;
        delete tables.performance_return_history;
        delete tables.policy_revisions;
        delete tables.policy_events;
        parsed.tableCount = Object.keys(tables).length;
      }
      tables.employees = [{ id: "email-restore", employee_code: "EMAIL-RESTORE", name: "백업 인력", contact: "010-0000-1001", rank: "사원", employment_type: "정규", status: "active", hire_date: "2023-01-01", retire_date: null, deleted_at: null, created_at: "2023-01-01T00:00:00Z", updated_at: null, ...(hasEmail ? { email: "restore@example.invalid" } : {}) }];
    });
    const preview = previewDatabaseMigrationUpdate({ backupFilePath: filePath, userDataPath, env });
    await runDatabaseMigrationUpdate({ backupFilePath: filePath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체", userDataPath, env });
    expect(getSqliteDatabase()!.prepare("SELECT name, contact, email FROM employees WHERE id = ?").get("email-restore")).toEqual({ name: "백업 인력", contact: "010-0000-1001", email: hasEmail ? "restore@example.invalid" : null });
    const backup = await runDatabaseBackupNow({ userDataPath, env });
    const exported = JSON.parse(readFileSync(backup.jsonBackupPath, "utf8"));
    expect(exported.tables.employees.find((row: { id: string }) => row.id === "email-restore").email).toBe(hasEmail ? "restore@example.invalid" : null);
  });

  it("R1/R2/R3/P1: native V1 auto-assigns deterministic LEGACY-UNKNOWN codes without auto-linking by name, separates foreign logical_key, preserves money & preview consistency", async () => {
    const source = await createNativeLegacyV1Backup("v1-auto-temp-codes.json", (tables) => {
      tables.employees = [
        {
          id: "emp-real",
          employee_code: "EMP-900",
          name: "김동명",
          contact: "010-1000-0001",
          rank: "사원",
          employment_type: "정규",
          status: "active",
          hire_date: "2020-01-01",
          retire_date: null,
          deleted_at: null,
          created_at: "2020-01-01T00:00:00.000Z",
          updated_at: null
        },
        {
          id: "emp-other",
          employee_code: "EMP-901",
          name: "타인정상",
          contact: "010-1000-0002",
          rank: "사원",
          employment_type: "정규",
          status: "active",
          hire_date: "2020-01-01",
          retire_date: null,
          deleted_at: null,
          created_at: "2020-01-01T00:00:00.000Z",
          updated_at: null
        }
      ];
      tables.performance_files = [
        createValidPerformanceFile({
          id: "file-unambiguous",
          entry_count: 5,
          approved_entry_count: 2,
          warning_count: 0,
          preview_json: JSON.stringify([
            { 근무지: "본사", 직원명: "박직접", 근무날짜: "2024-08-10", 사번: "" },
            { 근무지: "본사", 직원명: "김동명", 근무날짜: "2024-08-11", 사번: "" },
            { 근무지: "유성", 직원명: "김동명", 근무날짜: "2024-08-12", 사번: "" }
          ])
        }),
        createValidPerformanceFile({
          id: "file-ambiguous",
          entry_count: 2,
          approved_entry_count: 0,
          warning_count: 0,
          preview_json: JSON.stringify([
            { 근무지: "SK증권", 직원명: "모호인", 근무날짜: "2024-08-15", 사번: "" },
            { 근무지: "SK증권", 직원명: "모호인", 근무날짜: "2024-08-15", 사번: "" }
          ])
        })
      ];
      tables.performance_entries = [
        createValidPerformanceEntry({
          id: "entry-real",
          performance_file_id: "file-unambiguous",
          logical_key: "foreign-slot-key",
          employee_code: "EMP-901",
          employee_name: "타인정상",
          work_date: "2024-08-09",
          site_name: "본사"
        }),
        createValidPerformanceEntry({
          id: "entry-direct",
          performance_file_id: "file-unambiguous",
          logical_key: "key-direct",
          employee_code: "",
          employee_name: "박직접",
          work_date: "2024-08-10",
          site_name: "본사"
        }),
        createValidPerformanceEntry({
          id: "entry-homonym-1",
          performance_file_id: "file-unambiguous",
          logical_key: "foreign-slot-key",
          employee_code: "",
          employee_name: "김동명",
          work_date: "2024-08-11",
          site_name: "본사"
        }),
        createValidPerformanceEntry({
          id: "entry-homonym-2",
          performance_file_id: "file-unambiguous",
          logical_key: "foreign-slot-key",
          employee_code: "",
          employee_name: "김동명",
          work_date: "2024-08-12",
          site_name: "유성"
        }),
        createValidPerformanceEntry({
          id: "entry-ambiguous-1",
          performance_file_id: "file-ambiguous",
          logical_key: "key-ambig-1",
          employee_code: "",
          employee_name: "모호인",
          work_date: "2024-08-15",
          site_name: "SK증권"
        }),
        createValidPerformanceEntry({
          id: "entry-pool-flag",
          performance_file_id: "file-ambiguous",
          logical_key: "key-pool-1",
          employee_code: "",
          employee_name: "풀플래그",
          work_date: "2024-08-15",
          is_pool_worker: 1
        }),
        createValidPerformanceEntry({
          id: "entry-pool-name",
          performance_file_id: "file-unambiguous",
          logical_key: "key-pool-2",
          employee_code: "",
          employee_name: "홍풀(P)",
          work_date: "2024-08-13",
          is_pool_worker: 0
        }),
        createValidPerformanceEntry({
          id: "entry-bp-name",
          performance_file_id: "file-unambiguous",
          logical_key: "key-bp-1",
          employee_code: "",
          employee_name: "BP(정비피)",
          work_date: "2024-08-14",
          is_pool_worker: 0
        })
      ];
      tables.performance_approvals = [
        createValidPerformanceApproval({
          id: "ap-real",
          file_id: "file-unambiguous",
          entry_id: "entry-real",
          logical_key: "foreign-slot-key",
          employee_code: "EMP-901",
          employee_name: "타인정상",
          work_date: "2024-08-09",
          snapshot_json: JSON.stringify({ entry: { id: "entry-real", employeeCode: "EMP-901", employeeName: "타인정상", workDate: "2024-08-09" } })
        }),
        createValidPerformanceApproval({
          id: "ap-direct",
          file_id: "file-unambiguous",
          entry_id: "entry-direct",
          logical_key: "key-direct",
          employee_code: "",
          employee_name: "박직접",
          work_date: "2024-08-10",
          snapshot_json: JSON.stringify({ entry: { id: "entry-direct", employeeCode: "", employeeName: "박직접", workDate: "2024-08-10" } })
        })
      ];
      tables.hidden_approved_performance_rows = [
        {
          id: "hidden-direct",
          approval_id: "ap-direct",
          logical_key: "key-direct",
          file_id: "file-unambiguous",
          entry_id: "entry-direct",
          hidden_at: "2024-08-17T00:00:00.000Z",
          hidden_by: "admin",
          hidden_by_name: "관리자"
        }
      ];
      tables.allowance_calculations = [
        {
          id: "calc-direct",
          performance_approval_id: "ap-direct",
          performance_entry_id: "entry-direct",
          calculation_version: 1,
          status: "approved",
          file_id: "file-unambiguous",
          file_name: "test.xlsx",
          site_name: "본사",
          employee_code: "",
          employee_name: "박직접",
          employee_rank: "사원",
          work_date: "2024-08-10",
          work_type: "holiday",
          hourly_rate: 10000,
          rate_version_id: "rate-1",
          rate_version_label: "v1",
          total_work_minutes: 480,
          base_work_minutes: 480,
          overtime_minutes: 0,
          night_minutes: 0,
          holiday_minutes: 0,
          substitute_minutes: 0,
          total_allowance_amount: 145000,
          early_payout_date: null,
          signature: "sig-preserve",
          snapshot_json: "{}",
          created_at: "2024-08-16T01:00:00.000Z"
        }
      ];
      tables.allowance_approvals = [
        {
          id: "aa-direct",
          calculation_id: "calc-direct",
          work_month: "2024-08",
          site_name: "본사",
          employee_code: "",
          employee_name: "박직접",
          work_date: "2024-08-10",
          work_type: "holiday",
          decision: "approved",
          processed_at: "2024-08-16T02:00:00.000Z",
          processed_by: "admin",
          processed_by_name: "관리자",
          comment: null
        }
      ];
    });

    const originalBytes = readFileSync(source.filePath);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: source.filePath, env });
    expect(preview.pendingLegacyIdentityCount).toBe(4);
    expect(preview.warningMessages.some((m) => m.includes("4건") && m.includes("LEGACY-UNKNOWN-"))).toBe(true);

    const summary = await runDatabaseMigrationUpdate({
      userDataPath,
      backupFilePath: source.filePath,
      backupSha256: preview.backupSha256,
      previewToken: preview.previewToken,
      confirmationText: "교체",
      env
    });
    expect(summary.pendingLegacyIdentityCount).toBe(4);
    expect(summary.warningMessages.some((m) => m.includes("4건") && m.includes("LEGACY-UNKNOWN-"))).toBe(true);
    expect(readFileSync(source.filePath).equals(originalBytes)).toBe(true);

    const db = getSqliteDatabase()!;
    expect(db.prepare("SELECT COUNT(*) AS n FROM performance_entries").get()).toEqual({ n: 8 });
    expect(db.prepare("SELECT employee_code FROM performance_entries WHERE id = 'entry-pool-flag'").get()).toEqual({ employee_code: "" });
    expect(db.prepare("SELECT employee_code FROM performance_entries WHERE id = 'entry-pool-name'").get()).toEqual({ employee_code: "" });
    expect(db.prepare("SELECT employee_code FROM performance_entries WHERE id = 'entry-bp-name'").get()).toEqual({ employee_code: "" });

    const directEntry = db.prepare("SELECT employee_code FROM performance_entries WHERE id = 'entry-direct'").get() as { employee_code: string };
    expect(directEntry.employee_code).toMatch(/^LEGACY-UNKNOWN-/);
    expect(db.prepare("SELECT employee_code FROM performance_approvals WHERE id = 'ap-direct'").get()).toEqual({ employee_code: directEntry.employee_code });
    expect(db.prepare("SELECT employee_code, total_allowance_amount, signature FROM allowance_calculations WHERE id = 'calc-direct'").get()).toEqual({
      employee_code: directEntry.employee_code,
      total_allowance_amount: 145000,
      signature: "sig-preserve"
    });
    expect(db.prepare("SELECT employee_code FROM allowance_approvals WHERE id = 'aa-direct'").get()).toEqual({ employee_code: directEntry.employee_code });

    const h1 = db.prepare("SELECT employee_code, logical_key FROM performance_entries WHERE id = 'entry-homonym-1'").get() as { employee_code: string; logical_key: string };
    const h2 = db.prepare("SELECT employee_code, logical_key FROM performance_entries WHERE id = 'entry-homonym-2'").get() as { employee_code: string; logical_key: string };
    expect(h1.employee_code).toMatch(/^LEGACY-UNKNOWN-/);
    expect(h2.employee_code).toMatch(/^LEGACY-UNKNOWN-/);
    expect(h1.employee_code).not.toBe("EMP-900");
    expect(h1.employee_code).not.toBe(h2.employee_code);
    expect(h1.logical_key).not.toBe("foreign-slot-key");
    expect(h2.logical_key).not.toBe("foreign-slot-key");
    expect(h1.logical_key).not.toBe(h2.logical_key);
    expect(db.prepare("SELECT employee_code FROM performance_approvals WHERE id = 'ap-real'").get()).toEqual({ employee_code: "EMP-901" });

    const unambiguousFile = db.prepare("SELECT entry_count, approved_entry_count, preview_json FROM performance_files WHERE id = 'file-unambiguous'").get() as { entry_count: number; approved_entry_count: number; preview_json: string };
    expect(unambiguousFile.entry_count).toBe(5);
    expect(unambiguousFile.approved_entry_count).toBe(2);
    const parsedPreview = JSON.parse(unambiguousFile.preview_json) as Array<Record<string, unknown>>;
    expect(parsedPreview[0]?.["사번"]).toBe(directEntry.employee_code);
    expect(parsedPreview[1]?.["사번"]).toBe(h1.employee_code);
    expect(parsedPreview[2]?.["사번"]).toBe(h2.employee_code);

    // Ambiguous preview rows are NOT overwritten arbitrarily.
    const ambiguousFile = db.prepare("SELECT preview_json FROM performance_files WHERE id = 'file-ambiguous'").get() as { preview_json: string };
    const parsedAmbPreview = JSON.parse(ambiguousFile.preview_json) as Array<Record<string, unknown>>;
    expect(parsedAmbPreview[0]?.["사번"]).toBe("");
    expect(parsedAmbPreview[1]?.["사번"]).toBe("");

    // Resolve ONLY homonym #1 -> homonym #2 remains pending, then re-backup and check remaining pending count = 3.
    const listBefore = listLegacyIdentities();
    const h1Identity = listBefore.find((i) => i.employeeCode === h1.employee_code)!;
    expect(h1Identity.workDates).toEqual(["2024-08-11"]);
    expect(h1Identity.siteNames).toEqual(["본사"]);
    const afterResolve = resolveLegacyIdentity({ identityId: h1Identity.id, employeeCode: "EMP-900", reason: "8월 11일 본사 확인", confirmationText: "연결" }, testAdminSession);
    expect(afterResolve.filter((i) => i.canResolve)).toHaveLength(3);

    const v3Backup = await runDatabaseBackupNow({ userDataPath, env });
    const roundtripPreview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: v3Backup.jsonBackupPath, env });
    expect(roundtripPreview.pendingLegacyIdentityCount).toBe(3);
    const roundtripSummary = await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: v3Backup.jsonBackupPath, backupSha256: roundtripPreview.backupSha256, previewToken: roundtripPreview.previewToken, confirmationText: "교체", env });
    expect(roundtripSummary.pendingLegacyIdentityCount).toBe(3);

    const fingerprint = computeDatabaseContentFingerprint(getSqliteDatabase()!);
    const validBackup = readFileSync(v3Backup.jsonBackupPath, "utf8");
    for (const suffix of ["no-registry", "no-financial-links", "no-financial-links-or-codes"]) {
      const altered = JSON.parse(validBackup);
      const settings = altered.tables.app_setting_entries;
      const setting = settings.find((row: { setting_key: string }) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY);
      expect(setting).toBeDefined();
      if (suffix === "no-registry") {
        altered.tables.app_setting_entries = settings.filter((row: unknown) => row !== setting);
        if (typeof altered.rowCount === "number") altered.rowCount--;
      } else {
        const registry = JSON.parse(setting.value);
        const linked = registry.identities.find((identity: { calculationIds: string[] }) => identity.calculationIds.includes("calc-direct"));
        expect(linked.allowanceReviewIds).toContain("aa-direct");
        linked.calculationIds = [];
        linked.allowanceReviewIds = [];
        setting.value = JSON.stringify(registry);
        if (suffix === "no-financial-links-or-codes") {
          altered.tables.allowance_calculations.find((row: { id: string }) => row.id === "calc-direct").employee_code = "";
          altered.tables.allowance_approvals.find((row: { id: string }) => row.id === "aa-direct").employee_code = "";
        }
      }
      const backupFilePath = path.join(testRoot, suffix + ".json");
      writeFileSync(backupFilePath, JSON.stringify(altered));
      expect(checkDatabaseMigrationRequirements({ backupFilePath }).isReady).toBe(false);
      expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath, env })).toThrow(/사번 연결 기록/);
      expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(fingerprint);
    }
    const padded = JSON.parse(validBackup);
    const identitySetting = padded.tables.app_setting_entries.find(
      (row: { setting_key: string }) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY
    );
    identitySetting.setting_key = " " + LEGACY_IDENTITY_SETTING_KEY + " ";
    const paddedPath = path.join(testRoot, "padded-legacy-setting.json");
    const paddedBytes = JSON.stringify(padded);
    writeFileSync(paddedPath, paddedBytes);
    const paddedPreview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: paddedPath, env });
    expect(paddedPreview.pendingLegacyIdentityCount).toBe(3);
    await runDatabaseMigrationUpdate({
      userDataPath, backupFilePath: paddedPath, env,
      backupSha256: paddedPreview.backupSha256, previewToken: paddedPreview.previewToken, confirmationText: "교체"
    });
    expect(listLegacyIdentities().filter((item) => item.canResolve)).toHaveLength(3);
    expect(readFileSync(paddedPath, "utf8")).toBe(paddedBytes);
    expect(readFileSync(v3Backup.jsonBackupPath, "utf8")).toBe(validBackup);
  });

  it("D02: keeps the other restored shared-slot entry pending after the first is approved", async () => {
    const source = await createNativeLegacyV1Backup("v1-shared-unapproved-key.json", (tables) => {
      tables.performance_files = [createValidPerformanceFile({ entry_count: 2, approved_entry_count: 0, preview_json: "[]" })];
      tables.performance_entries = [
        createValidPerformanceEntry({ id: "entry-first", employee_name: "공유근무", logical_key: "shared-pending-slot" }),
        createValidPerformanceEntry({ id: "entry-second", employee_name: "공유근무", logical_key: "shared-pending-slot" })
      ];
    });
    const input = { userDataPath, backupFilePath: source.filePath, env };
    const preview = previewDatabaseMigrationUpdate(input);
    await runDatabaseMigrationUpdate({ ...input, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" });

    const previous = getStoredPerformanceFileDetail("file-1")!.entries.find((entry) => entry.id === "entry-first")!;
    const identity = listLegacyIdentities().find((item) => item.employeeCode === previous.employeeCode)!;
    const employee = saveStoredEmployee({ employeeCode: "REAL-SHARED", name: "공유근무", employmentType: "정규", status: "active" });
    resolveLegacyIdentity({ identityId: identity.id, employeeCode: employee.employeeCode, reason: "원부 확인", confirmationText: "연결" }, testAdminSession);

    const detail = getStoredPerformanceFileDetail("file-1")!;
    const first = detail.entries.find((entry) => entry.id === "entry-first")!;
    const second = detail.entries.find((entry) => entry.id === "entry-second")!;
    expect(first.logicalKey).not.toBe(second.logicalKey);
    createPerformanceApprovalRecord({
      entry: first,
      fileId: detail.id,
      fileName: detail.fileName,
      processedBy: testAdminSession.userId,
      processedByName: testAdminSession.displayName,
      snapshotJson: JSON.stringify({ entry: first })
    });
    expect(getLatestPerformanceApprovalByLogicalKey(first.logicalKey)?.entryId).toBe(first.id);
    expect(resolvePerformanceEntryApprovalState({
      entry: second,
      latestApproval: getLatestPerformanceApprovalByLogicalKey(second.logicalKey)
    }).approvalStatus).toBe("pending");
  });

  it.each([2, 3])("D03: preserves the V%s Pool exclusion and file counts", async (version) => {
    const keptPreview = { 직원명: "기존인력", 근무날짜: "2024-08-15" };
    const source = await createBaselineBackupFile("modern-pool-" + version + ".json", (tables, parsed) => {
      parsed!.schemaVersion = version;
      if (version === 2) delete tables.performance_return_history;
      parsed!.tableCount = Object.keys(tables).length;
      tables.performance_files = [createValidPerformanceFile({
        entry_count: 2,
        approved_entry_count: 0,
        preview_json: JSON.stringify([{ 직원명: "기존풀(p)", 근무날짜: "2024-08-15" }, keptPreview])
      })];
      tables.performance_entries = [
        createValidPerformanceEntry({ id: "entry-modern-pool", employee_name: "기존풀(p)" }),
        createValidPerformanceEntry({ id: "entry-modern-worker", employee_name: "기존인력", employee_code: "REAL-900", logical_key: "real-key" })
      ];
    });
    const input = { userDataPath, backupFilePath: source.filePath, env };
    const preview = previewDatabaseMigrationUpdate(input);
    expect(preview.pendingLegacyIdentityCount).toBe(0);
    expect(preview.tableImpacts.find((impact) => impact.tableName === "performance_entries")?.nextRowCount).toBe(1);
    await runDatabaseMigrationUpdate({ ...input, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" });
    const row = getSqliteDatabase()!.prepare("SELECT entry_count, approved_entry_count, preview_json FROM performance_files WHERE id = 'file-1'").get();
    expect(row).toEqual({ entry_count: 1, approved_entry_count: 0, preview_json: JSON.stringify([keptPreview]) });
  });

  it("N1: aborts V1 restore safely on contradictory direct ownership without modifying live DB and preserves already-prepared V1 rules", async () => {
    const conflictingSource = await createNativeLegacyV1Backup("v1-conflict-ownership.json", (tables) => {
      tables.performance_files = [createValidPerformanceFile()];
      tables.performance_entries = [createValidPerformanceEntry({ id: "entry-bad", employee_name: "홍길동1", employee_code: "", logical_key: "key-bad" })];
      tables.performance_approvals = [
        createValidPerformanceApproval({
          id: "ap-bad",
          entry_id: "entry-bad",
          employee_name: "다른사람",
          employee_code: "EMP-777",
          logical_key: "key-bad"
        })
      ];
    });
    setupTestEnvironment();
    const fpBefore = computeDatabaseContentFingerprint(getSqliteDatabase()!);
    expect(() => previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: conflictingSource.filePath, env })).toThrow(/서로 달라|모순/);
    expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(fpBefore);

    // One manual identity can represent several work records and coexist with automatic assignments.
    const preparedRaw = await createNativeLegacyV1Backup("v1-already-prepared-base.json", (tables) => {
      tables.employees = [];
      tables.performance_files = [createValidPerformanceFile({ entry_count: 3, approved_entry_count: 0, warning_count: 0, preview_json: "[]" })];
      tables.performance_entries = [
        createValidPerformanceEntry({ id: "entry-manual", employee_name: "수동인", employee_code: "", logical_key: "k-m", work_date: "2024-08-15" }),
        createValidPerformanceEntry({ id: "entry-manual-second", employee_name: "수동인", employee_code: "", logical_key: "k-m2", work_date: "2024-08-17" }),
        createValidPerformanceEntry({ id: "entry-excluded", employee_name: "제외인", employee_code: "", logical_key: "k-e", work_date: "2024-08-16" })
      ];
      tables.performance_approvals = [];
    });
    const parsedPrepared = JSON.parse(readFileSync(preparedRaw.filePath, "utf8"));
    const preparedResult = prepareLegacyIdentityBackup({ snapshot: parsedPrepared, sourceSha256: preparedRaw.sha256, names: ["수동인"] });
    const manualInitialCode = preparedResult.registry.identities[0]!.initialCode;
    expect(preparedResult.snapshot.tables.app_setting_entries.some((r) => r.setting_key === LEGACY_IDENTITY_SETTING_KEY)).toBe(true);
    const preparedFilePath = path.resolve(testRoot, "v1-prepared.json");
    writeFileSync(preparedFilePath, JSON.stringify(preparedResult.snapshot, null, 2), "utf8");
    const preparedPreview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: preparedFilePath, env });
    expect(preparedPreview.pendingLegacyIdentityCount).toBe(3);
    const restored = await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: preparedFilePath, backupSha256: preparedPreview.backupSha256, previewToken: preparedPreview.previewToken, confirmationText: "교체", env });
    expect(restored.pendingLegacyIdentityCount).toBe(3);
    const rows = getSqliteDatabase()!.prepare("SELECT id, employee_code FROM performance_entries ORDER BY id").all() as Array<{ id: string; employee_code: string }>;
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === "entry-manual")?.employee_code).toBe(manualInitialCode);
    expect(rows.find((r) => r.id === "entry-manual-second")?.employee_code).toBe(manualInitialCode);
    expect(rows.find((r) => r.id === "entry-excluded")?.employee_code).toMatch(/^LEGACY-UNKNOWN-/);
    expect(listLegacyIdentities().filter((i) => i.canResolve)).toHaveLength(2);
    const employee = saveStoredEmployee({ employeeCode: "REAL-MANUAL", name: "수동인", employmentType: "정규", status: "active" });
    resolveLegacyIdentity({
      identityId: preparedResult.registry.identities[0]!.id,
      employeeCode: employee.employeeCode,
      reason: "과거 실적 2건 원부 확인",
      confirmationText: "연결"
    }, testAdminSession);
    const afterLink = await runDatabaseBackupNow({ userDataPath, env });
    expect(previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: afterLink.jsonBackupPath, env }).pendingLegacyIdentityCount).toBe(1);
  });

  it("R1/R2: previews and restores a 1,293-entry native V1 backup with exact count and unchanged source file", async () => {
    const scaleSource = await createNativeLegacyV1Backup("v1-1293-scale.json", (tables) => {
      tables.performance_files = [createValidPerformanceFile({ id: "file-scale", entry_count: 1293, approved_entry_count: 0, warning_count: 0, preview_json: "[]" })];
      tables.performance_entries = Array.from({ length: 1293 }, (_, i) =>
        createValidPerformanceEntry({
          id: `scale-entry-${i}`,
          performance_file_id: "file-scale",
          logical_key: `scale-key-${i}`,
          employee_code: "",
          employee_name: i < 10 ? "김반복" : `과거인-${i}`,
          work_date: `2024-08-${String((i % 28) + 1).padStart(2, "0")}`,
          source_row_number: i + 1,
          sort_order: i + 1
        })
      );
      tables.performance_approvals = [];
    });
    const bytesBefore = readFileSync(scaleSource.filePath);
    const preview = previewDatabaseMigrationUpdate({ userDataPath, backupFilePath: scaleSource.filePath, env });
    expect(preview.pendingLegacyIdentityCount).toBe(1293);
    expect(preview.warningMessages.some((m) => m.includes("1,293건"))).toBe(true);
    const summary = await runDatabaseMigrationUpdate({ userDataPath, backupFilePath: scaleSource.filePath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체", env });
    expect(summary.pendingLegacyIdentityCount).toBe(1293);
    expect(readFileSync(scaleSource.filePath).equals(bytesBefore)).toBe(true);
    expect(listLegacyIdentities().filter((i) => i.canResolve)).toHaveLength(1293);
  }, 30000);
});
