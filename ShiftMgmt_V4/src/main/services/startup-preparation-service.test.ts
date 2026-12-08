import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAppSettings } from "./app-settings-service";
import {
  ensureAuthBootstrapCredentials,
  getAuthBootstrapCredentialsFilePath,
  retireAuthBootstrapCredential
} from "./auth-bootstrap-service";
import { isPasswordHashValid } from "./auth-password-service";
import {
  changeStoredOperationAuthPassword,
  listStoredOperationUsers
} from "./operations-storage-service";
import { closeSqliteStorage, getSqliteDatabase, initializeSqliteStorage } from "./sqlite-storage-service";
import { initializeStartupSqliteStorage, prepareStartupOperationUsers } from "./startup-preparation-service";

const readSchema = (database: DatabaseSync) =>
  database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();

describe("startup preparation", () => {
  let userDataPath: string;
  let databasePath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-startup-"));
    vi.stubEnv("DATA_DIR", undefined);
    vi.stubEnv("DATABASE_PATH", undefined);
    vi.stubEnv("AUTH_BOOTSTRAP_ADMIN_PASSWORD", undefined);
    vi.stubEnv("AUTH_BOOTSTRAP_OPERATOR_PASSWORD", undefined);
    vi.stubEnv("AUTH_BOOTSTRAP_REVIEWER_PASSWORD", undefined);
    databasePath = resolveAppSettings({ userDataPath }).databasePath;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    closeSqliteStorage();
    rmSync(userDataPath, { recursive: true, force: true });
  });

  it("creates the same SQLite schema and durability settings as ordinary initialization", () => {
    const original = initializeSqliteStorage({ dbPath: path.join(userDataPath, "baseline.sqlite") }).database;
    const schema = readSchema(original);
    const synchronous = original.prepare("PRAGMA synchronous").get();
    expect(schema.length).toBeGreaterThan(0);
    closeSqliteStorage();

    initializeStartupSqliteStorage({ userDataPath });
    const database = getSqliteDatabase()!;
    expect(readSchema(database)).toEqual(schema);
    expect(database.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(database.prepare("PRAGMA synchronous").get()).toEqual(synchronous);
    expect(database.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("rolls back an incomplete new schema and permits another startup", () => {
    const execute = DatabaseSync.prototype.exec;
    const failCommit = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === "COMMIT") {
        throw new Error("simulated schema write failure");
      }
      execute.call(this, sql);
    });
    try {
      expect(() => initializeStartupSqliteStorage({ userDataPath })).toThrow("simulated schema write failure");
    } finally {
      failCommit.mockRestore();
    }
    const rolledBack = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(readSchema(rolledBack)).toEqual([]);
    } finally {
      rolledBack.close();
    }

    initializeStartupSqliteStorage({ userDataPath });
    expect(getSqliteDatabase()!.prepare("SELECT id FROM app_users").all()).toEqual([]);
  });

  it("rolls back partially written defaults and completes seeding with the same credentials on retry", () => {
    initializeStartupSqliteStorage({ userDataPath });
    const database = getSqliteDatabase()!;
    database.exec(`
      CREATE TRIGGER fail_operator_seed BEFORE INSERT ON app_users
      WHEN NEW.login_id = 'operator'
      BEGIN SELECT RAISE(ABORT, 'simulated seed write failure'); END;
    `);

    expect(prepareStartupOperationUsers).toThrow("simulated seed write failure");
    expect(database.isTransaction).toBe(false);
    expect(database.prepare("SELECT id FROM app_users").all()).toEqual([]);
    expect(database.prepare("SELECT id FROM allowance_rate_versions").all()).toEqual([]);
    const credentialsPath = getAuthBootstrapCredentialsFilePath({ userDataPath });
    const preparedCredentials = readFileSync(credentialsPath);

    database.exec("DROP TRIGGER fail_operator_seed");
    closeSqliteStorage();
    initializeStartupSqliteStorage({ userDataPath });
    prepareStartupOperationUsers();
    expect(readFileSync(credentialsPath).equals(preparedCredentials)).toBe(true);
    const { credentials } = ensureAuthBootstrapCredentials({ userDataPath });
    const users = getSqliteDatabase()!.prepare(
      "SELECT id, login_id, password_hash, must_change_password FROM app_users ORDER BY login_id"
    ).all() as Array<{ id: string; login_id: string; password_hash: string; must_change_password: number }>;
    expect(users.map(user => user.login_id)).toEqual(["admin", "operator", "reviewer"]);
    for (const user of users) {
      expect(user.must_change_password).toBe(1);
      expect(isPasswordHashValid(credentials[user.id].password, user.password_hash)).toBe(true);
    }
  });

  it("opens old data and recovers the previous database before preparing startup accounts", () => {
    const { database } = initializeSqliteStorage({ userDataPath });
    listStoredOperationUsers();
    changeStoredOperationAuthPassword({ userId: "user-admin", nextPassword: "StartupFixture!2026" });
    retireAuthBootstrapCredential({ userDataPath }, "user-admin");
    database.prepare(
      "INSERT INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)"
    ).run("fixture-setting", "restored-value", "2026-12-08");
    const readAdmin = (db: DatabaseSync) =>
      db.prepare("SELECT password_hash, must_change_password FROM app_users WHERE login_id = 'admin'").get()!;
    const originalAdmin = readAdmin(database);
    closeSqliteStorage();

    initializeStartupSqliteStorage({ userDataPath });
    prepareStartupOperationUsers();
    expect(readAdmin(getSqliteDatabase()!)).toEqual(originalAdmin);
    closeSqliteStorage();
    renameSync(databasePath, `${databasePath}.migration-backup-${Date.now()}`);

    initializeStartupSqliteStorage({ userDataPath });
    prepareStartupOperationUsers();
    const recovered = getSqliteDatabase()!;
    expect(recovered.prepare("SELECT value FROM app_setting_entries WHERE setting_key = 'fixture-setting'").get()).toEqual({
      value: "restored-value"
    });
    expect(readAdmin(recovered)).toEqual(originalAdmin);
    expect(readAdmin(recovered).must_change_password).toBe(0);
  });
});
