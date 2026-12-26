import type { DatabaseSync } from "node:sqlite";
import { assignmentEmploymentBounds } from "../../shared/domain/employee-employment";
import { getShiftPatternEffectiveFrom, resolveShiftPatternForDate } from "../../shared/domain/shift-pattern-version";
import { normalizeTeamLabel } from "../../shared/domain/team-label";
import { employmentHistoryColumns, historyEmploymentSql } from "./employee-employment-service";

// Both aliases and the day expression are fixed SQL from the caller. User dates are bound.
export const assignmentOnSql = (alias: string, day: string) => `(
  (${alias}.status = 'active' OR ${alias}.end_date IS NOT NULL)
  AND ${alias}.start_date <= ${day} AND (${alias}.end_date IS NULL OR ${alias}.end_date > ${day})
  AND NOT EXISTS (SELECT 1 FROM employees retired WHERE retired.id = ${alias}.employee_id
    AND retired.status = 'retired' AND retired.retire_date <= ${day})
  AND ${historyEmploymentSql(alias, day)}
)`;

export function nextAssignmentOrder(db: DatabaseSync, siteId: string, team: string | undefined, day: string) {
  if (!team) return 0;
  const row = db.prepare(`
    SELECT COALESCE(MAX(a.sort_order), -1) + 1 AS next_order
    FROM employee_site_assignments a
    WHERE a.site_id = :site AND a.shift_group = :team AND ${assignmentOnSql("a", ":day")}
  `).get({site: siteId, team, day}) as { next_order: number };
  return Math.max(0, Number(row.next_order));
}

type CapacityVersion = { status: "active"; effectiveFrom?: string; patternStartDate?: string; limit: number | null };
type Occupant = {
  employee_id: string; name: string; employee_code: string; shift_group: string;
  start_date: string; end_date: string | null; retirement_date: string | null;
  employment_managed: number; employment_period_start: string | null; employment_period_cancelled: number;
};
type Window = { startDate: string; endDate?: string };
type Candidate = Window & { siteId: string; shiftGroup?: string; employeeId: string };

export function ensureTeamCapacity(db: DatabaseSync, candidate: Candidate, previous?: Window) {
  const { siteId, employeeId, startDate, endDate } = candidate;
  const team = normalizeTeamLabel(candidate.shiftGroup);
  if (!team || (endDate && endDate <= startDate)) return;
  // Keep versions with no limit: they supersede any earlier limit on their effective date.
  const versions = db.prepare(`
    SELECT p.status, p.effective_from AS effectiveFrom, p.pattern_start_date AS patternStartDate,
           c.max_headcount AS "limit"
    FROM shift_patterns p LEFT JOIN shift_pattern_team_capacities c
      ON c.pattern_id = p.id AND c.team_label = ?
    WHERE p.site_id = ? AND p.status = 'active' ORDER BY p.name
  `).all(team, siteId) as CapacityVersion[];
  if (!versions.some(v => v.limit && v.limit > 0)) return;

  const rows = db.prepare(`
    SELECT a.employee_id, employees.name, employees.employee_code, a.shift_group, a.start_date, a.end_date,
           ${employmentHistoryColumns("a")}
    FROM employee_site_assignments a JOIN employees ON employees.id = a.employee_id
    WHERE a.site_id = :site AND a.employee_id <> :employee
      AND (a.status = 'active' OR a.end_date IS NOT NULL)
      AND (a.end_date IS NULL OR a.end_date > :start) AND (:end IS NULL OR a.start_date < :end)
  `).all({ site: siteId, employee: employeeId, start: startDate, end: endDate ?? null }) as Occupant[];

  // Between two boundaries neither headcount nor the configured limit can change.
  // Use reference counts so overlapping legacy rows for a single person consume just one place.
  const changes = new Map<string, { row: Occupant; delta: number }[]>();
  function boundary(day: string) {
    if (!changes.has(day)) changes.set(day, []);
    return changes.get(day)!;
  }
  const inRange = (day: string) => startDate <= day && (!endDate || day < endDate);
  boundary(startDate);
  if (previous?.endDate && inRange(previous.endDate)) boundary(previous.endDate);
  for (const version of versions) {
    const day = getShiftPatternEffectiveFrom(version);
    if (day && inRange(day)) boundary(day);
  }
  for (const row of rows) {
    if (normalizeTeamLabel(row.shift_group) !== team) continue;
    const bounds = assignmentEmploymentBounds({
      startDate: row.start_date, endDate: row.end_date ?? undefined, retirementDate: row.retirement_date ?? undefined,
      employmentPeriodStart: row.employment_managed ? row.employment_period_start ?? undefined : undefined,
      employmentPeriodCancelled: Boolean(row.employment_managed && (row.employment_period_cancelled || !row.employment_period_start))
    });
    const first = bounds.startDate < startDate ? startDate : bounds.startDate;
    if (bounds.excluded || !inRange(first) || (bounds.endDate && bounds.endDate <= first)) continue;
    boundary(first).push({row, delta: 1});
    if (bounds.endDate && inRange(bounds.endDate)) boundary(bounds.endDate).push({row, delta: -1});
  }

  const members = new Map<string, { count: number; label: string }>();
  for (const day of [...changes.keys()].sort()) {
    for (const {row, delta} of changes.get(day)!) {
      const count = (members.get(row.employee_id)?.count ?? 0) + delta;
      if (!count) members.delete(row.employee_id);
      else members.set(row.employee_id, {count, label: `${row.name} (${row.employee_code})`});
    }
    // A correction that only removes days must remain possible even for overfull imported history.
    if (previous && previous.startDate <= day && (!previous.endDate || day < previous.endDate)) continue;
    const limit = resolveShiftPatternForDate(versions, day)?.limit;
    if (!limit || limit < 1 || members.size < limit) continue;
    const names = [...members.values()].slice(0, 3).map(m => m.label).join(", ");
    const others = members.size > 3 ? ` 외 ${members.size - 3}명` : "";
    throw new Error(`${team} 정원(${limit}명)을 초과할 수 없습니다. ${day}에 ${names}${others}이 이미 배정되어 있습니다. 배정 기간이나 조를 변경하세요.`);
  }
}
