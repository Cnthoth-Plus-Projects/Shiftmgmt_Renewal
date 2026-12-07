import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_IDENTITY_SETTING_KEY, parseLegacyIdentityRegistry, validateLegacyIdentityBindings, type LegacyIdentityTables } from "../../shared/domain/legacy-identity";
import { listLegacyIdentities, prepareAutoLegacyIdentityV1Backup, prepareLegacyIdentityBackup, resolveLegacyIdentity } from "./legacy-identity-service";
import { closeSqliteStorage, getSqliteDatabase } from "./sqlite-storage-service";
import { prepareReturnedScheduleFixture, syncPreparedReturnedSchedule, testAdminSession } from "./performance-test-helpers";
import { approvePerformanceFile } from "./performance-approval-flow-service";
import { runDatabaseBackupNow } from "./database-backup-service";
import { previewDatabaseMigrationUpdate, runDatabaseMigrationUpdate, checkDatabaseMigrationRequirements, computeDatabaseContentFingerprint } from "./database-migration-service";
import { saveStoredEmployee } from "./employee-storage-service";
import { deleteStoredPerformanceFile, getStoredPerformanceFileDetail, upsertPerformanceFileDetail } from "./performance-file-storage-service";

const sourceSha256 = "a".repeat(64);
const roots: string[] = [];
const fixtureSnapshot = () => ({ schemaVersion: 1, createdAt: "2026-01-01T00:00:00Z", tables: {
  employees: [], app_setting_entries: [], performance_files: [],
  performance_entries: [{ id: "a", employee_name: "과거갑", employee_code: "", logical_key: "a-key" }, { id: "b1", employee_name: "과거을", employee_code: "", logical_key: "shared-slot" }, { id: "b2", employee_name: "과거을", employee_code: "", logical_key: "shared-slot" }, { id: "c", employee_name: "현재병", employee_code: "1003", logical_key: "shared-slot" }],
  performance_approvals: [{ id: "ap-a", entry_id: "a", employee_name: "과거갑", employee_code: "", logical_key: "a-key", snapshot_json: JSON.stringify({ entry: { id: "a", employeeName: "과거갑", employeeCode: "", workDate: "2024-01-01" } }) }, { id: "ap-c", entry_id: "c", employee_name: "현재병", employee_code: "1003", logical_key: "shared-slot", snapshot_json: "{}" }],
  allowance_calculations: [{ id: "calc-a", performance_entry_id: "a", performance_approval_id: "ap-a", employee_name: "과거갑", employee_code: "", total_allowance_amount: 167400, signature: "unchanged", snapshot_json: "unchanged-financial" }],
  allowance_approvals: [{ id: "review-a", calculation_id: "calc-a", employee_name: "과거갑", employee_code: "" }]
} as LegacyIdentityTables });
const convert = (snapshot = fixtureSnapshot()) => prepareLegacyIdentityBackup({ snapshot, sourceSha256, names: ["과거갑", "과거을"], nowIso: "2026-01-01T00:00:00Z" });

afterEach(() => {
  closeSqliteStorage();
  for (const root of roots.splice(0)) {
    const target = realpathSync(root), parent = realpathSync(os.tmpdir());
    if (!target.startsWith(parent + path.sep) || !path.basename(target).startsWith("shiftmgmt-identity-test-")) throw Error("임시 시험 경로 오류");
    rmSync(target, { recursive: true, force: true });
  }
});

describe("reviewed legacy identities", () => {
  it("keeps historical people distinct, changes identity only, and leaves the source untouched", () => {
    const source = fixtureSnapshot(), before = JSON.stringify(source), result = convert(source);
    const [a, b] = result.registry.identities;
    expect(a.currentCode).not.toBe(b.currentCode);
    expect(a.currentCode).toMatch(/^LEGACY-UNKNOWN-/);
    expect(result.snapshot.tables.allowance_calculations[0]).toMatchObject({ total_allowance_amount: 167400, signature: "unchanged", snapshot_json: "unchanged-financial" });
    expect(JSON.parse(result.snapshot.tables.performance_approvals[0].snapshot_json as string).entry.employeeCode).toBe(a.currentCode);
    expect(a.originalApprovalSnapshots[0].snapshotJson).toBe(source.tables.performance_approvals[0].snapshot_json);
    expect(result.snapshot.tables.performance_approvals[1]).toEqual(source.tables.performance_approvals[1]);
    expect(result.snapshot.tables.performance_entries[1].logical_key).toBe(result.snapshot.tables.performance_entries[2].logical_key);
    expect(result.snapshot.tables.performance_entries[1].logical_key).not.toBe("shared-slot");
    expect(b.approvalIds).toEqual([]);
    expect(JSON.stringify(source)).toBe(before);
    expect(() => validateLegacyIdentityBindings(parseLegacyIdentityRegistry(result.registry), result.snapshot.tables)).not.toThrow();
  });
  it("uses a unique existing same-name employee without creating employment facts", () => {
    const snapshot = fixtureSnapshot(); snapshot.tables.employees.push({ id: "real-a", name: "과거갑", employee_code: "1001" });
    const result = convert(snapshot);
    expect(result.registry.identities[0]).toMatchObject({ currentCode: "1001", matchedEmployeeId: "real-a" });
    expect(result.snapshot.tables.employees).toEqual(snapshot.tables.employees);
    result.snapshot.tables.employees[0].name = "개명후이름";
    expect(() => validateLegacyIdentityBindings(result.registry, result.snapshot.tables)).not.toThrow();
  });
  it("rejects homonyms, a repeated migration, duplicate names, and a non-V1 input", () => {
    const snapshot = fixtureSnapshot(); snapshot.tables.employees.push({ id: "one", name: "과거갑", employee_code: "1" }, { id: "two", name: "과거갑", employee_code: "2" });
    expect(() => convert(snapshot)).toThrow("동명이인");
    expect(() => convert(convert().snapshot)).toThrow("이미");
    expect(() => prepareLegacyIdentityBackup({ snapshot: fixtureSnapshot(), sourceSha256, names: ["과거갑", "과거갑"] })).toThrow("중복");
    expect(() => convert({ ...fixtureSnapshot(), schemaVersion: 3 })).toThrow("V1");
  });
  it("rejects forged bindings and a mixed person's direct approval", () => {
    const changed = convert(); changed.snapshot.tables.performance_entries[0].employee_code = "forged";
    expect(() => validateLegacyIdentityBindings(changed.registry, changed.snapshot.tables)).toThrow("사번 연결 기록");
    const source = fixtureSnapshot(); source.tables.performance_approvals[0].employee_name = "다른사람";
    expect(() => convert(source)).toThrow("신원이 달라");
  });

  it("round-trips actual Excel approvals, resolves once, preserves money, and rolls failed writes back", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-identity-test-")); roots.push(root);
    const fixture = await prepareReturnedScheduleFixture({ rootDir: root });
    const detail = await syncPreparedReturnedSchedule(fixture);
    const entry = detail.entries.find(e => e.section === "overtime")!;
    expect((await approvePerformanceFile({ fileId: detail.id, entryId: entry.id }, testAdminSession, { userDataPath: fixture.userDataPath })).ok).toBe(true);
    const context = { userDataPath: fixture.userDataPath, env: { DATA_DIR: path.dirname(fixture.dbPath) } };
    const backup = await runDatabaseBackupNow(context);
    const snapshot = JSON.parse(readFileSync(backup.jsonBackupPath, "utf8"));
    snapshot.schemaVersion = 1;
    for (const name of ["policy_revisions", "policy_events", "performance_return_history"]) delete snapshot.tables[name];
    // The actual V1 producer predates policy bindings; do not fabricate a V1 file
    // that retains IDs from a deleted V3 policy registry.
    for (const row of snapshot.tables.performance_entries) row.policy_snapshot_json = null;
    for (const row of snapshot.tables.performance_files) row.policy_context_fingerprint = null;
    for (const row of snapshot.tables.performance_approvals) {
      const value = JSON.parse(row.snapshot_json); delete value.entry.appliedPolicies; row.snapshot_json = JSON.stringify(value);
    }
    const legacyName = "사번도입전인력";
    for (const table of ["performance_entries", "performance_approvals", "allowance_calculations", "allowance_approvals"]) for (const row of snapshot.tables[table]) {
      if (row.employee_code !== entry.employeeCode) continue;
      row.employee_name = legacyName; row.employee_code = "";
      if (table === "performance_approvals") { const value = JSON.parse(row.snapshot_json); value.entry.employeeName = legacyName; value.entry.employeeCode = ""; row.snapshot_json = JSON.stringify(value); }
    }
    const prepared = prepareLegacyIdentityBackup({ snapshot, sourceSha256, names: [legacyName] });
    const normalizedPath = path.join(root, "normalized.json"); writeFileSync(normalizedPath, JSON.stringify(prepared.snapshot));
    const preview = previewDatabaseMigrationUpdate({ ...context, backupFilePath: normalizedPath });
    await runDatabaseMigrationUpdate({ ...context, backupFilePath: normalizedPath, backupSha256: preview.backupSha256, previewToken: preview.previewToken, confirmationText: "교체" });
    const summary = listLegacyIdentities()[0]; expect(summary.canResolve).toBe(true);
    const assignedCode = summary.employeeCode;
    expect(summary.initialCode).toBe(assignedCode);
    const preservedFile = getStoredPerformanceFileDetail(detail.id)!;
    expect(deleteStoredPerformanceFile(detail.id)).toBe(false);
    expect(() => upsertPerformanceFileDetail({ ...preservedFile, entries: [] })).toThrow("이관한 과거");
    const blocked = await approvePerformanceFile({ fileId: detail.id, entryId: entry.id }, testAdminSession);
    expect(blocked).toMatchObject({ ok: false });
    if (!blocked.ok) expect(blocked.message).toContain("미확인 번호");
    const financial = () => getSqliteDatabase()!.prepare("SELECT id,total_allowance_amount,snapshot_json,signature,hourly_rate,rate_version_id,status FROM allowance_calculations ORDER BY id").all();
    const before = financial();
    const person = saveStoredEmployee({ employeeCode: "REAL-1001", name: legacyName, status: "active", employmentType: "정규", hireDate: "2020-01-01" });
    const input = { identityId: summary.id, employeeCode: person.employeeCode, reason: "운영자 원부 확인", confirmationText: "연결" };
    let fingerprint = computeDatabaseContentFingerprint(getSqliteDatabase()!);
    expect(() => resolveLegacyIdentity(input, { ...testAdminSession, role: "operator" })).toThrow("관리자");
    expect(() => resolveLegacyIdentity({ ...input, employeeCode: entry.employeeCode }, testAdminSession)).toThrow("같은 이름");
    expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(fingerprint);
    getSqliteDatabase()!.exec(`CREATE TEMP TRIGGER identity_fail BEFORE UPDATE ON app_setting_entries WHEN NEW.setting_key='${LEGACY_IDENTITY_SETTING_KEY}' BEGIN SELECT RAISE(ABORT,'controlled failure'); END;`);
    expect(() => resolveLegacyIdentity(input, testAdminSession)).toThrow("controlled failure");
    getSqliteDatabase()!.exec("DROP TRIGGER identity_fail");
    expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(fingerprint);
    expect(resolveLegacyIdentity(input, testAdminSession)[0]).toMatchObject({
      canResolve: false,
      initialCode: assignedCode,
      employeeCode: person.employeeCode,
      resolution: { actorUserId: testAdminSession.userId, reason: input.reason }
    });
    expect(financial()).toEqual(before);
    fingerprint = computeDatabaseContentFingerprint(getSqliteDatabase()!);
    expect(() => resolveLegacyIdentity(input, testAdminSession)).toThrow("한 번");
    expect(computeDatabaseContentFingerprint(getSqliteDatabase()!)).toBe(fingerprint);
    const second = await runDatabaseBackupNow(context);
    const roundtrip = previewDatabaseMigrationUpdate({ ...context, backupFilePath: second.jsonBackupPath });
    await runDatabaseMigrationUpdate({ ...context, backupFilePath: second.jsonBackupPath, backupSha256: roundtrip.backupSha256, previewToken: roundtrip.previewToken, confirmationText: "교체" });
    expect(listLegacyIdentities()[0]).toMatchObject({ canResolve: false, initialCode: assignedCode, employeeCode: person.employeeCode });
    expect(financial()).toEqual(before);
    const invalid = JSON.parse(readFileSync(second.jsonBackupPath, "utf8"));
    const setting = invalid.tables.app_setting_entries.find((row: {setting_key: string}) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY);
    const registry = JSON.parse(setting.value); registry.identities[0].currentCode = "OTHER"; setting.value = JSON.stringify(registry);
    const invalidPath = path.join(root, "forged.json"); writeFileSync(invalidPath, JSON.stringify(invalid));
    expect(checkDatabaseMigrationRequirements({ backupFilePath: invalidPath }).isReady).toBe(false);
  }, 30000);

  it("auto-assigns distinct deterministic codes per V1 entry even for homonyms and preserves workDate/siteName & scale O(N)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-identity-test-")); roots.push(root);
    const context = { userDataPath: root, env: { DATA_DIR: path.join(root, "data") } };
    const { initializeSqliteStorage } = await import("./sqlite-storage-service");
    initializeSqliteStorage({ dbPath: path.join(root, "data", "shiftmgmt.sqlite"), ...context });

    const existingEmployeeName = "김동명";
    const scaleEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 1293; i++) {
      scaleEntries.push({
        id: `auto-entry-${i}`,
        performance_file_id: "file-auto-1",
        logical_key: i < 2 ? "shared-foreign-key" : `auto-key-${i}`,
        employee_code: "",
        employee_name: i < 2 ? existingEmployeeName : `미사번직원-${i}`,
        employee_rank: "사원",
        work_date: i === 0 ? "2024-07-01" : i === 1 ? "2024-08-01" : "2024-09-01",
        work_hours: 8,
        schedule_month: "2024-09",
        schedule_key: "sk-auto",
        site_name: i === 0 ? "본사" : i === 1 ? "유성연구소" : "대전지점",
        work_type: "overtime",
        section: "overtime",
        hourly_rate: 12000,
        is_pool_worker: 0,
        alert_json: "[]"
      });
    }

    const baseTables: LegacyIdentityTables = {
      employees: [{ id: "emp-existing", name: existingEmployeeName, employee_code: "EMP-900", employment_type: "정규", status: "active", hire_date: "2020-01-01", created_at: "2020-01-01T00:00:00Z" }],
      app_setting_entries: [],
      performance_files: [{ id: "file-auto-1", preview_json: JSON.stringify([{ 직원명: existingEmployeeName, 근무날짜: "2024-07-01", 근무지: "본사", 사번: "" }, { 직원명: existingEmployeeName, 근무날짜: "2024-08-01", 근무지: "유성연구소", 사번: "" }]) }],
      performance_entries: [
        ...scaleEntries,
        { id: "foreign-approved-entry", performance_file_id: "file-other", logical_key: "shared-foreign-key", employee_code: "EMP-OTHER", employee_name: "타인직원", work_date: "2024-07-01", site_name: "타지점", work_type: "overtime", section: "overtime", is_pool_worker: 0 },
        { id: "pool-flag", performance_file_id: "file-auto-1", logical_key: "pool-k", employee_code: "", employee_name: "전인환", work_date: "2024-09-01", site_name: "본사", work_type: "overtime", section: "overtime", is_pool_worker: 1 },
        { id: "bp-name", performance_file_id: "file-auto-1", logical_key: "bp-k", employee_code: "", employee_name: "BP(정바트)", work_date: "2024-09-01", site_name: "본사", work_type: "overtime", section: "overtime", is_pool_worker: 0 }
      ],
      performance_approvals: [{ id: "ap-foreign", entry_id: "foreign-approved-entry", employee_name: "타인직원", employee_code: "EMP-OTHER", logical_key: "shared-foreign-key", snapshot_json: "{}" }],
      allowance_calculations: [],
      allowance_approvals: [],
      hidden_approved_performance_rows: []
    };

    const autoPrepared = prepareAutoLegacyIdentityV1Backup({
      snapshot: { schemaVersion: 1, createdAt: "2026-01-01T00:00:00Z", tables: baseTables },
      sourceSha256
    });
    expect(autoPrepared.assignedCount).toBe(1293);
    expect(autoPrepared.pendingCount).toBe(1293);
    expect(autoPrepared.registry?.identities[0]?.origin).toBe("auto");
    expect(autoPrepared.registry?.identities[0]?.initialCode).not.toBe("EMP-900");
    expect(autoPrepared.registry?.identities[0]?.initialCode).not.toBe(autoPrepared.registry?.identities[1]?.initialCode);
    expect(autoPrepared.registry?.identities[0]?.logicalKeyChanges).toHaveLength(1);
    expect(autoPrepared.registry?.identities[1]?.logicalKeyChanges).toHaveLength(1);
    expect(autoPrepared.snapshot.tables.performance_entries.find(r => r.id === "pool-flag")?.employee_code).toBe("");
    expect(autoPrepared.snapshot.tables.performance_entries.find(r => r.id === "bp-name")?.employee_code).toBe("");
    const previewParsed = JSON.parse(String(autoPrepared.snapshot.tables.performance_files[0]?.preview_json)) as Array<Record<string, unknown>>;
    expect(previewParsed[0]?.["사번"]).toBe(autoPrepared.registry?.identities[0]?.initialCode);
    expect(previewParsed[1]?.["사번"]).toBe(autoPrepared.registry?.identities[1]?.initialCode);

    // Load the prepared registry into SQLite and resolve ONLY one homonym while verifying workDates/siteNames & second homonym untouched.
    const db = getSqliteDatabase()!;
    db.prepare("DELETE FROM employees").run();
    db.prepare("INSERT INTO employees (id,employee_code,name,employment_type,status,hire_date,created_at) VALUES (?,?,?,?,?,?,?)").run("emp-existing", "EMP-900", existingEmployeeName, "정규", "active", "2020-01-01", "2020-01-01T00:00:00Z");
    db.prepare("INSERT INTO performance_files (id,file_name,file_path,directory_type,template_kind,sheet_name,row_count,column_count,file_size,modified_time_ms,duplicate_key,received_at,schedule_month,site_name,schedule_key,entry_count,approved_entry_count,warning_count,is_effective,status,preview_json) VALUES ('file-auto-1','a.xlsx','C:\\a.xlsx','pending','schedule-return','S1',1,1,1,1,'dk','2026-01-01','2024-09','본사','sk',1293,0,0,1,'pending',?)").run(String(autoPrepared.snapshot.tables.performance_files[0]?.preview_json));
    for (const row of autoPrepared.snapshot.tables.performance_entries) {
      db.prepare("INSERT INTO performance_entries (id,performance_file_id,logical_key,employee_code,employee_name,work_date,work_hours,schedule_month,schedule_key,site_name,work_type,section,total_work_minutes,base_work_minutes,overtime_minutes,night_minutes,source_signature,alert_json,hourly_rate,is_pool_worker) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,0,0,0,'sig','[]',12000,?)")
        .run(String(row.id), String(row.performance_file_id), String(row.logical_key), String(row.employee_code), String(row.employee_name), String(row.work_date), 8, "2024-09", String(row.schedule_key ?? "sk"), String(row.site_name), String(row.work_type), String(row.section), Number(row.is_pool_worker ?? 0));
    }
    db.prepare("INSERT OR REPLACE INTO app_setting_entries (setting_key,value,updated_at) VALUES (?,?,?)").run(LEGACY_IDENTITY_SETTING_KEY, JSON.stringify(autoPrepared.registry), "2026-01-01T00:00:00Z");

    const listedBefore = listLegacyIdentities();
    expect(listedBefore).toHaveLength(1293);
    expect(listedBefore[0]).toMatchObject({ name: existingEmployeeName, workDates: ["2024-07-01"], siteNames: ["본사"], canResolve: true });
    expect(listedBefore[1]).toMatchObject({ name: existingEmployeeName, workDates: ["2024-08-01"], siteNames: ["유성연구소"], canResolve: true });

    // N4: Non-admin session cannot invoke resolveLegacyIdentity or operations legacy-identity routes.
    expect(() =>
      resolveLegacyIdentity(
        { identityId: listedBefore[0]!.id, employeeCode: "EMP-900", reason: "권한 외 시도", confirmationText: "연결" },
        { ...testAdminSession, userId: "user-op", loginId: "op", displayName: "일반운영", role: "operator" }
      )
    ).toThrow("관리자만");

    const listedAfter = resolveLegacyIdentity({ identityId: listedBefore[0]!.id, employeeCode: "EMP-900", reason: "본사 7월 실적 대조", confirmationText: "연결" }, testAdminSession);
    expect(listedAfter[0]).toMatchObject({ canResolve: false, employeeCode: "EMP-900" });
    expect(listedAfter[1]).toMatchObject({ canResolve: true, employeeCode: autoPrepared.registry?.identities[1]?.initialCode });
    expect(listedAfter.filter(item => item.canResolve)).toHaveLength(1292);
    expect(() =>
      resolveLegacyIdentity({ identityId: listedBefore[0]!.id, employeeCode: "EMP-900", reason: "중복 연결 시도", confirmationText: "연결" }, testAdminSession)
    ).toThrow("한 번만");
    closeSqliteStorage();
  }, 30000);
});
