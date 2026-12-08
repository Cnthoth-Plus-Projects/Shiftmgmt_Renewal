import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveAppSettings } from "./app-settings-service";
import { recoverOrphanedMigrationBackup } from "./database-replacement-service";
import { listStoredOperationUsers } from "./operations-storage-service";
import {
  getSqliteDatabase,
  initializeSqliteStorage,
  migrateDatabase
} from "./sqlite-storage-service";

const runStartupTransaction = (database: DatabaseSync, prepare: () => void) => {
  database.exec("BEGIN IMMEDIATE");
  try {
    prepare();
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
};

export const initializeStartupSqliteStorage = ({ userDataPath }: { userDataPath: string }) => {
  const databasePath = resolveAppSettings({ userDataPath }).databasePath;
  // 복원 직전 DB를 회수할 기회를 확보한 뒤 새 DB를 만든다.
  if (!existsSync(databasePath) && !recoverOrphanedMigrationBackup(databasePath)) {
    mkdirSync(path.dirname(databasePath), { recursive: true });
    const database = new DatabaseSync(databasePath);
    try {
      // SQLite는 트랜잭션을 시작하기 전에 저널 모드를 설정해야 한다.
      database.exec("PRAGMA journal_mode = WAL");
      runStartupTransaction(database, () => migrateDatabase(database));
    } finally {
      database.close();
    }
  }

  // 기존 저장소 초기화 경로가 연결과 복원 백업 보관 설정을 관리한다.
  initializeSqliteStorage({ userDataPath, dbPath: databasePath });
};

export const prepareStartupOperationUsers = () => {
  const database = getSqliteDatabase();
  if (database) {
    runStartupTransaction(database, listStoredOperationUsers);
  }
};
