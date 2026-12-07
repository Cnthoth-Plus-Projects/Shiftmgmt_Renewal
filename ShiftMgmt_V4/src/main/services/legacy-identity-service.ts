import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isBpDisplayName } from "../../shared/domain/employment-type";
import { isPoolWorkerDisplayName } from "../../shared/domain/performance-file";
import type { AuthSession } from "../../shared/domain/model";
import {
  countPendingLegacyIdentities,
  LEGACY_IDENTITY_SETTING_KEY,
  isLegacyUnknownCode,
  parseLegacyIdentityRegistry,
  validateLegacyIdentityBindings,
  type LegacyIdentity,
  type LegacyIdentityRegistry,
  type LegacyIdentityResolveInput,
  type LegacyIdentitySummary,
  type LegacyIdentityTables
} from "../../shared/domain/legacy-identity";
import { getSqliteDatabase } from "./sqlite-storage-service";

type Row = Record<string, unknown>;
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const boundTables = [
  "employees",
  "performance_entries",
  "performance_approvals",
  "allowance_calculations",
  "allowance_approvals",
  "hidden_approved_performance_rows"
] as const;
const PREVIEW_CODE_KEYS = ["사번", "사원번호", "employee_code", "employeeCode"] as const;
const PREVIEW_NAME_KEYS = ["직원명", "성명", "이름", "employee_name", "employeeName"] as const;
const PREVIEW_DATE_KEYS = ["근무날짜", "근무일", "날짜", "work_date", "workDate"] as const;
const PREVIEW_SITE_KEYS = ["근무지", "site_name", "siteName"] as const;

const needDatabase = (): DatabaseSync => { const db = getSqliteDatabase(); if (!db) throw Error("데이터베이스를 먼저 열어 주세요."); return db; };
const registryFromDatabase = (db: DatabaseSync): LegacyIdentityRegistry | undefined => {
  const row = db.prepare("SELECT value FROM app_setting_entries WHERE setting_key=?").get(LEGACY_IDENTITY_SETTING_KEY);
  return row ? parseLegacyIdentityRegistry(JSON.parse(String(row.value))) : undefined;
};
const bindingTables = (db: DatabaseSync): LegacyIdentityTables => Object.fromEntries(boundTables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all() as Row[]]));
const pickPreviewText = (row: Row, keys: readonly string[]): string => {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null) {
      const normalized = String(value).trim();
      if (normalized) return normalized;
    }
  }
  return "";
};
const isExcludedLegacyTempEntry = (row: Row): boolean =>
  Number(row.is_pool_worker ?? 0) === 1 ||
  isPoolWorkerDisplayName(String(row.employee_name ?? "")) ||
  isBpDisplayName(String(row.employee_name ?? ""));
const pushGrouped = (map: Map<string, Row[]>, key: string, row: Row): void => {
  if (!key) return;
  const bucket = map.get(key);
  if (bucket) bucket.push(row);
  else map.set(key, [row]);
};

/** Automatically assign deterministic temporary codes to V1 unassigned non-Pool/non-BP rows before candidate import. */
export function prepareAutoLegacyIdentityV1Backup<
  T extends { schemaVersion: number; createdAt?: string; generatedAt?: string; tables: LegacyIdentityTables }
>(input: {
  snapshot: T;
  sourceSha256: string;
  nowIso?: string;
}): { snapshot: T; registry?: LegacyIdentityRegistry; assignedCount: number; pendingCount: number } {
  if (input.snapshot.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(input.sourceSha256)) {
    throw Error("원본 V1 백업과 정확한 원본 해시를 지정해 주세요.");
  }
  const sourceTables = input.snapshot.tables;
  const existingSetting = (sourceTables.app_setting_entries ?? []).find(
    (row) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY
  );
  const existingRegistry = existingSetting
    ? parseLegacyIdentityRegistry(JSON.parse(String(existingSetting.value)))
    : undefined;
  validateLegacyIdentityBindings(existingRegistry, sourceTables);

  const candidateEntries = (sourceTables.performance_entries ?? []).filter(
    (row) => !String(row.employee_code ?? "").trim() && !isExcludedLegacyTempEntry(row)
  );
  if (candidateEntries.length === 0) {
    return {
      snapshot: input.snapshot,
      registry: existingRegistry,
      assignedCount: 0,
      pendingCount: countPendingLegacyIdentities(existingRegistry)
    };
  }

  const snapshot = structuredClone(input.snapshot);
  const tables = snapshot.tables;
  const entries = tables.performance_entries ?? [];
  const approvals = tables.performance_approvals ?? [];
  const calculations = tables.allowance_calculations ?? [];
  const reviews = tables.allowance_approvals ?? [];
  const hiddenRows = tables.hidden_approved_performance_rows ?? [];
  const files = tables.performance_files ?? [];

  const usedCodes = new Set<string>();
  const addUsedCode = (value: unknown) => {
    const trimmed = String(value ?? "").trim();
    if (trimmed) usedCodes.add(trimmed);
  };
  for (const tableRows of [tables.employees ?? [], entries, approvals, calculations, reviews]) {
    for (const row of tableRows) addUsedCode(row.employee_code);
  }
  for (const approval of approvals) {
    try {
      const parsed = JSON.parse(String(approval.snapshot_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.entry && typeof parsed.entry === "object") {
        addUsedCode((parsed.entry as Row).employeeCode);
      }
    } catch {
      // Malformed snapshots are rejected explicitly when resolving linked records.
    }
  }

  const entriesByLogicalKey = new Map<string, Row[]>();
  for (const row of entries) {
    pushGrouped(entriesByLogicalKey, String(row.logical_key ?? ""), row);
  }
  const usedLogicalKeys = new Set(entriesByLogicalKey.keys());
  for (const row of approvals) {
    const k = String(row.logical_key ?? "");
    if (k) usedLogicalKeys.add(k);
  }
  for (const row of hiddenRows) {
    const k = String(row.logical_key ?? "");
    if (k) usedLogicalKeys.add(k);
  }

  const approvalsByEntryId = new Map<string, Row[]>();
  const approvalsByLogicalKey = new Map<string, Row[]>();
  const approvalById = new Map<string, Row>();
  for (const row of approvals) {
    const id = String(row.id ?? "");
    if (id) approvalById.set(id, row);
    pushGrouped(approvalsByEntryId, String(row.entry_id ?? ""), row);
    pushGrouped(approvalsByLogicalKey, String(row.logical_key ?? ""), row);
  }

  const hiddenByEntryId = new Map<string, Row[]>();
  const hiddenByApprovalId = new Map<string, Row[]>();
  const hiddenByLogicalKey = new Map<string, Row[]>();
  for (const row of hiddenRows) {
    pushGrouped(hiddenByEntryId, String(row.entry_id ?? ""), row);
    pushGrouped(hiddenByApprovalId, String(row.approval_id ?? ""), row);
    pushGrouped(hiddenByLogicalKey, String(row.logical_key ?? ""), row);
  }

  const calcsByEntryId = new Map<string, Row[]>();
  const calcsByApprovalId = new Map<string, Row[]>();
  for (const row of calculations) {
    pushGrouped(calcsByEntryId, String(row.performance_entry_id ?? ""), row);
    pushGrouped(calcsByApprovalId, String(row.performance_approval_id ?? ""), row);
  }

  const reviewsByCalculationId = new Map<string, Row[]>();
  for (const row of reviews) {
    pushGrouped(reviewsByCalculationId, String(row.calculation_id ?? ""), row);
  }

  const targetEntries = entries.filter(
    (row) => !String(row.employee_code ?? "").trim() && !isExcludedLegacyTempEntry(row)
  );
  const usedIdentityIds = new Set<string>();
  if (existingRegistry) {
    for (const item of existingRegistry.identities) {
      usedIdentityIds.add(item.id);
      addUsedCode(item.initialCode);
      addUsedCode(item.currentCode);
      if (item.resolution) addUsedCode(item.resolution.employeeCode);
      for (const change of item.logicalKeyChanges) {
        if (change.previousKey) usedLogicalKeys.add(change.previousKey);
        if (change.migratedKey) usedLogicalKeys.add(change.migratedKey);
      }
    }
  }

  const allocateIdentityId = (entryId: string): string => {
    let attempt = 0;
    while (true) {
      const seed = attempt === 0 ? `${input.sourceSha256}:auto-id:${entryId}` : `${input.sourceSha256}:auto-id:${entryId}:${attempt}`;
      const candidate = `legacy-auto-${digest(seed).slice(0, 16)}`;
      if (!usedIdentityIds.has(candidate)) {
        usedIdentityIds.add(candidate);
        return candidate;
      }
      attempt++;
    }
  };

  const allocateTempCode = (entryId: string): string => {
    let attempt = 0;
    while (true) {
      const seed = attempt === 0 ? `${input.sourceSha256}:${entryId}` : `${input.sourceSha256}:${entryId}:${attempt}`;
      const candidate = `LEGACY-UNKNOWN-${digest(seed).slice(0, 12).toUpperCase()}`;
      if (!usedCodes.has(candidate)) {
        usedCodes.add(candidate);
        return candidate;
      }
      attempt++;
    }
  };

  const allocateLogicalKey = (identityId: string, oldKey: string): string => {
    let attempt = 0;
    while (true) {
      const suffix = attempt === 0 ? oldKey : `${oldKey}:${attempt}`;
      const candidate = `legacy-person:${identityId}:${digest(suffix).slice(0, 24)}`;
      if (!usedLogicalKeys.has(candidate)) {
        usedLogicalKeys.add(candidate);
        return candidate;
      }
      attempt++;
    }
  };

  interface PlannedEntryAssignment {
    entry: Row;
    entryId: string;
    name: string;
    identityId: string;
    code: string;
    migratedLogicalKey?: string;
    previousLogicalKey: string;
    directApprovals: Row[];
    parsedApprovalSnapshots: Map<string, Row>;
    directCalculations: Row[];
    directReviews: Row[];
  }

  const plans: PlannedEntryAssignment[] = [];

  // Phase 1: Verify direct ownership and logical_key isolation before mutating any row.
  for (const entry of targetEntries) {
    const entryId = String(entry.id ?? "").trim();
    const name = String(entry.employee_name ?? "").trim();
    const oldKey = String(entry.logical_key ?? "");
    if (!entryId || !name) {
      throw Error("백업 JSON의 사번 없는 실적에 필수 식별자 또는 직원명이 비어 있어 임시 사번을 부여할 수 없습니다.");
    }

    const identityId = allocateIdentityId(entryId);
    const code = allocateTempCode(entryId);
    const directApprovals = approvalsByEntryId.get(entryId) ?? [];
    const directApprovalIds = new Set(directApprovals.map((row) => String(row.id)));
    const parsedApprovalSnapshots = new Map<string, Row>();

    for (const approval of directApprovals) {
      const approvalName = String(approval.employee_name ?? "").trim();
      const approvalCode = String(approval.employee_code ?? "").trim();
      const approvalKey = String(approval.logical_key ?? "");
      if (approvalName !== name || approvalCode) {
        throw Error(`${name}(${entryId}): 직접 연결된 승인 기록의 신원이 서로 달라 복원할 수 없습니다.`);
      }
      if (approvalKey && oldKey && approvalKey !== oldKey) {
        throw Error(`${name}(${entryId}): 직접 연결된 승인 기록의 식별 키가 일치하지 않습니다.`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(approval.snapshot_json ?? ""));
      } catch {
        throw Error(`${name}(${entryId}): 승인 스냅샷 JSON이 올바르지 않습니다.`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw Error(`${name}(${entryId}): 승인 스냅샷 형식이 올바르지 않습니다.`);
      }
      const parsedObj = parsed as Row;
      if ("entry" in parsedObj && parsedObj.entry !== undefined) {
        if (!parsedObj.entry || typeof parsedObj.entry !== "object" || Array.isArray(parsedObj.entry)) {
          throw Error(`${name}(${entryId}): 승인 스냅샷 항목 형식이 올바르지 않습니다.`);
        }
        const snapEntry = parsedObj.entry as Row;
        if (
          String(snapEntry.employeeName ?? "").trim() !== name ||
          String(snapEntry.id ?? "") !== entryId ||
          String(snapEntry.employeeCode ?? "").trim()
        ) {
          throw Error(`${name}(${entryId}): 승인 당시 인력 정보가 일치하지 않습니다.`);
        }
      }
      parsedApprovalSnapshots.set(String(approval.id), parsedObj);
    }

    for (const hidden of hiddenByEntryId.get(entryId) ?? []) {
      const hiddenApprovalId = String(hidden.approval_id ?? "");
      const linkedApproval = approvalById.get(hiddenApprovalId);
      if (
        !directApprovalIds.has(hiddenApprovalId) ||
        !linkedApproval ||
        String(linkedApproval.entry_id ?? "") !== entryId ||
        String(hidden.logical_key ?? "") !== oldKey
      ) {
        throw Error(`${name}(${entryId}): 직접 연결된 숨김 행과 승인 소유권이 서로 모순됩니다.`);
      }
    }
    for (const approvalId of directApprovalIds) {
      for (const hidden of hiddenByApprovalId.get(approvalId) ?? []) {
        if (String(hidden.entry_id ?? "") !== entryId || String(hidden.logical_key ?? "") !== oldKey) {
          throw Error(`${name}(${entryId}): 승인 행과 숨김 행의 실적 연결이 서로 모순됩니다.`);
        }
      }
    }

    const calcMap = new Map<string, Row>();
    for (const calc of calcsByEntryId.get(entryId) ?? []) calcMap.set(String(calc.id), calc);
    for (const approvalId of directApprovalIds) {
      for (const calc of calcsByApprovalId.get(approvalId) ?? []) calcMap.set(String(calc.id), calc);
    }
    const directCalculations = [...calcMap.values()];
    for (const calc of directCalculations) {
      const calcEntryId = String(calc.performance_entry_id ?? "").trim();
      const calcApprovalId = String(calc.performance_approval_id ?? "").trim();
      if ((calcEntryId && calcEntryId !== entryId) || !directApprovalIds.has(calcApprovalId)) {
        throw Error(`${name}(${entryId}): 직접 연결된 수당 계산과 승인/실적 소유권이 서로 모순됩니다.`);
      }
      if (String(calc.employee_name ?? "").trim() !== name || String(calc.employee_code ?? "").trim()) {
        throw Error(`${name}(${entryId}): 직접 연결된 계산 기록의 신원이 일치하지 않습니다.`);
      }
    }

    const reviewMap = new Map<string, Row>();
    for (const calc of directCalculations) {
      for (const review of reviewsByCalculationId.get(String(calc.id)) ?? []) {
        reviewMap.set(String(review.id), review);
      }
    }
    const directReviews = [...reviewMap.values()];
    for (const review of directReviews) {
      if (String(review.employee_name ?? "").trim() !== name || String(review.employee_code ?? "").trim()) {
        throw Error(`${name}(${entryId}): 수당 검토 기록의 신원이 일치하지 않습니다.`);
      }
    }

    let migratedLogicalKey: string | undefined;
    if (oldKey) {
      const foreignApprovalsOnKey = (approvalsByLogicalKey.get(oldKey) ?? []).filter(
        (row) => String(row.entry_id ?? "") !== entryId
      );
      const foreignHiddenOnKey = (hiddenByLogicalKey.get(oldKey) ?? []).filter(
        (row) => String(row.entry_id ?? "") !== entryId
      );
      const hasForeignHistory = foreignApprovalsOnKey.length > 0 || foreignHiddenOnKey.length > 0;
      if (hasForeignHistory && directApprovals.length > 0) {
        throw Error(`${name}(${entryId}): 승인된 실적과 타인의 승인 식별 키(${oldKey})가 충돌합니다.`);
      }
      const sharedEntryKey = (entriesByLogicalKey.get(oldKey)?.length ?? 0) > 1;
      if (directApprovals.length === 0 && (hasForeignHistory || sharedEntryKey)) {
        migratedLogicalKey = allocateLogicalKey(identityId, oldKey);
      }
    }

    plans.push({
      entry,
      entryId,
      name,
      identityId,
      code,
      migratedLogicalKey,
      previousLogicalKey: oldKey,
      directApprovals,
      parsedApprovalSnapshots,
      directCalculations,
      directReviews
    });
  }

  // Phase 2: Apply mutations to cloned snapshot & build registry.
  const createdAtCandidate = snapshot.generatedAt ?? snapshot.createdAt ?? input.nowIso ?? new Date().toISOString();
  const createdAt = Number.isFinite(Date.parse(String(createdAtCandidate)))
    ? String(createdAtCandidate)
    : input.nowIso ?? new Date().toISOString();
  const registry: LegacyIdentityRegistry = existingRegistry
    ? structuredClone(existingRegistry)
    : {
        version: 1,
        sourceSha256: input.sourceSha256,
        createdAt,
        identities: []
      };

  const plansByFileId = new Map<string, PlannedEntryAssignment[]>();
  const targetEntryById = new Map(plans.map((p) => [p.entryId, p]));
  const allUnassignedByFileAndName = new Map<string, Row[]>();
  for (const row of entries) {
    const fId = String(row.performance_file_id ?? "");
    const eName = String(row.employee_name ?? "").trim();
    if (!String(row.employee_code ?? "").trim() && !isExcludedLegacyTempEntry(row) && fId && eName) {
      pushGrouped(allUnassignedByFileAndName, `${fId}\u0000${eName}`, row);
    }
  }

  for (const plan of plans) {
    const workDate = String(plan.entry.work_date ?? "").trim();
    const siteName = String(plan.entry.site_name ?? "").trim();
    const identity: LegacyIdentity = {
      id: plan.identityId,
      origin: "auto",
      name: plan.name,
      initialCode: plan.code,
      currentCode: plan.code,
      ...(workDate ? { workDate } : {}),
      ...(siteName ? { siteName } : {}),
      entryIds: [plan.entryId],
      approvalIds: plan.directApprovals.map((row) => String(row.id)),
      calculationIds: plan.directCalculations.map((row) => String(row.id)),
      allowanceReviewIds: plan.directReviews.map((row) => String(row.id)),
      originalApprovalSnapshots: [],
      logicalKeyChanges: []
    };

    if (plan.migratedLogicalKey) {
      plan.entry.logical_key = plan.migratedLogicalKey;
      identity.logicalKeyChanges.push({
        entryId: plan.entryId,
        previousKey: plan.previousLogicalKey,
        migratedKey: plan.migratedLogicalKey
      });
    }
    plan.entry.employee_code = plan.code;

    for (const approval of plan.directApprovals) {
      const approvalId = String(approval.id);
      const originalJson = String(approval.snapshot_json);
      identity.originalApprovalSnapshots.push({ id: approvalId, snapshotJson: originalJson });
      const parsedObj = plan.parsedApprovalSnapshots.get(approvalId)!;
      if ("entry" in parsedObj && parsedObj.entry && typeof parsedObj.entry === "object") {
        (parsedObj.entry as Row).employeeCode = plan.code;
        approval.snapshot_json = JSON.stringify(parsedObj);
      }
      approval.employee_code = plan.code;
    }

    for (const calc of plan.directCalculations) {
      calc.employee_code = plan.code;
    }
    for (const review of plan.directReviews) {
      review.employee_code = plan.code;
    }

    registry.identities.push(identity);
    const fileId = String(plan.entry.performance_file_id ?? "");
    if (fileId && targetEntryById.has(plan.entryId)) {
      const group = plansByFileId.get(fileId);
      if (group) group.push(plan);
      else plansByFileId.set(fileId, [plan]);
    }
  }

  for (const file of files) {
    const filePlans = plansByFileId.get(String(file.id));
    if (!filePlans || filePlans.length === 0) continue;
    let preview: unknown;
    try {
      preview = JSON.parse(String(file.preview_json ?? "[]"));
    } catch {
      continue;
    }
    if (!Array.isArray(preview)) continue;

    let changed = false;
    const claimedIndices = new Set<number>();
    for (const plan of filePlans) {
      const entryDate = String(plan.entry.work_date ?? "").trim();
      const entrySite = String(plan.entry.site_name ?? "").trim();
      const matchingPreviewIndices: number[] = [];

      preview.forEach((rawRow, idx) => {
        if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) return;
        const row = rawRow as Row;
        if (pickPreviewText(row, PREVIEW_NAME_KEYS) !== plan.name) return;
        const rowDate = pickPreviewText(row, PREVIEW_DATE_KEYS);
        if (rowDate && entryDate && rowDate !== entryDate) return;
        const rowSite = pickPreviewText(row, PREVIEW_SITE_KEYS);
        if (rowSite && entrySite && rowSite !== entrySite) return;
        const hasAnyCodeKey = PREVIEW_CODE_KEYS.some((key) => key in row);
        const existingCode = pickPreviewText(row, PREVIEW_CODE_KEYS);
        if (!hasAnyCodeKey || existingCode) return;
        matchingPreviewIndices.push(idx);
      });

      if (matchingPreviewIndices.length !== 1) continue;
      const targetIdx = matchingPreviewIndices[0]!;
      if (claimedIndices.has(targetIdx)) continue;

      const targetRow = preview[targetIdx] as Row;
      const rowDate = pickPreviewText(targetRow, PREVIEW_DATE_KEYS);
      const rowSite = pickPreviewText(targetRow, PREVIEW_SITE_KEYS);
      const siblingEntries = (allUnassignedByFileAndName.get(`${String(file.id)}\u0000${plan.name}`) ?? []).filter(
        (candidate) => {
          if (rowDate && String(candidate.work_date ?? "").trim() !== rowDate) return false;
          if (rowSite && String(candidate.site_name ?? "").trim() !== rowSite) return false;
          return true;
        }
      );
      if (siblingEntries.length !== 1) continue;

      claimedIndices.add(targetIdx);
      for (const key of PREVIEW_CODE_KEYS) {
        if (key in targetRow && !String(targetRow[key] ?? "").trim()) {
          targetRow[key] = plan.code;
          changed = true;
        }
      }
    }
    if (changed) {
      file.preview_json = JSON.stringify(preview);
    }
  }

  validateLegacyIdentityBindings(parseLegacyIdentityRegistry(registry), tables);
  tables.app_setting_entries = tables.app_setting_entries ?? [];
  const existingSettingRow = tables.app_setting_entries.find(
    (row) => row.setting_key === LEGACY_IDENTITY_SETTING_KEY
  );
  if (existingSettingRow) {
    existingSettingRow.value = JSON.stringify(registry);
    existingSettingRow.updated_at = registry.createdAt;
  } else {
    tables.app_setting_entries.push({
      setting_key: LEGACY_IDENTITY_SETTING_KEY,
      value: JSON.stringify(registry),
      updated_at: registry.createdAt
    });
  }
  return {
    snapshot,
    registry,
    assignedCount: plans.length,
    pendingCount: countPendingLegacyIdentities(registry)
  };
}

/** Missing original workbooks must not make reviewed historical identities disappear. */
export function hasPreservedLegacyIdentityFile(fileId: string): boolean {
  const db = getSqliteDatabase();
  if (!db) return false;
  const ids = new Set(registryFromDatabase(db)?.identities.flatMap(identity => identity.entryIds) ?? []);
  if (!ids.size) return false;
  return (db.prepare("SELECT id FROM performance_entries WHERE performance_file_id=?").all(fileId) as Row[]).some((row) =>
    ids.has(String(row.id))
  );
}

/** Only the caller's explicitly reviewed names are changed; no production database is opened. */
export function prepareLegacyIdentityBackup(input: {
  snapshot: { schemaVersion: number; createdAt: string; tables: LegacyIdentityTables };
  sourceSha256: string;
  names: string[];
  nowIso?: string;
}): { snapshot: typeof input.snapshot; registry: LegacyIdentityRegistry } {
  if (input.snapshot.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(input.sourceSha256)) throw Error("원본 V1 백업과 정확한 원본 해시를 지정해 주세요.");
  const names = input.names.map(name => name.trim());
  if (!names.length || names.some(name => !name) || new Set(names).size !== names.length) throw Error("검토한 인물 이름을 중복 없이 지정해 주세요.");
  const snapshot = structuredClone(input.snapshot), tables = snapshot.tables;
  if (tables.app_setting_entries.some(row => row.setting_key === LEGACY_IDENTITY_SETTING_KEY)) throw Error("이미 신원 연결을 준비한 백업입니다. 원본 백업을 사용해 주세요.");
  const registry: LegacyIdentityRegistry = { version: 1, sourceSha256: input.sourceSha256, createdAt: input.nowIso ?? new Date().toISOString(), identities: [] };
  for (const name of names) {
    const entries = tables.performance_entries.filter(row => row.employee_name === name && !String(row.employee_code ?? "").trim());
    if (!entries.length) throw Error(`${name}: 사번이 비어 있는 검토 대상 실적이 없습니다.`);
    const employees = tables.employees.filter(row => String(row.name).trim() === name && String(row.employee_code ?? "").trim());
    if (employees.length > 1) throw Error(`${name}: 동명이인이 있어 자동으로 사번을 연결할 수 없습니다.`);
    const employee = employees[0];
    const code = employee ? String(employee.employee_code) : `LEGACY-UNKNOWN-${digest(input.sourceSha256 + ":" + name).slice(0, 12).toUpperCase()}`;
    if (!employee && (tables.employees.some(row => row.employee_code === code) || tables.performance_entries.some(row => row.employee_code === code))) throw Error("미확인 번호가 기존 자료와 겹칩니다.");
    const identity: LegacyIdentity = {
      id: digest(input.sourceSha256 + ":identity:" + name).slice(0, 24), name, initialCode: code, currentCode: code,
      ...(employee ? { matchedEmployeeId: String(employee.id) } : {}),
      entryIds: entries.map(row => String(row.id)), approvalIds: [], calculationIds: [], allowanceReviewIds: [],
      originalApprovalSnapshots: [], logicalKeyChanges: []
    };
    const entryIds = new Set(identity.entryIds);
    const approvals = tables.performance_approvals.filter(row => entryIds.has(String(row.entry_id)));
    if (approvals.some(row => row.employee_name !== name || String(row.employee_code ?? "").trim())) throw Error(`${name}: 직접 연결된 승인 기록의 신원이 달라 검토가 필요합니다.`);
    for (const entry of entries) {
      const oldKey = String(entry.logical_key);
      const otherPersonSharesKey = tables.performance_entries.some(row => row.logical_key === oldKey && row.employee_name !== name) || tables.performance_approvals.some(row => row.logical_key === oldKey && row.employee_name !== name);
      if (otherPersonSharesKey) {
        // A workbook slot is not a person's identity. Keep different people in separate groups.
        if (approvals.some(row => row.entry_id === entry.id)) throw Error(`${name}: 승인된 실적의 식별값 충돌은 별도 검토가 필요합니다.`);
        entry.logical_key = `legacy-person:${identity.id}:${digest(oldKey).slice(0, 24)}`;
        identity.logicalKeyChanges.push({ entryId: String(entry.id), previousKey: oldKey, migratedKey: String(entry.logical_key) });
      }
      entry.employee_code = code;
    }
    const approvalIds = new Set(approvals.map(row => String(row.id)));
    for (const approval of approvals) {
      identity.originalApprovalSnapshots.push({ id: String(approval.id), snapshotJson: String(approval.snapshot_json) });
      const snapshot = JSON.parse(String(approval.snapshot_json));
      if (snapshot.entry?.employeeName !== name || snapshot.entry?.id !== approval.entry_id || String(snapshot.entry?.employeeCode ?? "").trim()) throw Error(`${name}: 승인 당시 인력 정보가 일치하지 않습니다.`);
      snapshot.entry.employeeCode = code;
      approval.employee_code = code;
      approval.snapshot_json = JSON.stringify(snapshot);
    }
    identity.approvalIds = [...approvalIds];
    const calculations = tables.allowance_calculations.filter(row => entryIds.has(String(row.performance_entry_id)) || approvalIds.has(String(row.performance_approval_id)));
    for (const calculation of calculations) {
      if (calculation.employee_name !== name || String(calculation.employee_code ?? "").trim()) throw Error(`${name}: 연결된 계산 기록의 신원이 일치하지 않습니다.`);
      // Calculation snapshots, amounts, rate versions and signatures are immutable.
      calculation.employee_code = code;
    }
    identity.calculationIds = calculations.map(row => String(row.id));
    const calculationIds = new Set(identity.calculationIds);
    const reviews = tables.allowance_approvals.filter(row => calculationIds.has(String(row.calculation_id)));
    for (const review of reviews) {
      if (review.employee_name !== name || String(review.employee_code ?? "").trim()) throw Error(`${name}: 수당 검토 기록의 신원이 일치하지 않습니다.`);
      review.employee_code = code;
    }
    identity.allowanceReviewIds = reviews.map(row => String(row.id));
    for (const file of tables.performance_files.filter(row => entries.some(entry => entry.performance_file_id === row.id))) {
      const preview = JSON.parse(String(file.preview_json ?? "[]"));
      let changed = false;
      if (Array.isArray(preview)) for (const row of preview) {
        if (String(row["직원명"] ?? row.employee_name ?? row.employeeName ?? "").trim() !== name) continue;
        for (const key of ["사번", "사원번호", "employee_code", "employeeCode"]) if (key in row && !String(row[key] ?? "").trim()) { row[key] = code; changed = true; }
      }
      if (changed) file.preview_json = JSON.stringify(preview);
    }
    registry.identities.push(identity);
  }
  validateLegacyIdentityBindings(parseLegacyIdentityRegistry(registry), tables);
  tables.app_setting_entries.push({ setting_key: LEGACY_IDENTITY_SETTING_KEY, value: JSON.stringify(registry), updated_at: registry.createdAt });
  return { snapshot, registry };
}

export function listLegacyIdentities(): LegacyIdentitySummary[] {
  const db = needDatabase();
  const identities = registryFromDatabase(db)?.identities ?? [];
  if (identities.length === 0) return [];
  const entryMetaById = new Map<string, { workDate: string; siteName: string }>();
  for (const row of db.prepare("SELECT id, work_date, site_name FROM performance_entries").all() as Row[]) {
    entryMetaById.set(String(row.id), {
      workDate: String(row.work_date ?? "").trim(),
      siteName: String(row.site_name ?? "").trim()
    });
  }
  return identities.map(identity => {
    const workDatesSet = new Set<string>();
    const siteNamesSet = new Set<string>();
    for (const entryId of identity.entryIds) {
      const meta = entryMetaById.get(entryId);
      if (!meta) continue;
      if (meta.workDate) workDatesSet.add(meta.workDate);
      if (meta.siteName) siteNamesSet.add(meta.siteName);
    }
    if (workDatesSet.size === 0 && identity.workDate) workDatesSet.add(identity.workDate);
    if (siteNamesSet.size === 0 && identity.siteName) siteNamesSet.add(identity.siteName);
    const workDates = [...workDatesSet].sort();
    const siteNames = [...siteNamesSet].sort();
    return {
      id: identity.id,
      ...(identity.origin ? { origin: identity.origin } : {}),
      name: identity.name,
      initialCode: identity.initialCode,
      employeeCode: identity.currentCode,
      entryCount: identity.entryIds.length,
      approvedCount: identity.approvalIds.length,
      canResolve: isLegacyUnknownCode(identity.initialCode) && !identity.resolution,
      ...(workDates.length > 0 ? { workDates } : {}),
      ...(siteNames.length > 0 ? { siteNames } : {}),
      resolution: identity.resolution
    };
  });
}

export function resolveLegacyIdentity(input: LegacyIdentityResolveInput, actor: AuthSession | null | undefined): LegacyIdentitySummary[] {
  if (!actor || actor.role !== "admin") throw Error("관리자만 과거 기록의 사번을 연결할 수 있습니다.");
  if (!input || input.confirmationText !== "연결" || typeof input.employeeCode !== "string" || typeof input.reason !== "string" || !input.reason.trim() || input.reason.trim().length > 500) throw Error("실제 사번과 연결 사유를 입력하고 ‘연결’을 확인해 주세요.");
  const db = needDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const registry = registryFromDatabase(db), identity = registry?.identities.find(row => row.id === input.identityId);
    if (!registry || !identity) throw Error("연결할 과거 인력 기록을 찾지 못했습니다.");
    if (!isLegacyUnknownCode(identity.initialCode) || identity.resolution) throw Error("이미 사번을 연결한 기록입니다. 사번 연결은 한 번만 가능합니다.");
    const code = input.employeeCode.trim();
    if (!code || isLegacyUnknownCode(code)) throw Error("미확인 번호 대신 등록된 실제 사번을 입력해 주세요.");
    const employee = db.prepare("SELECT id,name,employee_code,employment_type FROM employees WHERE employee_code=? AND deleted_at IS NULL").get(code);
    if (!employee || String(employee.name).trim() !== identity.name || String(employee.employment_type).includes("BP")) throw Error("같은 이름으로 등록된 실제 인력의 사번을 확인해 주세요. 인력 관리에서 먼저 등록할 수 있습니다.");
    validateLegacyIdentityBindings(registry, bindingTables(db));
    const mappings = [["performance_entries", identity.entryIds], ["performance_approvals", identity.approvalIds], ["allowance_calculations", identity.calculationIds], ["allowance_approvals", identity.allowanceReviewIds]] as const;
    for (const [table, ids] of mappings) for (const id of ids) {
      const result = db.prepare(`UPDATE ${table} SET employee_code=? WHERE id=? AND employee_code=? AND employee_name=?`).run(code, id, identity.currentCode, identity.name);
      if (Number(result.changes) !== 1) throw Error("연결 대상이 변경됐습니다. 화면을 새로 열어 확인해 주세요.");
    }
    for (const id of identity.approvalIds) {
      const row = db.prepare("SELECT snapshot_json FROM performance_approvals WHERE id=?").get(id)!;
      const snapshot = JSON.parse(String(row.snapshot_json));
      if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && snapshot.entry && typeof snapshot.entry === "object") {
        snapshot.entry.employeeCode = code;
        db.prepare("UPDATE performance_approvals SET snapshot_json=? WHERE id=?").run(JSON.stringify(snapshot), id);
      }
    }
    const entryIds = new Set(identity.entryIds);
    const fileIds = entryIds.size
      ? new Set(
          (db.prepare("SELECT id, performance_file_id FROM performance_entries").all() as Row[])
            .filter((row) => entryIds.has(String(row.id)))
            .map((row) => String(row.performance_file_id))
        )
      : new Set<string>();
    const files = fileIds.size
      ? (db.prepare("SELECT id, preview_json FROM performance_files").all() as Row[]).filter((row) =>
          fileIds.has(String(row.id))
        )
      : [];
    for (const file of files) {
      const preview = JSON.parse(String(file.preview_json)), previous = identity.currentCode;
      let changed = false;
      if (Array.isArray(preview)) for (const row of preview) {
        if (String(row["직원명"] ?? row.직원명 ?? row["성명"] ?? row["이름"] ?? row.employee_name ?? row.employeeName ?? "").trim() !== identity.name) continue;
        for (const key of ["사번", "사원번호", "employee_code", "employeeCode"]) if (row[key] === previous) { row[key] = code; changed = true; }
      }
      if (changed) db.prepare("UPDATE performance_files SET preview_json=? WHERE id=?").run(JSON.stringify(preview), String(file.id));
    }
    identity.currentCode = code;
    identity.resolution = { employeeId: String(employee.id), employeeCode: code, resolvedAt: new Date().toISOString(), actorUserId: actor.userId, actorName: actor.displayName, reason: input.reason.trim() };
    validateLegacyIdentityBindings(registry, bindingTables(db));
    db.prepare("UPDATE app_setting_entries SET value=?,updated_at=? WHERE setting_key=?").run(JSON.stringify(registry), identity.resolution.resolvedAt, LEGACY_IDENTITY_SETTING_KEY);
    db.exec("COMMIT");
    return listLegacyIdentities();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
