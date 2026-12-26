import { calculateDurationMinutes, calculateAutomaticBreakMinutes, parseTimeToMinutes } from "../../shared/domain/calculation";
import type { EmployeeRecord, MonthlyScheduleRecord } from "../../shared/domain/model";
import type { DistributionRow, DistributionShift, ReturnedRoster } from "../../shared/domain/performance-distribution";
import type { PerformanceEntryRecord } from "../../shared/domain/performance-file";
import { numberedVacancyMarker } from "../../shared/domain/noc-roster";
import type { SchedulePlanTemplateVariant } from "../../shared/domain/schedule-plan";
import { distributionSlots } from "./schedule-plan-preview-service";

const key = (text: string) => text.trim().replace(/[\s_]+/g, "").toLowerCase();
const vacant = (value: string) => !value || value === "-";
const virtual = (value: string) => key(value) === "홍길동";
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function shift(name: string, start?: string, end?: string, rest?: number): DistributionShift {
  if (!start || !end || !clock.test(start) || !clock.test(end) || start === end) return { name, minutes: null };
  const range = { startTime: start, endTime: end };
  const minutes = calculateDurationMinutes({ ...range, breakMinutes: rest ?? calculateAutomaticBreakMinutes(range) });
  return { name, start, end, minutes: minutes > 0 ? minutes : null };
}

const fromEntry = (entry: PerformanceEntryRecord) =>
  shift(entry.employeeName, entry.startTime, entry.endTime, entry.breakMinutes);

function compare(row: Omit<DistributionRow, "change">, explicitCancellation = false): DistributionRow {
  const { plan, actual } = row;
  const change = !actual ? (explicitCancellation ? "cancelled" : "missing")
    : !plan ? "added" : key(plan.name) !== key(actual.name) ? "replacement"
    : plan.start !== actual.start || plan.end !== actual.end || plan.minutes !== actual.minutes ? "time" : "same";
  if (actual?.minutes === null || plan?.minutes === null) {
    row.issue ??= "근무 시간을 확정할 수 없습니다. 근무표의 시작·종료 시각과 휴게시간을 확인하세요.";
  }
  return { ...row, change };
}

// Compare occupied intervals, not daily counts. Adjacent shifts are allowed, including after midnight.
function markDuplicates(rows: DistributionRow[]) {
  const intervals = new Map<string, { start: number; end: number; row: DistributionRow }[]>();
  for (const row of rows) {
    const person = row.actual;
    if (!person?.start || !person.end) continue;
    const start = Date.parse(row.date + "T00:00:00Z") / 60000 + parseTimeToMinutes(person.start);
    if (!Number.isFinite(start)) continue;
    const end = start + (parseTimeToMinutes(person.end) - parseTimeToMinutes(person.start) + 1440) % 1440;
    const name = key(person.name);
    const work = intervals.get(name) ?? [];
    work.push({ start, end, row });
    intervals.set(name, work);
  }
  for (const work of intervals.values()) {
    work.sort((a, b) => a.start - b.start);
    let previous = work[0];
    for (const current of work.slice(1)) {
      if (current.start < previous.end) current.row.duplicate = previous.row.duplicate = true;
      if (current.end > previous.end) previous = current;
    }
  }
}

function compareOvertime(schedule: MonthlyScheduleRecord, entries: PerformanceEntryRecord[], names: Map<string, string>) {
  const extra = schedule.simulation?.extras ?? [];
  const actual = entries.filter(entry => entry.section === "overtime");
  const unused = new Set(actual);
  // Reserve exact matches first, so changing the order of the Excel rows is harmless.
  const pairs = extra.map(plan => {
    const matches = (entry: PerformanceEntryRecord) => entry.workDate === plan.date && entry.employeeCode === plan.worker;
    const exact = actual.find(entry => unused.has(entry) && matches(entry) && entry.startTime === plan.start && entry.endTime === plan.end);
    if (exact) unused.delete(exact);
    return { plan, matches, exact };
  });
  const result = pairs.map(({ plan, matches, exact }) => {
    const entry = exact ?? [...unused].find(matches) ?? [...unused].find(item =>
      item.workDate === plan.date && item.startTime === plan.start && item.endTime === plan.end);
    if (entry) unused.delete(entry);
    return compare({
      date: plan.date, duty: "OT", source: entry ? "연장 " + entry.sourceRowNumber + "행" : "연장근무표",
      plan: shift(names.get(plan.worker) ?? plan.worker, plan.start, plan.end),
      actual: entry && fromEntry(entry), entryId: entry?.id
    });
  });
  for (const entry of unused) {
    result.push(compare({ date: entry.workDate, duty: "OT", source: "연장 " + entry.sourceRowNumber + "행",
      actual: fromEntry(entry), entryId: entry.id }));
  }
  return result;
}

export function compareDistributionRows(
  schedule: MonthlyScheduleRecord, roster: ReturnedRoster, entries: PerformanceEntryRecord[],
  employees: Map<string, EmployeeRecord>, variant: SchedulePlanTemplateVariant | undefined
) {
  const numbered = numberedVacancyMarker(schedule.siteName, variant);
  const cancelled = (value: string) => key(value) === "none" || numbered(value) || value === "휴무";
  const real = (value: string) => !vacant(value) && !cancelled(value) && !virtual(value);
  const slots = distributionSlots(schedule, employees);
  const names = new Map(schedule.items.map(item => [item.employeeCode ?? "", item.employeeName ?? ""]));
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(key(name), (counts.get(key(name)) ?? 0) + 1);
  const cells = new Map(roster.cells.map(cell => [cell.day + ":" + cell.column, cell]));
  const substitutions = new Set(roster.substitutes);
  const byEntry = new Map(entries.map(entry => [entry.id, entry]));
  const fileId = entries[0]?.performanceFileId;
  const rows: DistributionRow[] = [];
  const month = schedule.scheduleMonth;
  const days = new Date(Number(month.slice(0, 4)), Number(month.slice(-2)), 0).getDate();
  const offsets = new Map<string, number>();
  const columns = roster.columns.map((column, index) => {
    const position = offsets.get(column.duty) ?? 0;
    offsets.set(column.duty, position + 1);
    return { ...column, position, index };
  });

  for (let day = 0; day < days; day++) {
    const date = month + "-" + String(day + 1).padStart(2, "0");
    const header = roster.dates[day];
    const row = header?.address.match(/\d+$/)?.[0];
    const wrongDate = header?.date !== date;
    const before = rows.length;
    for (const { regular, changed, duty, position, index } of columns) {
      const list = slots.get(date + "::" + duty) ?? [];
      const slot = list[position];
      const item = slot?.item;
      const cell = cells.get(day + ":" + index);
      const original = cell?.regular ?? "";
      const change = cell?.changed ?? "";
      if (!slot && !real(original) && !real(change) && !virtual(original)) continue;
      const plannedCover = item && schedule.simulation?.covers.find(c => c.date === date && c.original === item.employeeCode);
      const plannedName = plannedCover ? names.get(plannedCover.worker) : slot?.employeeName;
      const plan = plannedName && item ? shift(plannedName, item.startTime, item.endTime, item.breakMinutes) : undefined;
      const matching = [...substitutions].filter(sub => sub.date === date && (
        (real(sub.original) && key(sub.original) === key(slot?.employeeName ?? original)) ||
        ((virtual(sub.original) && virtual(original) || vacant(sub.original) && vacant(original))
          && real(change) && key(sub.worker) === key(change))
      ));
      const replacement = matching[0];
      if (replacement) substitutions.delete(replacement);
      const holidayEntry = byEntry.get(fileId + ":holiday:" + row + ":" + duty + ":" + position);
      const entry = (replacement && byEntry.get(fileId + ":substitute:" + replacement.row)) || holidayEntry;
      const explicit = replacement ? cancelled(replacement.worker)
        : cancelled(change) || (!real(change) && cancelled(original));
      const worker = replacement?.worker ?? (!vacant(change) ? change : original);
      let issue: string | undefined;
      if (wrongDate) issue = "날짜 칸 " + (header?.address ?? "") + "을 " + date + "로 확인하세요.";
      else if (matching.length > 1) issue = "대체근무표에서 같은 원 근무자가 두 번 이상 적혔습니다. 날짜와 이름을 확인하세요.";
      else if (replacement && real(change) && key(change) !== key(worker)) {
        issue = "변경 계획과 대체근무표에 서로 다른 이름이 있습니다. 실제 근무자를 확인하세요.";
      } else if (slot && real(original) && key(original) !== key(slot.employeeName)) {
        issue = "기본 근무자 칸이 바뀌었습니다. 배포 원본과 확인하고 실제 근무자는 변경 계획에 적어 주세요.";
      } else if (entry && real(worker) && key(entry.employeeName) !== key(worker)) {
        issue = "회신 이름과 수당 실적으로 읽은 이름이 다릅니다. 두 표의 이름과 근무일을 확인하세요.";
      } else if ((counts.get(key(worker)) ?? 0) > 1 || (counts.get(key(original)) ?? 0) > 1) {
        issue = "동명이인이 있습니다. 근무조와 사번을 확인하세요.";
      } else if (virtual(original) && !entry && real(worker)) {
        issue = "홍길동 위치의 실적을 찾지 못했습니다. 대체근무자 투입 이력에도 날짜와 이름을 적어 주세요.";
      }
      const example = item ?? list[0]?.item;
      const uniform = list.every(({item: it}) => it.startTime === example?.startTime &&
        it.endTime === example?.endTime && it.breakMinutes === example?.breakMinutes);
      const actual = !real(worker) || wrongDate ? undefined :
        entry && key(entry.employeeName) === key(worker) ? fromEntry(entry)
          : item || uniform ? shift(worker, example?.startTime, example?.endTime, example?.breakMinutes)
            : shift(worker);
      const source = regular + row + (changed ? " / " + changed + row : "")
        + (replacement ? " · 대체 " + replacement.row + "행" : "");
      rows.push(compare({ date, duty, plan, actual, issue, source, entryId: entry?.id },
        explicit && !wrongDate && !(plannedCover && !replacement && change === "휴무")));
    }
    if (wrongDate && rows.length === before) {
      rows.push({ date, duty: "", source: header?.address ?? "날짜 칸", change: "missing",
        issue: "날짜 칸이 비었거나 근무일과 다릅니다. 날짜를 확인하세요." });
    }
  }
  // A different layout, or a full shift, can have more planned workers than available Excel cells.
  for (const assigned of slots.values()) {
    for (const [position, { item, employeeName }] of assigned.entries()) {
      const code = item.dutyCode.toUpperCase();
      if (position < (offsets.get(code) ?? 0)) continue;
      rows.push(compare({ date: item.workDate, duty: code, source: "근무 계획",
        plan: shift(employeeName, item.startTime, item.endTime, item.breakMinutes),
        issue: "양식의 근무 칸보다 배정 인원이 많습니다. 근무표와 회신 양식을 확인하세요." }));
    }
  }
  for (const sub of substitutions) {
    const entry = byEntry.get(fileId + ":substitute:" + sub.row);
    rows.push(compare({ date: sub.date, duty: entry?.dutyCode ?? "", source: "대체 " + sub.row + "행",
      actual: entry ? fromEntry(entry) : real(sub.worker) ? shift(sub.worker) : undefined, entryId: entry?.id,
      issue: "배포 근무표의 자리와 연결되지 않았습니다. 날짜, 원 근무자와 실제 근무자를 확인하세요." }));
  }
  rows.push(...compareOvertime(schedule, entries, names));
  for (const ot of roster.unreadOvertime ?? []) {
    rows.push({ date: ot.date, duty: "OT", source: "연장 " + ot.row + "행", change: "missing",
      actual: ot.worker ? shift(ot.worker) : undefined,
      issue: ot.date && ot.worker
        ? "사번을 찾지 못해 실적에서 빠졌습니다. 인력 관리에 등록한 이름과 사번을 확인하세요."
        : "날짜나 이름을 읽지 못해 실적에서 빠졌습니다. 근무일과 실제 근무자 이름을 모두 입력하세요." });
  }
  markDuplicates(rows);
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}
