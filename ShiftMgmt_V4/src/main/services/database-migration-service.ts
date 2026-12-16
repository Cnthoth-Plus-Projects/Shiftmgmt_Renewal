import {
  countPendingLegacyIdentities,
  LEGACY_IDENTITY_SETTING_KEY,
  parseLegacyIdentityRegistry
} from "../../shared/domain/legacy-identity";
import { buildImportedEmployeeHireDateReview } from "./employee-hire-date-review";
import { PATTERN_PRESETS_SETTING_KEY } from "../../shared/bridge/pattern-presets";
import { isCloseEvidence } from "./close-evidence";
import crypto, { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync
} from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type {
  AppSettingsSnapshot,
  JsonDatabaseBackupSummary,
  JsonDatabaseRestorePreview,
  JsonDatabaseRestoreRequirementCheck,
  JsonDatabaseRestoreRequirementStatus,
  JsonDatabaseRestoreSummary,
  JsonDatabaseTableImpact
} from "../../shared/bridge/contracts";
import { isBpDisplayName } from "../../shared/domain/employment-type";
import {
  type PerformanceEntrySection,
  isPayablePerformanceEntry,
  isPoolWorkerDisplayName
} from "../../shared/domain/performance-file";
import type { SubstituteAllowanceReasonCode } from "../../shared/domain/substitute-allowance-policy";
import { getStoredAppSettingsSnapshot, RESTORED_PENDING_FILE_IDS_SETTING_KEY } from "./app-settings-storage-service";
import { runDatabaseBackupNow } from "./database-backup-service";
import { resolveDatabaseMigrationInput } from "./database-file-policy-service";
import { prepareAutoLegacyIdentityV1Backup } from "./legacy-identity-service";
import {
  removeSqliteSidecars,
  replaceDatabaseFileAtomically
} from "./database-replacement-service";
import {
  closeSqliteStorage,
  getSqliteDatabase,
  initializeSqliteStorage
} from "./sqlite-storage-service";
import { initializePolicyHistory, isPolicyHistoryInitialized } from "./policy-history-service";
import {
  APP_SETTINGS_TABLE_NAME,
  BUSINESS_RULE_KEYS,
  JSON_IMPORT_TABLE_ORDER,
  SITE_NAME_OPTIONS_SETTING_KEY,
  TABLE_SCHEMA_COLUMNS,
  parseAndValidateBackupJson,
  type NormalizedJsonBackupSnapshot
} from "./database-restore-json";

import { replaceWithWorkspace, workspaceFingerprint } from "./workspace-backup";

const DEFAULT_ADMIN_LOGIN_ID = "admin";

interface PreviewTokenEntry {
  token: string;
  backupFilePath: string;
  backupSha256: string;
  databaseFingerprint: string;
  workspaceFingerprint: string;
  expiresAt: number;
}

// 10분 TTL 인메모리 토큰 저장소
const previewTokens = new Map<string, PreviewTokenEntry>();
const TOKEN_TTL_MS = 10 * 60 * 1000;

const purgeExpiredTokens = () => {
  const now = Date.now();
  for (const [token, entry] of previewTokens.entries()) {
    if (entry.expiresAt <= now) {
      previewTokens.delete(token);
    }
  }
};

const getRequiredDatabase = (): DatabaseSync => {
  const database = getSqliteDatabase();
  if (!database) {
    throw new Error("데이터베이스가 초기화되지 않았습니다.");
  }
  return database;
};

const listUserTableNames = (database: DatabaseSync): string[] => {
  return (
    database
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
};

const computeFileSha256 = (filePath: string): string => {
  const bytes = readFileSync(filePath);
  return crypto.createHash("sha256").update(bytes).digest("hex");
};

const serializeValue = (val: unknown): string => {
  if (val === null || val === undefined) {
    return "N";
  }
  if (typeof val === "number") {
    return `F:${Number.isFinite(val) ? val.toString() : String(val)}`;
  }
  if (typeof val === "bigint") {
    return `I:${val.toString()}`;
  }
  if (typeof val === "boolean") {
    return `B:${val ? "1" : "0"}`;
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const hex = Buffer.from(val).toString("hex");
    return `X:${hex.length}:${hex}`;
  }
  const str = String(val);
  const buf = Buffer.from(str, "utf8");
  return `S:${buf.length}:${str}`;
};

const serializeRow = (row: Record<string, unknown>, sortedColumns: string[]): string => {
  const parts: string[] = [];
  for (const col of sortedColumns) {
    const serializedVal = serializeValue(row[col]);
    parts.push(`${col.length}:${col}:${serializedVal}`);
  }
  return parts.join("|");
};

/**
 * 40개 표의 스키마와 모든 행 내용(값)을 반영하는 지문을 산출한다.
 * 타입·길이 접두어 및 행 정렬을 적용하여 구분자 충돌 및 행 순서 의존성을 원천 차단한다.
 */
export const computeDatabaseContentFingerprint = (database: DatabaseSync): string => {
  const hash = crypto.createHash("sha256");
  const tableNames = listUserTableNames(database).sort();

  for (const tableName of tableNames) {
    const pragmaColumns = (
      database.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all() as Array<{
        name: string;
      }>
    ).map((col) => col.name).sort();

    hash.update(`TABLE:${tableName.length}:${tableName}:COLS:${pragmaColumns.join(",")}\n`);

    const rows = database
      .prepare(`SELECT * FROM "${tableName.replace(/"/g, '""')}"`)
      .all() as Array<Record<string, unknown>>;

    hash.update(`COUNT:${rows.length}\n`);

    const serializedRows = rows.map((row) => serializeRow(row, pragmaColumns)).sort();

    for (const sRow of serializedRows) {
      hash.update(`${sRow.length}:${sRow}\n`);
    }
  }

  return hash.digest("hex");
};

const ensureMigrationDirectory = (databasePath: string) => {
  const migrationDir = path.join(path.dirname(databasePath), "migration");
  mkdirSync(migrationDir, { recursive: true });
  return migrationDir;
};

const quoteSqlIdentifier = (value: string) => `"${value.replace(/"/g, "\"\"")}"`;

const insertTableRows = (
  database: DatabaseSync,
  tableName: string,
  rows: Array<Record<string, unknown>>
) => {
  if (rows.length === 0) {
    return;
  }

  const pragmaColumns = (
    database.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all() as Array<{
      name: string;
    }>
  ).map((c) => c.name);
  const dbColSet = new Set(pragmaColumns);

  const columns = Object.keys(rows[0]);
  for (const col of columns) {
    if (!dbColSet.has(col)) {
      throw new Error(`테이블 '${tableName}'에 존재하지 않는 컬럼 '${col}'이 포함되어 있습니다.`);
    }
  }

  const columnList = columns.map(quoteSqlIdentifier).join(", ");
  const placeholderList = columns.map(() => "?").join(", ");
  const statement = database.prepare(
    `INSERT INTO ${quoteSqlIdentifier(tableName)} (${columnList}) VALUES (${placeholderList})`
  );

  rows.forEach((row, idx) => {
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== columns.length || columns.some((col) => !(col in row))) {
      throw new Error(`테이블 '${tableName}'의 ${idx + 1}번째 행의 컬럼 구성이 일치하지 않습니다.`);
    }
    statement.run(...columns.map((column) => (row[column] ?? null) as string | number | bigint | null | Uint8Array));
  });
};

/**
 * 1. 복원 요구사항 검사
 */
export const checkDatabaseMigrationRequirements = (input: {
  backupFilePath: string;
}): JsonDatabaseRestoreRequirementCheck => {
  const checkedAt = new Date().toISOString();

  let resolvedPath: string;
  try {
    const resolved = resolveDatabaseMigrationInput(input);
    resolvedPath = resolved.backupFilePath;
  } catch (error) {
    return {
      sourceType: "json",
      isReady: false,
      status: "check-failed",
      checkedAt,
      headline: "복원 요구사항 검사 실패",
      details: [error instanceof Error ? error.message : String(error)],
      recommendedActions: ["올바른 JSON 백업 파일 경로를 지정해 주세요."]
    };
  }

  try {
    const { snapshot, fileSha256 } = parseAndValidateBackupJson(resolvedPath);
    const tableCount = snapshot.sourceTableCount;

    return {
      sourceType: "json",
      isReady: true,
      status: "ready",
      checkedAt,
      backupSha256: fileSha256,
      schemaVersion: String(snapshot.schemaVersion),
      tableCount,
      headline: "JSON 데이터베이스 복원 준비 완료",
      details: [
        `${tableCount}개 필수 데이터 테이블이 모두 확인되었습니다.`,
        "6개 업무 정책 규칙이 확인되었습니다.",
        "백업 원본 파일의 SHA-256이 확인되었습니다.",
        ...snapshot.compatibilityWarnings
      ],
      recommendedActions: [
        "미리보기를 통해 복원 후 영향도를 확인한 뒤 교체 복원을 진행하세요."
      ]
    };
  } catch (error) {
    const code = (error as { code?: string })?.code;
    let status: JsonDatabaseRestoreRequirementStatus = "check-failed";
    let headline = "복원 요구사항 검사 실패";

    if (code === "INVALID_JSON") {
      status = "invalid-json";
      headline = "JSON 백업 파일 구문 오류";
    } else if (code === "UNSUPPORTED_SCHEMA") {
      status = "unsupported-schema";
      headline = "지원하지 않는 백업 버전";
    } else if (code === "MISSING_TABLE") {
      status = "missing-table";
      headline = "필수 데이터 테이블 누락";
    }

    return {
      sourceType: "json",
      isReady: false,
      status,
      checkedAt,
      headline,
      details: [error instanceof Error ? error.message : String(error)],
      recommendedActions: [
        "유효한 40표 JSON 백업 파일인지 확인하고 다시 시도해 주세요."
      ]
    };
  }
};

interface OperatingSettingsCapture {
  defaultAdmin: Record<string, unknown> | undefined;
  holidayApiBaseUrl: string;
  databaseBackupSchedule: string;
  databaseBackupTime: string;
  updateLastSeenPatchNoteVersion: string | null;
  updateLastSkippedVersion: string | null;
  existingReparseMarker: string | null;
  targetSubstitutePolicyEffectiveFrom: string;
  targetChangedSlotPriorityEffectiveFrom: string;
}

const captureOperatingSettings = (
  database: DatabaseSync,
  currentSettings: AppSettingsSnapshot
): OperatingSettingsCapture => {
  const rows = database
    .prepare(
      `SELECT setting_key, value FROM app_setting_entries WHERE setting_key IN (
        'holiday_api_base_url',
        'database_backup_schedule',
        'database_backup_time',
        'update_last_seen_patch_note_version',
        'update_last_skipped_version',
        'substitute_allowance_policy_reparse_marker',
        'substitute_allowance_policy_effective_from',
        'changed_slot_priority_effective_from'
      )`
    )
    .all() as Array<{ setting_key: string; value: string }>;

  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(r.setting_key, r.value);
  }

  return {
    defaultAdmin: database
      .prepare(`SELECT ${TABLE_SCHEMA_COLUMNS.app_users.map(quoteSqlIdentifier).join(", ")} FROM app_users WHERE login_id = ?`)
      .get(DEFAULT_ADMIN_LOGIN_ID) as Record<string, unknown> | undefined,
    holidayApiBaseUrl: map.get("holiday_api_base_url") ?? currentSettings.holidayApiBaseUrl,
    databaseBackupSchedule:
      map.get("database_backup_schedule") ?? currentSettings.databaseBackupSchedule,
    databaseBackupTime: map.get("database_backup_time") ?? currentSettings.databaseBackupTime,
    updateLastSeenPatchNoteVersion: map.get("update_last_seen_patch_note_version") ?? null,
    updateLastSkippedVersion: map.get("update_last_skipped_version") ?? null,
    existingReparseMarker: map.get("substitute_allowance_policy_reparse_marker") ?? null,
    targetSubstitutePolicyEffectiveFrom:
      map.get("substitute_allowance_policy_effective_from") ?? "",
    targetChangedSlotPriorityEffectiveFrom:
      map.get("changed_slot_priority_effective_from") ?? ""
  };
};

const buildFinalAppSettingRows = (input: {
  currentSettings: AppSettingsSnapshot;
  operatingSettings: OperatingSettingsCapture;
  sourceSettingsRows: Array<Record<string, unknown>>;
  resolvedBackupFilePath: string;
  nowIso: string;
  legacyReparseRequested: boolean;
}): Array<{ setting_key: string; value: string; updated_at: string }> => {
  const sourceSettingMap = new Map<string, string>();
  for (const r of input.sourceSettingsRows) {
    if (typeof r.setting_key !== "string" || typeof r.value !== "string") {
      throw new Error("app_setting_entries의 키 또는 값이 문자열이 아닙니다.");
    }
    sourceSettingMap.set(r.setting_key, r.value);
  }

  const finalRows: Array<{ setting_key: string; value: string; updated_at: string }> = [];

  // 분류 1: 설치 대상 기기의 경로 (7개) -> 대상 환경 경로 유지
  const pathKeys: Array<[string, string]> = [
    ["pending_dir", input.currentSettings.pendingDir],
    ["approved_dir", input.currentSettings.approvedDir],
    ["schedule_export_dir", input.currentSettings.scheduleExportDir],
    ["allowance_proposal_export_dir", input.currentSettings.allowanceProposalExportDir],
    ["allowance_attachment1_export_dir", input.currentSettings.allowanceAttachment1ExportDir],
    ["allowance_attachment2_export_dir", input.currentSettings.allowanceAttachment2ExportDir],
    ["database_backup_dir", input.currentSettings.databaseBackupDir]
  ];
  for (const [key, val] of pathKeys) {
    finalRows.push({ setting_key: key, value: val, updated_at: input.nowIso });
  }

  // 분류 2: 이번 선택한 입력 (1개) -> 이번 선택 JSON 경로
  finalRows.push({
    setting_key: "migration_file_path",
    value: input.resolvedBackupFilePath,
    updated_at: input.nowIso
  });

  // 분류 3: 설치 대상 기기의 운영 설정 (6개 중 기본 3개 + 선택 2개 + 마커 1개)
  finalRows.push({
    setting_key: "holiday_api_base_url",
    value: input.operatingSettings.holidayApiBaseUrl,
    updated_at: input.nowIso
  });
  finalRows.push({
    setting_key: "database_backup_schedule",
    value: input.operatingSettings.databaseBackupSchedule,
    updated_at: input.nowIso
  });
  finalRows.push({
    setting_key: "database_backup_time",
    value: input.operatingSettings.databaseBackupTime,
    updated_at: input.nowIso
  });

  // 선택적 운영 키 (대상 기기에 키가 존재하면 보존, 없으면 없는 상태 유지)
  if (input.operatingSettings.updateLastSeenPatchNoteVersion !== null) {
    finalRows.push({
      setting_key: "update_last_seen_patch_note_version",
      value: input.operatingSettings.updateLastSeenPatchNoteVersion,
      updated_at: input.nowIso
    });
  }
  if (input.operatingSettings.updateLastSkippedVersion !== null) {
    finalRows.push({
      setting_key: "update_last_skipped_version",
      value: input.operatingSettings.updateLastSkippedVersion,
      updated_at: input.nowIso
    });
  }

  // 정책 시작일 변경 여부 대조
  const sourceSubstitutePolicy =
    sourceSettingMap.get("substitute_allowance_policy_effective_from") ?? "";
  const sourceChangedSlotPriority =
    sourceSettingMap.get("changed_slot_priority_effective_from") ?? "";

  const policyDateChanged =
    input.operatingSettings.targetSubstitutePolicyEffectiveFrom !== sourceSubstitutePolicy ||
    input.operatingSettings.targetChangedSlotPriorityEffectiveFrom !== sourceChangedSlotPriority;

  if (policyDateChanged || input.legacyReparseRequested) {
    // 정책일 변경 시 marker를 새 ISO 타임스탬프로 설정
    finalRows.push({
      setting_key: "substitute_allowance_policy_reparse_marker",
      value: input.nowIso,
      updated_at: input.nowIso
    });
  } else if (input.operatingSettings.existingReparseMarker !== null) {
    // 정책일이 같더라도 대상 기기에 기존 marker가 이미 존재했으면 그 값 보존
    finalRows.push({
      setting_key: "substitute_allowance_policy_reparse_marker",
      value: input.operatingSettings.existingReparseMarker,
      updated_at: input.nowIso
    });
  }

  // 분류 4: 업무 규칙 (6개) -> 선택 JSON 값 필수 복원
  for (const bizKey of BUSINESS_RULE_KEYS) {
    const sourceVal = sourceSettingMap.get(bizKey);
    if (sourceVal === undefined) {
      throw new Error(`백업 JSON에 필수 업무 규칙 '${bizKey}'가 없습니다.`);
    }
    finalRows.push({
      setting_key: bizKey,
      value: sourceVal,
      updated_at: input.nowIso
    });
  }

  const patternPresets = sourceSettingMap.get(PATTERN_PRESETS_SETTING_KEY);
  for (const [key,value] of sourceSettingMap) {
    if (isCloseEvidence(key)) finalRows.push({setting_key:key,value,updated_at:input.nowIso});
  }
  if (patternPresets !== undefined) finalRows.push({setting_key:PATTERN_PRESETS_SETTING_KEY,value:patternPresets,updated_at:input.nowIso});
  const legacyIdentities = sourceSettingMap.get(LEGACY_IDENTITY_SETTING_KEY);
  if (legacyIdentities !== undefined) finalRows.push({ setting_key: LEGACY_IDENTITY_SETTING_KEY, value: legacyIdentities, updated_at: input.nowIso });

  // 근무지 이름 사전은 설치 경로가 아닌 선택한 백업의 업무 자료다.
  const siteNameOptions = sourceSettingMap.get(SITE_NAME_OPTIONS_SETTING_KEY);
  if (siteNameOptions !== undefined) {
    finalRows.push({ setting_key: SITE_NAME_OPTIONS_SETTING_KEY, value: siteNameOptions, updated_at: input.nowIso });
  }

  return finalRows;
};

/**
 * 임시 데이터베이스에 39개 표 및 2026-09-27 승인 설정 변환을 적용하고 검증한다.
 */
const importJsonBackupIntoDatabase = (input: {
  database: DatabaseSync;
  snapshot: NormalizedJsonBackupSnapshot;
  resolvedBackupFilePath: string;
  currentSettings: AppSettingsSnapshot;
  operatingSettings: OperatingSettingsCapture;
}): {
  warningMessages: string[];
  removedPerformanceEntryCount: number;
  pendingLegacyIdentityCount: number;
} => {
  const { database, snapshot, resolvedBackupFilePath, currentSettings, operatingSettings } = input;
  const warningMessages: string[] = [...snapshot.compatibilityWarnings];
  const identitySetting = snapshot.tables[APP_SETTINGS_TABLE_NAME]?.find(
    (row) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY
  );
  const identityRegistry = identitySetting
    ? parseLegacyIdentityRegistry(JSON.parse(String(identitySetting.value)))
    : undefined;
  // A backup exported after a V1 conversion keeps that conversion's archived Pool rows.
  const preserveLegacyPoolRows = snapshot.schemaVersion === 1 ||
    identityRegistry?.identities.some((identity) => identity.origin === "auto") === true;

  const restoredUsers = (snapshot.tables.app_users ?? []).filter(row => row.login_id !== DEFAULT_ADMIN_LOGIN_ID);
  const defaultAdmin = operatingSettings.defaultAdmin;
  if (defaultAdmin) {
    if (restoredUsers.some(row => row.id === defaultAdmin.id)) {
      throw new Error("백업의 다른 사용자 ID가 이 PC의 기본 admin 계정과 겹칩니다. 백업의 사용자 계정을 확인해 주세요.");
    }
    restoredUsers.push(defaultAdmin);
  }
  warningMessages.push("복원 후 기본 admin은 이 PC에서 쓰던 계정과 비밀번호로 로그인합니다. 다른 계정은 백업의 계정 정보가 적용됩니다.");
  warningMessages.push(
    "실적 파일 등 외부 파일 자체는 JSON 백업에 포함되지 않으므로 기기 간 이동 시 별도 보존이 필요할 수 있습니다."
  );

  let removedPerformanceEntryCount = 0;

  database.exec("BEGIN;");

  try {
    // 1. 일반 39개 표 복원
    for (const tableName of JSON_IMPORT_TABLE_ORDER) {
      const rows = tableName === "app_users" ? restoredUsers : snapshot.tables[tableName] ?? [];
      if (Array.isArray(rows) && rows.length > 0) {
        insertTableRows(database, tableName, rows);
      }
    }

    // 2. DEC-001: 사번 없는 비-BP 실적 1건 안전 제외
    const unassignedEntries = database
      .prepare(
        `
        SELECT id, performance_file_id, logical_key, employee_name, employee_code, work_date, alert_json, is_pool_worker
        FROM performance_entries
        WHERE (employee_code IS NULL OR trim(employee_code) = '')
      `
      )
      .all() as Array<{
      id: string;
      performance_file_id: string;
      logical_key: string;
      employee_name: string;
      employee_code: string | null;
      work_date: string;
      alert_json: string | null;
      is_pool_worker: number | null;
    }>;

    const unassignedNonBpEntries = unassignedEntries.filter(
      (entry) =>
        !isBpDisplayName(entry.employee_name) &&
        (!preserveLegacyPoolRows ||
          (Number(entry.is_pool_worker ?? 0) !== 1 && !isPoolWorkerDisplayName(entry.employee_name)))
    );

    if (unassignedNonBpEntries.length > 0) {
      for (const entry of unassignedNonBpEntries) {
        const hasApproval = database
          .prepare(
            `SELECT 1 FROM performance_approvals WHERE entry_id = ? OR logical_key = ? LIMIT 1`
          )
          .get(entry.id, entry.logical_key);

        const hasVisibility = database
          .prepare(
            `SELECT 1 FROM hidden_approved_performance_rows WHERE entry_id = ? OR logical_key = ? LIMIT 1`
          )
          .get(entry.id, entry.logical_key);

        const hasCalculation = database
          .prepare(
            `SELECT 1 FROM allowance_calculations WHERE performance_entry_id = ? LIMIT 1`
          )
          .get(entry.id);

        if (hasApproval || hasVisibility || hasCalculation) {
          throw new Error(
            `백업 JSON의 사번 없는 실적(${entry.employee_name}, ${entry.work_date})에 승인/숨김/수당 계산 이력이 연결되어 있어 복원할 수 없습니다.`
          );
        }

        const fileRow = database
          .prepare(`SELECT * FROM performance_files WHERE id = ?`)
          .get(entry.performance_file_id) as Record<string, unknown> | undefined;

        let updatedPreview = "[]";
        let updatedWarningCount = 0;

        if (fileRow) {
          const currentPreview = JSON.parse(
            String(fileRow.preview_json ?? "[]")
          ) as Array<Record<string, unknown>>;

          const matchingIndices: number[] = [];
          currentPreview.forEach((previewRow, idx) => {
            const rowEmpName = String(
              previewRow["직원명"] ?? previewRow["employee_name"] ?? previewRow["employeeName"] ?? ""
            ).trim();
            const rowWorkDate = String(
              previewRow["근무날짜"] ?? previewRow["work_date"] ?? previewRow["workDate"] ?? ""
            ).trim();
            if (rowEmpName === entry.employee_name && rowWorkDate === entry.work_date) {
              matchingIndices.push(idx);
            }
          });

          if (matchingIndices.length > 1) {
            throw new Error(
              `백업 JSON의 사번 없는 실적(${entry.employee_name}, ${entry.work_date})에 대응하는 preview 행이 ${matchingIndices.length}개로 모호하여 복원을 중단했습니다.`
            );
          }

          const filteredPreview =
            matchingIndices.length === 1
              ? currentPreview.filter((_, idx) => idx !== matchingIndices[0])
              : currentPreview;
          updatedPreview = JSON.stringify(filteredPreview);

          let deletedEntryAlertCount = 0;
          try {
            const parsedAlerts = JSON.parse(String(entry.alert_json ?? "[]"));
            if (Array.isArray(parsedAlerts)) {
              deletedEntryAlertCount = parsedAlerts.length;
            }
          } catch {
            deletedEntryAlertCount = 0;
          }

          updatedWarningCount = Math.max(
            0,
            Number(fileRow.warning_count ?? 0) - deletedEntryAlertCount
          );
        }

        database.prepare(`DELETE FROM performance_entries WHERE id = ?`).run(entry.id);
        removedPerformanceEntryCount++;

        if (fileRow) {
          const remainingRows = database
            .prepare(`SELECT * FROM performance_entries WHERE performance_file_id = ?`)
            .all(entry.performance_file_id) as Array<Record<string, unknown>>;

          const remainingPayableRows = remainingRows.filter((r) =>
            isPayablePerformanceEntry({
              employeeCode: String(r.employee_code ?? ""),
              employeeName: String(r.employee_name ?? ""),
              isPoolWorker: Number(r.is_pool_worker ?? 0) === 1,
              section: r.section ? (String(r.section) as PerformanceEntrySection) : undefined,
              substituteAllowanceEligible:
                r.substitute_allowance_eligible === null || r.substitute_allowance_eligible === undefined
                  ? undefined
                  : Number(r.substitute_allowance_eligible) === 1,
              substituteAllowanceReasonCode: r.substitute_allowance_reason_code
                ? (String(r.substitute_allowance_reason_code) as SubstituteAllowanceReasonCode)
                : undefined
            })
          );
          const remainingPayableCount = remainingPayableRows.length;
          const remainingPayableEntryIds = new Set(
            remainingPayableRows.map((r) => String(r.id))
          );

          const approvalHistoryRows = database
            .prepare(
              `SELECT entry_id, decision, processed_at FROM performance_approvals WHERE file_id = ? ORDER BY processed_at DESC, id DESC`
            )
            .all(entry.performance_file_id) as Array<{
            entry_id: string | null;
            decision: string | null;
            processed_at: string;
          }>;

          let resolvedApprovedCount: number;

          if (approvalHistoryRows.length === 0) {
            resolvedApprovedCount = Math.min(
              remainingPayableCount,
              Number(fileRow.approved_entry_count ?? 0)
            );
          } else {
            const latestDecisionByEntryId = new Map<string, string>();
            for (const row of approvalHistoryRows) {
              const entryId = row.entry_id ? String(row.entry_id) : "";
              if (entryId && !latestDecisionByEntryId.has(entryId)) {
                latestDecisionByEntryId.set(entryId, String(row.decision ?? ""));
              }
            }

            let payableApprovedCount = 0;
            for (const [entryId, decision] of latestDecisionByEntryId.entries()) {
              if (decision === "approved" && remainingPayableEntryIds.has(entryId)) {
                payableApprovedCount++;
              }
            }

            resolvedApprovedCount = payableApprovedCount;
          }

          database
            .prepare(
              `
              UPDATE performance_files
              SET preview_json = ?,
                  entry_count = ?,
                  approved_entry_count = ?,
                  warning_count = ?
              WHERE id = ?
            `
            )
            .run(
              updatedPreview,
              remainingPayableCount,
              resolvedApprovedCount,
              updatedWarningCount,
              entry.performance_file_id
            );
        }
      }

      warningMessages.push(
        `백업 JSON의 사번 없는 실적 ${removedPerformanceEntryCount}건을 V4 복원 대상에서 제거했습니다. 원본 백업은 변경하지 않았습니다.`
      );
    }

    // 3. app_setting_entries 복원 (2026-09-27 사용자 승인 설정 변환 정책)
    const finalSettingsRows = buildFinalAppSettingRows({
      currentSettings,
      operatingSettings,
      sourceSettingsRows: snapshot.tables[APP_SETTINGS_TABLE_NAME] ?? [],
      legacyReparseRequested: snapshot.legacyReparseRequested,
      resolvedBackupFilePath,
      nowIso: new Date().toISOString()
    });

    insertTableRows(database, APP_SETTINGS_TABLE_NAME, finalSettingsRows);

    // A JSON restore transfers these DB records even when the target has no source workbook.
    const restoredPendingFiles = database.prepare(
      "SELECT id FROM performance_files WHERE directory_type = 'pending' ORDER BY id"
    ).all();
    if (restoredPendingFiles.length > 0) {
      database.prepare("INSERT INTO app_setting_entries (setting_key, value, updated_at) VALUES (?, ?, ?)")
        .run(RESTORED_PENDING_FILE_IDS_SETTING_KEY, JSON.stringify(restoredPendingFiles.map(({ id }) => id)), new Date().toISOString());
    }

    // v1 복원일 경우: 최종 target raw 적용일로 초기 정책 생성 (caller-owned restore transaction)
    if (snapshot.schemaVersion === 1) {
      initializePolicyHistory(database);
    }

    // 경고 메시지 3: 경로 설정 유지 경고
    warningMessages.push("백업 JSON의 경로 설정은 무시하고 현재 환경 경로를 유지했습니다.");

    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  }

  // SQLite PRAGMA 무결성 검증
  const quickCheckResult = database.prepare("PRAGMA quick_check;").all() as Array<{
    quick_check: string;
  }>;
  if (quickCheckResult.length === 0 || quickCheckResult[0].quick_check !== "ok") {
    throw new Error(
      `데이터베이스 quick_check 검증에 실패했습니다: ${JSON.stringify(quickCheckResult)}`
    );
  }

  const integrityCheckResult = database.prepare("PRAGMA integrity_check;").all() as Array<{
    integrity_check: string;
  }>;
  if (integrityCheckResult.length === 0 || integrityCheckResult[0].integrity_check !== "ok") {
    throw new Error(
      `데이터베이스 integrity_check 검증에 실패했습니다: ${JSON.stringify(integrityCheckResult)}`
    );
  }

  const pendingLegacyIdentityCount = countPendingLegacyIdentities(identityRegistry);
  if (pendingLegacyIdentityCount > 0) {
    warningMessages.push(
      `사번이 비어 있던 과거 실적 ${pendingLegacyIdentityCount.toLocaleString("ko-KR")}건에 임시 사번(LEGACY-UNKNOWN-)을 자동 부여했습니다. 복원 후 실적 관리에서 조회할 수 있습니다.`
    );
  }

  return {
    warningMessages,
    removedPerformanceEntryCount,
    pendingLegacyIdentityCount
  };
};

const prepareAndImportCandidateSnapshot = (input: {
  database: DatabaseSync;
  snapshot: NormalizedJsonBackupSnapshot;
  fileSha256: string;
  resolvedBackupFilePath: string;
  currentSettings: AppSettingsSnapshot;
  operatingSettings: OperatingSettingsCapture;
}) => {
  const candidateSnapshot =
    input.snapshot.schemaVersion === 1
      ? prepareAutoLegacyIdentityV1Backup({
          snapshot: input.snapshot,
          sourceSha256: input.fileSha256
        }).snapshot
      : input.snapshot;
  return importJsonBackupIntoDatabase({
    database: input.database,
    snapshot: candidateSnapshot,
    resolvedBackupFilePath: input.resolvedBackupFilePath,
    currentSettings: input.currentSettings,
    operatingSettings: input.operatingSettings
  });
};

/** Probe the existing startup backfill inside a rolled-back savepoint on the isolated candidate. */
const assertLegacyEmploymentInitializationCanRun = (database: DatabaseSync): void => {
  database.exec("SAVEPOINT w11_candidate_employment");
  try {
    database.exec(`INSERT INTO employee_employment_periods(id,employee_id,start_date,end_date,closure_provenance_complete,created_at,updated_at)
      SELECT 'legacy:'||employees.id,employees.id,employees.hire_date,employees.retire_date,
        CASE WHEN employees.status='retired' THEN 0 ELSE 1 END,employees.created_at,employees.updated_at
      FROM employees WHERE employees.hire_date IS NOT NULL AND TRIM(employees.hire_date)<>''
        AND NOT EXISTS(SELECT 1 FROM employee_employment_periods WHERE employee_employment_periods.employee_id=employees.id)`);
    database.exec("ROLLBACK TO SAVEPOINT w11_candidate_employment; RELEASE SAVEPOINT w11_candidate_employment");
  } catch (error) {
    try { database.exec("ROLLBACK TO SAVEPOINT w11_candidate_employment; RELEASE SAVEPOINT w11_candidate_employment"); } catch { /* Keep the original candidate validation failure. */ }
    throw new Error("복원할 자료의 입사일·퇴사일과 재직기간을 확인하지 못했습니다. 기존 데이터는 교체하지 않았습니다. 원본 백업의 날짜 순서와 재직기간 연결을 확인한 뒤 다시 미리보기해 주세요.", { cause: error });
  }
};

/**
 * 2. 복원 미리보기
 */
export const previewDatabaseMigrationUpdate = (input: {
  userDataPath: string;
  backupFilePath: string;
  env?: NodeJS.ProcessEnv;
  onPreviewSuccess?: () => void;
}): JsonDatabaseRestorePreview => {
  purgeExpiredTokens();

  const { backupFilePath: resolvedBackupFilePath } = resolveDatabaseMigrationInput(input);
  const { snapshot, fileSha256 } = parseAndValidateBackupJson(resolvedBackupFilePath);
  const employeeHireDateReview = buildImportedEmployeeHireDateReview(snapshot.tables.employees ?? [], fileSha256);

  // 저장소 초기화
  initializeSqliteStorage({
    userDataPath: input.userDataPath,
    env: input.env
  });

  const currentSettings = getStoredAppSettingsSnapshot({
    userDataPath: input.userDataPath,
    env: input.env
  });

  const liveDbBeforeClose = getRequiredDatabase();
  if (!isPolicyHistoryInitialized(liveDbBeforeClose)) {
    initializePolicyHistory(liveDbBeforeClose);
  }
  const operatingSettings = captureOperatingSettings(liveDbBeforeClose, currentSettings);

  const tempDatabasePath = path.join(
    ensureMigrationDirectory(currentSettings.databasePath),
    `preview-${Date.now()}-${randomUUID()}.sqlite`
  );

  closeSqliteStorage();

  const nextRowCounts = new Map<string, number>();
  let warningMessages: string[] = [];
  let pendingLegacyIdentityCount = 0;

  try {
    initializeSqliteStorage({
      dbPath: tempDatabasePath,
      userDataPath: input.userDataPath,
      env: input.env
    });

    const tempDb = getRequiredDatabase();
    const importResult = prepareAndImportCandidateSnapshot({
      database: tempDb,
      snapshot,
      fileSha256,
      resolvedBackupFilePath,
      currentSettings,
      operatingSettings
    });

    warningMessages = importResult.warningMessages;
    pendingLegacyIdentityCount = importResult.pendingLegacyIdentityCount;
    assertLegacyEmploymentInitializationCanRun(tempDb);

    const allTables = listUserTableNames(tempDb);
    for (const tableName of allTables) {
      const row = tempDb
        .prepare(`SELECT COUNT(*) as count FROM ${quoteSqlIdentifier(tableName)}`)
        .get() as { count: number };
      nextRowCounts.set(tableName, row.count);
    }
  } finally {
    closeSqliteStorage();
    removeSqliteSidecars(tempDatabasePath);
    rmSync(tempDatabasePath, { force: true });

    // 운영 DB 복원 및 재열기
    initializeSqliteStorage({
      dbPath: currentSettings.databasePath,
      userDataPath: input.userDataPath,
      env: input.env
    });
  }

  const liveDb = getRequiredDatabase();
  if (!isPolicyHistoryInitialized(liveDb)) {
    initializePolicyHistory(liveDb);
  }

  // Sol 코드 전략 4: HTTP 미리보기 성공 시 access_logs 1행을 토큰 발급 전에 동기 콜백으로 기록
  if (input.onPreviewSuccess) {
    input.onPreviewSuccess();
  }

  // 활동 기록 후 현재 live DB의 40개 표 상태 및 지문 확정
  const liveTables = listUserTableNames(liveDb);
  const liveTableSet = new Set(liveTables);

  const tableImpacts: JsonDatabaseTableImpact[] = [];
  const all40Tables = [
    ...JSON_IMPORT_TABLE_ORDER.filter((t) => liveTableSet.has(t)),
    APP_SETTINGS_TABLE_NAME
  ];

  for (const tableName of all40Tables) {
    const row = liveDb
      .prepare(`SELECT COUNT(*) as count FROM ${quoteSqlIdentifier(tableName)}`)
      .get() as { count: number };

    tableImpacts.push({
      tableName,
      currentRowCount: row.count,
      nextRowCount: nextRowCounts.get(tableName) ?? 0
    });
  }

  const databaseFingerprint = computeDatabaseContentFingerprint(liveDb);

  const previewToken = randomUUID();
  const expiresAt = Date.now() + TOKEN_TTL_MS;

  previewTokens.set(previewToken, {
    token: previewToken,
    backupFilePath: resolvedBackupFilePath,
    backupSha256: fileSha256,
    databaseFingerprint,
    workspaceFingerprint: workspaceFingerprint(input.userDataPath),
    expiresAt
  });

  return {
    sourceType: "json",
    backupFilePath: resolvedBackupFilePath,
    backupSha256: fileSha256,
    schemaVersion: String(snapshot.schemaVersion),
    previewToken,
    expiresAt: new Date(expiresAt).toISOString(),
    tableImpacts,
    warningMessages,
    previewedAt: new Date().toISOString(),
    pendingLegacyIdentityCount,
    employeeHireDateReview
  };
};

/**
 * 3. 복원 실행
 */
export const runDatabaseMigrationUpdate = async (input: {
  userDataPath: string;
  backupFilePath: string;
  backupSha256: string;
  previewToken: string;
  confirmationText: "교체";
  env?: NodeJS.ProcessEnv;
}): Promise<JsonDatabaseRestoreSummary> => {
  purgeExpiredTokens();

  if (input.confirmationText !== "교체") {
    throw new Error("확인 문구가 올바르지 않습니다. 정확히 '교체'를 입력해야 합니다.");
  }

  const { backupFilePath: resolvedBackupFilePath } = resolveDatabaseMigrationInput(input);

  // 토큰 검증
  const tokenEntry = previewTokens.get(input.previewToken);
  if (!tokenEntry || tokenEntry.expiresAt <= Date.now()) {
    throw new Error(
      "유효하지 않거나 만료된 미리보기 토큰입니다. 다시 미리보기를 진행해 주세요."
    );
  }

  if (path.resolve(tokenEntry.backupFilePath) !== path.resolve(resolvedBackupFilePath)) {
    throw new Error("미리보기 시점과 다른 백업 파일 경로입니다. 다시 미리보기를 진행해 주세요.");
  }

  if (tokenEntry.backupSha256 !== input.backupSha256) {
    throw new Error("요청된 백업 SHA와 미리보기 토큰 SHA가 일치하지 않습니다.");
  }

  // 실시간 백업 파일 바이트 SHA 재검증 (N4)
  const currentFileSha = computeFileSha256(resolvedBackupFilePath);
  if (currentFileSha.toLowerCase() !== tokenEntry.backupSha256.toLowerCase()) {
    throw new Error("미리보기 이후 백업 파일이 변경되었습니다. 다시 미리보기를 진행해 주세요.");
  }

  // 라이브 DB 연결 및 지문 검증 (N4)
  initializeSqliteStorage({
    userDataPath: input.userDataPath,
    env: input.env
  });

  const currentSettings = getStoredAppSettingsSnapshot({
    userDataPath: input.userDataPath,
    env: input.env
  });

  const liveDb = getRequiredDatabase();
  if (!isPolicyHistoryInitialized(liveDb)) {
    initializePolicyHistory(liveDb);
  }
  const currentFingerprint = computeDatabaseContentFingerprint(liveDb);

  if (currentFingerprint !== tokenEntry.databaseFingerprint) {
    throw new Error(
      "미리보기 이후 데이터베이스 내용이 변경되었습니다. 다시 미리보기를 진행해 주세요."
    );
  }

  const checkWorkspace = () => {
    if (workspaceFingerprint(input.userDataPath) !== tokenEntry.workspaceFingerprint) {
      throw new Error("미리보기 이후 가이드나 시뮬레이션 안이 바뀌었습니다. 다시 미리보기를 진행해 주세요.");
    }
  };
  checkWorkspace();

  // 토큰 1회 소비 (N4)
  previewTokens.delete(input.previewToken);

  // 교체 전 현재 DB의 사전 백업 완료 및 확인
  const backupBeforeRestore: JsonDatabaseBackupSummary = await runDatabaseBackupNow({
    userDataPath: input.userDataPath,
    env: input.env
  });

  if (!existsSync(backupBeforeRestore.jsonBackupPath)) {
    throw new Error("사전 백업 파일이 생성되지 않아 복원을 중단했습니다.");
  }

  // await 사이 원본 파일이나 운영 DB 변경 여부 재확인 (C03, N6)
  const postBackupFileSha = computeFileSha256(resolvedBackupFilePath);
  if (postBackupFileSha.toLowerCase() !== tokenEntry.backupSha256.toLowerCase()) {
    throw new Error("사전 백업 중 백업 원본 파일이 변경되었습니다.");
  }

  // C03: 사전 백업 await 도중 live DB 변경(새 승인/실적 등) 감지
  checkWorkspace();
  const postBackupDbFingerprint = computeDatabaseContentFingerprint(liveDb);
  if (postBackupDbFingerprint !== tokenEntry.databaseFingerprint) {
    throw new Error(
      "사전 백업 진행 중 데이터베이스 내용이 변경되었습니다. 다시 미리보기를 진행해 주세요."
    );
  }

  // C03: 실제 파싱된 버퍼의 SHA와 미리보기 토큰 SHA 대조
  const { snapshot, fileSha256: parsedSha } = parseAndValidateBackupJson(resolvedBackupFilePath);
  const employeeHireDateReview = buildImportedEmployeeHireDateReview(snapshot.tables.employees ?? [], parsedSha);
  if (parsedSha.toLowerCase() !== tokenEntry.backupSha256.toLowerCase()) {
    throw new Error("파싱된 백업 파일 해시가 미리보기 토큰 해시와 일치하지 않습니다.");
  }

  // C01: 대상 기기의 6운영 설정 live DB에서 캡처
  const operatingSettings = captureOperatingSettings(liveDb, currentSettings);

  const tempDatabasePath = path.join(
    ensureMigrationDirectory(currentSettings.databasePath),
    `restore-${Date.now()}-${randomUUID()}.sqlite`
  );

  // 비동기 사전 백업 중 생긴 잠금도 기존 연결을 닫기 직전에 확인한다.
  liveDb.exec("BEGIN IMMEDIATE");
  liveDb.exec("ROLLBACK");
  closeSqliteStorage();

  let warningMessages: string[] = [];
  let pendingLegacyIdentityCount = 0;
  const tableResults: JsonDatabaseTableImpact[] = [];

  try {
    initializeSqliteStorage({
      dbPath: tempDatabasePath,
      userDataPath: input.userDataPath,
      env: input.env
    });

    const tempDb = getRequiredDatabase();
    const importResult = prepareAndImportCandidateSnapshot({
      database: tempDb,
      snapshot,
      fileSha256: parsedSha,
      resolvedBackupFilePath,
      currentSettings,
      operatingSettings
    });

    warningMessages = importResult.warningMessages;
    pendingLegacyIdentityCount = importResult.pendingLegacyIdentityCount;
    assertLegacyEmploymentInitializationCanRun(tempDb);

    const tempTables = listUserTableNames(tempDb);
    for (const tableName of tempTables) {
      const row = tempDb
        .prepare(`SELECT COUNT(*) as count FROM ${quoteSqlIdentifier(tableName)}`)
        .get() as { count: number };
      tableResults.push({
        tableName,
        currentRowCount: 0, // 교체 후 결과
        nextRowCount: row.count
      });
    }

    closeSqliteStorage();

    // 기존 데이터베이스 파일을 새 복원 DB로 원자적 교체
    replaceWithWorkspace(input.userDataPath, currentSettings.databasePath, tempDatabasePath, snapshot.workspace,
      () => replaceDatabaseFileAtomically(currentSettings.databasePath, tempDatabasePath));

    // 새 라이브 DB 재열기
    initializeSqliteStorage({
      dbPath: currentSettings.databasePath,
      userDataPath: input.userDataPath,
      env: input.env
    });

    return {
      sourceType: "json",
      backupFilePath: resolvedBackupFilePath,
      sourceBackupSha256: tokenEntry.backupSha256,
      databasePath: currentSettings.databasePath,
      tableResults,
      backupBeforeRestore,
      warningMessages,
      completedAt: new Date().toISOString(),
      pendingLegacyIdentityCount,
      employeeHireDateReview
    };
  } catch (error) {
    closeSqliteStorage();
    removeSqliteSidecars(tempDatabasePath);
    rmSync(tempDatabasePath, { force: true });

    // 실패 시 기존 운영 DB 유지 및 재열기
    initializeSqliteStorage({
      dbPath: currentSettings.databasePath,
      userDataPath: input.userDataPath,
      env: input.env
    });

    throw error;
  }
};
