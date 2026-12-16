import { payday } from "../../shared/domain/allowance-payout";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import { createEntryRange, describeOvertimeConflict, type OvertimeConflict } from "../../shared/domain/overtime-overlap";
import { isPayablePerformanceEntry, type PerformanceEntryRecord } from "../../shared/domain/performance-file";
import { listAllowanceCalculationHistory } from "./approved-allowance-calculation-service";
import { getPerformanceApprovalById } from "./performance-approval-service";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import { getSqliteDatabase, isSqliteStorageReady } from "./sqlite-storage-service";

interface Work {
  employeeCode: string;
  workDate: string;
  startTime?: string;
  endTime?: string;
}
interface Line extends Work {
  id: string;
  siteName: string;
  employeeName: string;
  sourceRow?: number;
  amount: number;
  payoutDate?: string;
}

const day = 86400000;
const stamp = (minute: number) => new Date(minute * 60000).toISOString().slice(0, 16).replace("T", " ");
const adjacent = (date: string, offset: number) => new Date(Date.parse(date) + offset * day).toISOString().slice(0, 10);

// Read frozen approvals, including superseded or hidden rows. Never infer the hours
// from today's workbook, the row key, a filename or the total number of paid minutes.
function readLines(dates: string[], selected: string[] = []): Line[] {
  const bounds = dates.filter(date => /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date))).sort();
  if (!bounds.length) return [];
  const from = adjacent(bounds[0], -1), to = adjacent(bounds[bounds.length - 1], 1);
  const db = getSqliteDatabase();
  if (db && isSqliteStorageReady()) {
    // One bounded query per batch rather than rereading each approval for every employee.
    const rows = db.prepare(`
      SELECT c.id, c.site_name, c.employee_code, c.employee_name, c.work_date,
             c.total_allowance_amount, c.early_payout_date, c.status, a.snapshot_json
      FROM allowance_calculations c
      LEFT JOIN performance_approvals a ON a.id = c.performance_approval_id
      WHERE c.work_type = 'overtime' AND c.work_date BETWEEN ? AND ?
        AND (c.status = 'proposal-approved' OR c.id IN (SELECT value FROM json_each(?)))
      ORDER BY c.work_date, c.id
    `).all(from, to, JSON.stringify(selected));
    return rows.map(row => {
      const entry = parsePerformanceApprovalSnapshot(row.snapshot_json?.toString())?.entry;
      const workDate = String(row.work_date);
      return {
        id: String(row.id), workDate, siteName: String(row.site_name ?? ""),
        employeeCode: String(row.employee_code ?? ""), employeeName: String(row.employee_name),
        startTime: entry?.startTime, endTime: entry?.endTime, sourceRow: entry?.sourceRowNumber,
        amount: Number(row.total_allowance_amount),
        payoutDate: row.status === "proposal-approved" ? payday({workDate, earlyPayoutDate:row.early_payout_date?.toString()}) : undefined
      };
    });
  }
  return listAllowanceCalculationHistory().filter(row => row.workType === "overtime" &&
    row.workDate >= from && row.workDate <= to && (row.status === "proposal-approved" || selected.includes(row.id)))
    .map(row => {
      const entry = parsePerformanceApprovalSnapshot(getPerformanceApprovalById(row.snapshot.performanceApprovalId)?.snapshotJson)?.entry;
      return {
        id:row.id, employeeName:row.employeeName, employeeCode:row.employeeCode, siteName:row.siteName,
        workDate:row.workDate, startTime:entry?.startTime, endTime:entry?.endTime, sourceRow:entry?.sourceRowNumber,
        amount:row.snapshot.totalAllowanceAmount, payoutDate:row.status === "proposal-approved" ? payday(row) : undefined
      };
    });
}

function compare(work: Work, prior: Line): OvertimeConflict | undefined {
  const current = createEntryRange(work), previous = createEntryRange(prior);
  const {workDate, siteName, sourceRow, startTime, endTime, payoutDate, amount} = prior;
  const info = {workDate, siteName, sourceRow, startTime, endTime, payoutDate, amount};
  if (!current || !previous) return work.workDate === prior.workDate ? info : undefined;
  const start = Math.max(current.start, previous.start), end = Math.min(current.end, previous.end);
  if (start >= end) return undefined;
  return {...info, overlapStart:stamp(start), overlapEnd:stamp(end), overlapMinutes:end - start};
}

class OvertimeIndex {
  private byEmployee = new Map<string, Map<number, Line[]>>();

  add(line: Line) {
    const code = line.employeeCode.trim();
    if (!code) return;
    const dates = this.byEmployee.get(code) ?? new Map<number, Line[]>();
    const date = Date.parse(line.workDate);
    const list = dates.get(date) ?? [];
    list.push(line);
    dates.set(date, list);
    this.byEmployee.set(code, dates);
  }

  find(work: Work) {
    const matches: {prior:Line; conflict:OvertimeConflict}[] = [];
    const dates = this.byEmployee.get(work.employeeCode.trim());
    if (!dates) return matches;
    // A single overtime row can span midnight, including a month/year boundary.
    const date = Date.parse(work.workDate);
    for (const key of [date - day, date, date + day]) {
      for (const prior of dates.get(key) ?? []) {
        const conflict = compare(work, prior);
        if (conflict) matches.push({prior, conflict});
      }
    }
    return matches;
  }
}

export function checkSettledOvertime(entries: PerformanceEntryRecord[]) {
  const targets = entries.filter(entry => entry.section === "overtime" && isPayablePerformanceEntry(entry));
  const index = new OvertimeIndex();
  for (const line of readLines(targets.map(entry => entry.workDate))) index.add(line);
  return (entry: PerformanceEntryRecord) =>
    entry.section !== "overtime" || !isPayablePerformanceEntry(entry) ? [] :
      index.find(entry).map(match => match.conflict);
}

export function overtimeSelectionError(records: Pick<AllowanceCalculationResultRecord,"id"|"workDate"|"workType"|"status">[]) {
  const selected = records.filter(row => row.workType === "overtime" && row.status !== "proposal-approved");
  if (!selected.length) return; // A reprint is not a new payment.
  const lines = readLines(selected.map(row => row.workDate), selected.map(row => row.id));
  const index = new OvertimeIndex();
  for (const line of lines) if (line.payoutDate) index.add(line);
  const candidates = lines.filter(line => !line.payoutDate);
  if (candidates.length !== selected.length) return "연장근무 산출 내역이 변경되었습니다. 다시 조회해 주세요.";
  for (const line of candidates) {
    if (!createEntryRange(line)) return `${line.employeeName} ${line.workDate} 연장근무의 승인 시간을 확인할 수 없습니다. 실적 승인 이력을 확인하세요.`;
    const match = index.find(line)[0];
    if (match) return `${line.employeeName} (${line.employeeCode}) 연장근무 중복 확인 · ${describeOvertimeConflict(match.conflict)} 실적 관리에서 겹치는 행을 확인하세요.`;
    index.add(line);
  }
}

export function inspectOvertimeMonth(month: string, calculations: AllowanceCalculationResultRecord[]) {
  const start = month + "-01";
  const last = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 0)).toISOString().slice(0,10);
  const open = calculations.filter(row => row.workType === "overtime" && (row.status === "pending" || row.status === "approved"));
  const lines = readLines([start, last], open.map(row => row.id));
  const issues: {site:string; label:string; guide:string; settled:boolean}[] = [];
  const index = new OvertimeIndex();
  for (const line of [...lines.filter(row => row.payoutDate), ...lines.filter(row => !row.payoutDate)]) {
    const person = `${line.employeeName} (${line.employeeCode}) · ${line.workDate}`;
    if (line.workDate.startsWith(month) && (!createEntryRange(line) || !line.employeeCode.trim())) {
      issues.push({site:line.siteName, label:"연장근무 대조 불가", settled:!!line.payoutDate,
        guide:`${person} · 승인 당시 시간이나 사번이 없습니다. 원본과 품의 이력을 확인하세요.`});
    }
    for (const {prior, conflict} of index.find(line)) {
      if (!line.workDate.startsWith(month) && !prior.workDate.startsWith(month)) continue;
      const label = line.payoutDate ? "연장근무 중복 품의 확인" : "연장근무 중복 확인";
      const current = line.payoutDate ? `지급일 ${line.payoutDate} · ${line.amount.toLocaleString("ko-KR")}원` : "미결재";
      const guide = `${person} · ${line.siteName} ${current}. ${describeOvertimeConflict(conflict)} 지급 전 두 내역을 대조하세요.`;
      const sites = new Set([line, prior].filter(item => item.workDate.startsWith(month)).map(item => item.siteName));
      for (const site of sites) issues.push({site, label, guide, settled:!!line.payoutDate});
    }
    index.add(line);
  }
  return issues;
}
