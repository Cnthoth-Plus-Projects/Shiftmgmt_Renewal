import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

// Protocol 1 clients (including 1.0.25) compare the data family by exact equality.
// Retain that family only if the compiled schema differs by a reviewed, nullable
// extension. Fingerprint the full schema separately for release evidence.
const family = "bdfa71284c4ffca66bb90048718025d3da19785b0bcfd9deecbb0d0950cca760";
const originalSchema = "5ec366eac9fe9e5d535f1cd643d75f7b2f595af6a1693e196cf559a5872443f3";
const fingerprint = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const objects = db => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();

export function verifyUpgradeContract(migrateDatabase) {
  const db = new DatabaseSync(":memory:");
  try {
    migrateDatabase(db);
    const schema = objects(db);
    const fullSchema = fingerprint(schema);
    const roster = schema.find(row => row.type === "table" && row.name === "monthly_schedules");
    const column = db.prepare("PRAGMA table_xinfo(monthly_schedules)").all().find(row => row.name === "simulation_json");
    if (!roster || !column || column.type !== "TEXT" || column.notnull || column.pk || column.hidden || column.dflt_value !== null) {
      throw new Error("시뮬레이션 이력의 선택 열을 확인하세요.");
    }
    roster.sql = roster.sql.replace(/,\s+simulation_json TEXT(?=\s*\)$)/, "");
    const exportsTable = schema.find(row => row.type === "table" && row.name === "schedule_plan_exports");
    const fields = db.prepare("PRAGMA table_xinfo(schedule_plan_exports)").all();
    for (const name of ["published_at","output_sha256"]) {
      const field = fields.find(row => row.name === name);
      if (!exportsTable || !field || field.type !== "TEXT" || field.notnull || field.pk || field.hidden || field.dflt_value !== null)
        throw new Error("근무표 게시 이력의 호환 열을 확인하세요.");
      exportsTable.sql = exportsTable.sql.replace(new RegExp(",\\s+" + name + " TEXT(?=\\s*\\)$)"), "");
    }
    if (fingerprint(schema) !== originalSchema) throw new Error("기존 자료와 호환되지 않는 스키마입니다. 변경 내역을 검토하세요.");
    // Replay the upgrade on an actual 1.0.25-shaped roster, including a retained row.
    db.exec("DROP TABLE schedule_plan_exports");
    db.exec(exportsTable.sql);
    db.exec("INSERT INTO schedule_plan_exports (id,schedule_id,schedule_month,site_name,pattern_name,output_file_name,output_path,update_count,publish_status,exported_at) VALUES ('legacy','old','2026-03','site','cycle','old.xlsx','old.xlsx',1,'draft','2026-03-01')");
    db.exec("DROP TABLE monthly_schedules");
    db.exec(roster.sql);
    db.exec("INSERT INTO monthly_schedules VALUES ('old','site','2026-03','cycle','date','planner',NULL)");
    migrateDatabase(db);
    migrateDatabase(db);
    const retained = db.prepare("SELECT id,output_path,output_sha256,published_at FROM schedule_plan_exports").all();
    if (retained.length !== 1 || JSON.stringify(Object.values(retained[0])) !== JSON.stringify(["legacy","old.xlsx",null,null]))
      throw new Error("기존 엑셀 이력 보존 확인에 실패했습니다.");
    const old = db.prepare("SELECT * FROM monthly_schedules").all();
    if (old.length !== 1 || JSON.stringify(Object.values(old[0])) !== JSON.stringify(["old","site","2026-03","cycle","date","planner",null,null]))
      throw new Error("기존 근무표 보존 확인에 실패했습니다.");
    return { fullSchema, autoUpdate: { protocolVersion: 1, dataCompatibility: family } };
  } finally { db.close(); }
}
