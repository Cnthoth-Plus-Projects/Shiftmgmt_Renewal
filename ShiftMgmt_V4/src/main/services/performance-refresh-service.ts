import type { DatabaseSync } from "node:sqlite";
import type { PerformanceRefreshInfo } from "../../shared/bridge/contracts";
import { getFileWatchRevision, getFileWatchStatusSnapshot } from "./file-watch-runtime-service";
import { getPerformanceFolderRevision } from "./performance-file-intake-service";
import { getSqliteDatabase } from "./sqlite-storage-service";

// These tables supply listSites, listShiftPatterns and listMonthlySchedules (including employee joins).
const dutyTables = [
  "sites", "employees", "monthly_schedules", "monthly_schedule_items", "shift_patterns",
  "shift_pattern_steps", "shift_pattern_team_indexes", "shift_pattern_cycles", "shift_pattern_cycle_steps",
  "shift_pattern_cycle_team_indexes", "shift_pattern_team_cycles", "shift_pattern_team_capacities",
  "shift_pattern_team_settings", "shift_pattern_duty_types"
];

let observedDatabase: DatabaseSync | null = null;
let connectionGeneration = 0;

const observeDutyChanges = (db: DatabaseSync) => {
  if (db === observedDatabase) return;
  // Connection-local triggers roll back with the business write. They never enter a backup or migration.
  db.exec("CREATE TEMP TABLE IF NOT EXISTS performance_duty_revision (revision INTEGER NOT NULL)");
  db.exec("INSERT INTO performance_duty_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM performance_duty_revision)");
  for (const table of dutyTables) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS perf_duty_${table}_${event}
        AFTER ${event} ON main.${table} BEGIN UPDATE performance_duty_revision SET revision = revision + 1; END`);
    }
  }
  observedDatabase = db;
  connectionGeneration++;
};

export const getPerformanceRefreshInfo = async (
  dataDir: string, isAdmin: boolean, observeFiles: boolean
): Promise<PerformanceRefreshInfo> => {
  const watch = getFileWatchStatusSnapshot({ userDataPath: dataDir });
  const files = observeFiles && (!watch.isRunning || watch.lastErrorMessage)
    ? await getPerformanceFolderRevision(watch) : "";
  const db = getSqliteDatabase();
  if (!db) throw new Error("실적 데이터베이스를 확인할 수 없습니다.");
  observeDutyChanges(db);
  // total_changes() sees commits on our connection; data_version also detects other connections.
  const state = db.prepare(`SELECT total_changes() AS writes, data_version AS external, revision AS duty,
    (SELECT COUNT(*) FROM performance_files WHERE directory_type = 'pending' AND status <> 'approved') AS pending
    FROM pragma_data_version, temp.performance_duty_revision`).get()!;
  const databaseVersion = `${connectionGeneration}.${state.external}`;
  return {
    revision: `${databaseVersion}.${state.writes}.${getFileWatchRevision()}.${Number(watch.isRunning)}.${files}`,
    dutyRevision: `${databaseVersion}.${state.duty}`,
    pendingCount: Number(state.pending),
    ...(isAdmin ? { watch: { isRunning: watch.isRunning, pendingDir: watch.pendingDir, lastErrorMessage: watch.lastErrorMessage } } : {})
  };
};
