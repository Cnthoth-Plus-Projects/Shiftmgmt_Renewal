import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPerformanceRefreshInfo } from "./performance-refresh-service";
import { closeSqliteStorage, initializeSqliteStorage } from "./sqlite-storage-service";

describe("performance refresh state", () => {
  let root: string;
  let db: DatabaseSync;
  let dbPath: string;
  const read = (admin = true, observeFiles = false) => getPerformanceRefreshInfo(root, admin, observeFiles);

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-refresh-test-"));
    dbPath = path.join(root, "app.sqlite");
    db = initializeSqliteStorage({ dbPath, userDataPath: root }).database;
  });
  afterEach(() => {
    closeSqliteStorage();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps observation read-only, counts the same pending files and catches a same-count correction", async () => {
    const first = await read();
    expect(first.pendingCount).toBe(0);
    expect(await read()).toEqual(first);
    expect((await read(false)).watch).toBeUndefined();
    expect(first.watch?.pendingDir).toBeTruthy();
    db.exec(`INSERT INTO performance_files
      (id, file_name, file_path, directory_type, template_kind, sheet_name, row_count, column_count,
       file_size, modified_time_ms, duplicate_key, received_at, status, preview_json)
      VALUES ('p', 'one.xlsx', 'one.xlsx', 'pending', 'test', 'sheet', 1, 1, 10, 1, 'key', '2026-05-01', 'parsed', '[]')`);
    const added = await read();
    expect(added.pendingCount).toBe(1);
    expect(added.revision).not.toBe(first.revision);
    expect(added.dutyRevision).toBe(first.dutyRevision);
    db.exec("UPDATE performance_files SET file_name = 'two.xlsx' WHERE id = 'p'");
    const corrected = await read();
    expect(corrected.pendingCount).toBe(1);
    expect(corrected.dutyRevision).toBe(first.dutyRevision);
    expect(corrected.revision).not.toBe(added.revision);
    expect(await read()).toEqual(corrected);
    db.exec("UPDATE performance_files SET status = 'approved' WHERE id = 'p'");
    expect((await read()).pendingCount).toBe(0);
  });

  it("invalidates duty data on committed edits, external writes and reopening a database", async () => {
    const first = await read();
    const insert = "INSERT INTO sites (id, site_code, name, status, timezone, created_at) VALUES ('r','r','site','active','Asia/Seoul','2026-05-01')";
    db.exec(`BEGIN; ${insert}; ROLLBACK`);
    expect((await read()).dutyRevision).toBe(first.dutyRevision);
    db.exec(insert);
    const committed = await read();
    expect(committed.dutyRevision).not.toBe(first.dutyRevision);
    const other = new DatabaseSync(dbPath);
    try { other.exec("UPDATE sites SET name = 'renamed' WHERE id = 'r'"); }
    finally { other.close(); }
    const external = await read();
    expect(external.dutyRevision).not.toBe(committed.dutyRevision);
    expect(external.revision).not.toBe(committed.revision);
    closeSqliteStorage();
    initializeSqliteStorage({ dbPath, userDataPath: root });
    expect((await read()).dutyRevision).not.toBe(external.dutyRevision);
  });

  it("observes changed and removed Excel files when watching is stopped and ignores Excel lock files", async () => {
    const first = await read(true, true);
    const folder = first.watch!.pendingDir;
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "~$editing.xlsx"), "lock");
    expect((await read(true, true)).revision).toBe(first.revision);
    const file = path.join(folder, "return.xlsx");
    writeFileSync(file, "first");
    const added = await read(false, true);
    expect(added.revision).not.toBe(first.revision);
    expect(added.watch).toBeUndefined();
    writeFileSync(file, "corrected");
    expect((await read(true, true)).revision).not.toBe(added.revision);
    rmSync(file);
    expect((await read(true, true)).revision).toBe(first.revision);
  });
});
