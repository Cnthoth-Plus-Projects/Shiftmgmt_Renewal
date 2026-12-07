/** Identity-only exceptions for an explicitly reviewed, one-time legacy migration. */
export const LEGACY_IDENTITY_SETTING_KEY = "legacy_identity_mappings_json";
export const isLegacyUnknownCode = (value: string | null | undefined): boolean =>
  String(value ?? "").trim().startsWith("LEGACY-UNKNOWN-");

export type LegacyIdentityOrigin = "manual" | "auto";

export interface LegacyIdentityResolution {
  employeeId: string;
  employeeCode: string;
  resolvedAt: string;
  actorUserId: string;
  actorName: string;
  reason: string;
}

export interface LegacyIdentity {
  id: string;
  origin?: LegacyIdentityOrigin;
  name: string;
  initialCode: string;
  currentCode: string;
  matchedEmployeeId?: string;
  workDate?: string;
  siteName?: string;
  entryIds: string[];
  approvalIds: string[];
  calculationIds: string[];
  allowanceReviewIds: string[];
  originalApprovalSnapshots: Array<{ id: string; snapshotJson: string }>;
  logicalKeyChanges: Array<{ entryId: string; previousKey: string; migratedKey: string }>;
  resolution?: LegacyIdentityResolution;
}

export interface LegacyIdentityRegistry {
  version: 1;
  sourceSha256: string;
  createdAt: string;
  identities: LegacyIdentity[];
}

export interface LegacyIdentitySummary {
  id: string;
  origin?: LegacyIdentityOrigin;
  name: string;
  initialCode: string;
  employeeCode: string;
  entryCount: number;
  approvedCount: number;
  canResolve: boolean;
  workDates?: string[];
  siteNames?: string[];
  resolution?: LegacyIdentityResolution;
}

export const countPendingLegacyIdentities = (
  registry: LegacyIdentityRegistry | null | undefined
): number =>
  registry?.identities.reduce(
    (count, identity) => count + (isLegacyUnknownCode(identity.currentCode) ? identity.entryIds.length : 0),
    0
  ) ?? 0;

export interface LegacyEmployeeNumberFile {
  fileName: string;
  rows: Array<{
    employeeName: string;
    employeeCode: string;
    worksheet: string;
    rowNumber: number;
    siteName?: string;
  }>;
}

export interface LegacyIdentityResolveInput {
  identityId: string;
  employeeCode: string;
  reason: string;
  confirmationText: string;
}

type Row = Record<string, unknown>;
export type LegacyIdentityTables = Record<string, Row[]>;
const fail = (): never => { throw new Error("과거 인력의 사번 연결 기록이 올바르지 않습니다. 원본 백업과 연결 내역을 확인해 주세요."); };
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : fail();
const text = (value: unknown): string => typeof value === "string" && value.trim() && value.length <= 1000 ? value : fail();
const date = (value: unknown): string => { const result = text(value); return Number.isFinite(Date.parse(result)) ? result : fail(); };
const ids = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length > 100000) return fail();
  const result = value.map(text);
  return new Set(result).size === result.length ? result : fail();
};

const optionalText = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  return typeof value === "string" && value.length <= 1000 ? value : fail();
};

export function parseLegacyIdentityRegistry(value: unknown): LegacyIdentityRegistry {
  const root = object(value);
  if (root.version !== 1 || typeof root.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(root.sourceSha256) || !Array.isArray(root.identities) || root.identities.length > 100000) return fail();
  const identities = root.identities.map(raw => {
    const row = object(raw);
    const origin = row.origin;
    if (origin !== undefined && origin !== "manual" && origin !== "auto") return fail();
    const identity: LegacyIdentity = {
      id: text(row.id),
      ...(origin !== undefined ? { origin } : {}),
      name: text(row.name), initialCode: text(row.initialCode), currentCode: text(row.currentCode),
      entryIds: ids(row.entryIds), approvalIds: ids(row.approvalIds), calculationIds: ids(row.calculationIds), allowanceReviewIds: ids(row.allowanceReviewIds),
      originalApprovalSnapshots: [], logicalKeyChanges: []
    };
    const workDate = optionalText(row.workDate);
    if (workDate !== undefined) identity.workDate = workDate;
    const siteName = optionalText(row.siteName);
    if (siteName !== undefined) identity.siteName = siteName;
    if (row.matchedEmployeeId !== undefined) identity.matchedEmployeeId = text(row.matchedEmployeeId);
    if ((origin ?? "manual") === "auto") {
      if (identity.matchedEmployeeId !== undefined || identity.entryIds.length !== 1) return fail();
    }
    if (!Array.isArray(row.originalApprovalSnapshots) || !Array.isArray(row.logicalKeyChanges)) return fail();
    const entryIdSet = new Set(identity.entryIds);
    const approvalIdSet = new Set(identity.approvalIds);
    identity.originalApprovalSnapshots = row.originalApprovalSnapshots.map(rawSnapshot => {
      const snapshot = object(rawSnapshot);
      if (typeof snapshot.snapshotJson !== "string") return fail();
      const parsed = object(JSON.parse(snapshot.snapshotJson));
      if ("entry" in parsed && parsed.entry !== undefined) {
        const entry = object(parsed.entry);
        if (entry.employeeName !== identity.name || String(entry.employeeCode ?? "").trim()) return fail();
      }
      return { id: text(snapshot.id), snapshotJson: snapshot.snapshotJson };
    });
    if (identity.originalApprovalSnapshots.length !== identity.approvalIds.length || new Set(identity.originalApprovalSnapshots.map(s => s.id)).size !== identity.approvalIds.length || identity.originalApprovalSnapshots.some(s => !approvalIdSet.has(s.id))) return fail();
    identity.logicalKeyChanges = row.logicalKeyChanges.map(rawChange => {
      const change = object(rawChange), entryId = text(change.entryId);
      if (!entryIdSet.has(entryId)) return fail();
      return { entryId, previousKey: text(change.previousKey), migratedKey: text(change.migratedKey) };
    });
    if (row.resolution !== undefined) {
      const r = object(row.resolution);
      identity.resolution = { employeeId: text(r.employeeId), employeeCode: text(r.employeeCode), resolvedAt: date(r.resolvedAt), actorUserId: text(r.actorUserId), actorName: text(r.actorName), reason: text(r.reason) };
      if (!isLegacyUnknownCode(identity.initialCode) || isLegacyUnknownCode(identity.currentCode) || identity.resolution.employeeCode !== identity.currentCode) return fail();
    } else if (identity.currentCode !== identity.initialCode) return fail();
    if (!isLegacyUnknownCode(identity.initialCode) && !identity.matchedEmployeeId) return fail();
    return identity;
  });
  for (const values of [identities.map(i => i.id), identities.map(i => i.initialCode)]) {
    if (new Set(values).size !== values.length) return fail();
  }
  const manualNames = identities.filter(i => (i.origin ?? "manual") === "manual").map(i => i.name);
  if (new Set(manualNames).size !== manualNames.length) return fail();
  for (const field of ["entryIds", "approvalIds", "calculationIds", "allowanceReviewIds"] as const) {
    let total = 0;
    const seen = new Set<string>();
    for (const identity of identities) {
      for (const value of identity[field]) {
        total++;
        seen.add(value);
      }
    }
    if (seen.size !== total) return fail();
  }
  return { version: 1, sourceSha256: root.sourceSha256, createdAt: date(root.createdAt), identities };
}

/** Validate the registry against the actual producer/reader rows, not just its shape. */
export function validateLegacyIdentityBindings(registry: LegacyIdentityRegistry | undefined, tables: LegacyIdentityTables): void {
  const mappings = [["performance_entries", "entryIds"], ["performance_approvals", "approvalIds"], ["allowance_calculations", "calculationIds"], ["allowance_approvals", "allowanceReviewIds"]] as const;
  const tableIndexes = Object.fromEntries(
    mappings.map(([table]) => [table, new Map((tables[table] ?? []).map(row => [String(row.id), row]))])
  ) as Record<(typeof mappings)[number][0], Map<string, Row>>;
  const employeeIndex = new Map((tables.employees ?? []).map(row => [String(row.id), row]));
  const hiddenRows = tables.hidden_approved_performance_rows ?? [];
  const hiddenByEntryId = new Map<string, Row[]>();
  for (const hidden of hiddenRows) {
    const entryId = String(hidden.entry_id ?? "");
    if (!entryId) continue;
    const group = hiddenByEntryId.get(entryId);
    if (group) group.push(hidden);
    else hiddenByEntryId.set(entryId, [hidden]);
  }

  const pendingOwners = {
    performance_entries: new Map<string, string>(),
    performance_approvals: new Map<string, string>(),
    allowance_calculations: new Map<string, string>(),
    allowance_approvals: new Map<string, string>()
  };

  for (const identity of registry?.identities ?? []) {
    const unresolved = isLegacyUnknownCode(identity.currentCode);
    const entryIdSet = new Set(identity.entryIds);
    const approvalIdSet = new Set(identity.approvalIds);
    for (const [table, field] of mappings) {
      const indexed = tableIndexes[table];
      for (const id of identity[field]) {
        const row = indexed.get(id);
        if (!row || row.employee_code !== identity.currentCode || row.employee_name !== identity.name) return fail();
        if (unresolved) pendingOwners[table].set(id, identity.id);
      }
    }
    for (const snapshot of identity.originalApprovalSnapshots) {
      const row = tableIndexes.performance_approvals.get(snapshot.id);
      if (!row) return fail();
      const current = object(JSON.parse(String(row.snapshot_json))), original = object(JSON.parse(snapshot.snapshotJson));
      if ("entry" in original && original.entry !== undefined) {
        const entry = object(current.entry), oldEntry = object(original.entry);
        if (entry.employeeCode !== identity.currentCode || entry.employeeName !== identity.name || entry.id !== oldEntry.id || !entryIdSet.has(String(row.entry_id))) return fail();
        entry.employeeCode = oldEntry.employeeCode;
        if (JSON.stringify(current) !== JSON.stringify(original)) return fail();
      } else {
        if (!entryIdSet.has(String(row.entry_id)) || JSON.stringify(current) !== JSON.stringify(original)) return fail();
      }
    }
    for (const change of identity.logicalKeyChanges) {
      if (tableIndexes.performance_entries.get(change.entryId)?.logical_key !== change.migratedKey) return fail();
    }
    for (const entryId of identity.entryIds) {
      const entryRow = tableIndexes.performance_entries.get(entryId);
      const entryHiddenRows = hiddenByEntryId.get(entryId);
      if (!entryHiddenRows) continue;
      for (const hidden of entryHiddenRows) {
        const approvalId = String(hidden.approval_id ?? "");
        if (!approvalIdSet.has(approvalId) && !unresolved) continue;
        if (
          !approvalIdSet.has(approvalId) ||
          String(tableIndexes.performance_approvals.get(approvalId)?.entry_id ?? "") !== entryId ||
          String(hidden.logical_key ?? "") !== String(entryRow?.logical_key ?? "")
        ) return fail();
      }
    }
    const employeeId = identity.resolution?.employeeId ?? identity.matchedEmployeeId;
    // A later legitimate name correction must not invalidate an already audited link.
    if (employeeId) {
      const employeeRow = employeeIndex.get(employeeId);
      if (!employeeRow || employeeRow.employee_code !== identity.currentCode) return fail();
    }
  }

  // An unresolved number has to be tracked even when a backup omits the entire registry.
  for (const [table] of mappings) {
    for (const [id, row] of tableIndexes[table]) {
      if (isLegacyUnknownCode(String(row.employee_code ?? "")) && !pendingOwners[table].has(id)) return fail();
    }
  }
  for (const [id, row] of tableIndexes.performance_approvals) {
    if (pendingOwners.performance_approvals.get(id) !== pendingOwners.performance_entries.get(String(row.entry_id))) {
      return fail();
    }
  }
  for (const [id, row] of tableIndexes.allowance_calculations) {
    const approvalId = String(row.performance_approval_id ?? "");
    const entryId = String(row.performance_entry_id ?? "");
    const owner = pendingOwners.performance_approvals.get(approvalId);
    if (
      pendingOwners.allowance_calculations.get(id) !== owner ||
      (entryId && pendingOwners.performance_entries.get(entryId) !== owner) ||
      (owner && entryId && String(tableIndexes.performance_approvals.get(approvalId)?.entry_id) !== entryId)
    ) return fail();
  }
  for (const [id, row] of tableIndexes.allowance_approvals) {
    if (pendingOwners.allowance_approvals.get(id) !== pendingOwners.allowance_calculations.get(String(row.calculation_id))) {
      return fail();
    }
  }
}
