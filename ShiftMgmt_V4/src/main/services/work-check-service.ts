import { getLatestAllowanceCalculationByApprovalId } from "./approved-allowance-calculation-service";
import type { PerformanceOverviewRow, WorkComparison, WorkComparisonLine } from "../../shared/domain/performance-file";
import { createHash } from "node:crypto";
import type { WorkConfirmation } from "../../shared/domain/performance-file";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import { createEntryRange } from "../../shared/domain/overtime-overlap";
import { isPayablePerformanceEntry, type PerformanceApprovalRecord, type PerformanceEntryRecord as Entry,
  type WorkCheck } from "../../shared/domain/performance-file";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";

type Person = {employeeCode: string; name: string};
const codeOf = (code: string) => code.trim().toUpperCase();
const nameOf = (name: string) => name.normalize("NFC").replace(/\s+/g,"").replace(/^BP\((.+)\)$/i,"$1");
const typeOf = (entry: Entry) => ({"legal-holiday":"휴일", substitute:"대체", overtime:"연장"})[entry.section];
const position = (entry: Entry) => [entry.workDate,entry.siteName,typeOf(entry),
  entry.sourceRowNumber ? entry.sourceRowNumber + "행" : ""].filter(Boolean).join(" ");
const clock = (n: number) => new Date(n*60000).toISOString().slice(11,16);
const who = (row: Entry) => row.employeeName + " (" + row.employeeCode + ")";
const usable = (entry: Entry) => isPayablePerformanceEntry(entry) && !!typeOf(entry);
const timeSteps = ["근무일과 행 번호로 원본 회신표의 시작·종료 시각과 휴게시간을 찾으세요.",
  "밤을 넘기는 근무라면 다음 날 종료 시각을 확인하세요. 공휴일에 없어진 근무는 근무지의 공휴일 설정도 확인하세요.",
  "입력이 잘못됐다면 결재 전에 수정한 회신을 다시 읽으세요. 이미 결재했다면 급여 담당자와 먼저 대조하세요."];
const overlapSteps = ["두 행을 원본 회신표에서 찾고 근무자와 시작·종료 시각을 확인하세요.",
  "휴게시간에 실제로 일한 기록이나 지원 근무인지 현장 담당자와 대조하세요. 시간대만으로 중복 지급을 확정할 수 없습니다.",
  "중복 입력이라면 결재 전 수정본을 다시 읽으세요. 이미 결재했다면 다시 결재하지 말고 지급 내역부터 확인하세요."];

// Include adjacent dates for overnight shifts. Match current approvals only, never superseded versions.
export function approvedWork(approvals: Iterable<PerformanceApprovalRecord>, months: string[]) {
  const ranges = [...new Set(months)].filter(m => /^\d{4}-\d\d$/.test(m)).map(m => {
    const from = Date.parse(m + "-01");
    const to = Date.UTC(Number(m.slice(0,4)), Number(m.slice(5)), 1);
    return {from:from-86400000,to};
  });
  const entries = new Map<string,Entry>();
  for (const record of approvals) {
    if (record.decision !== "approved") continue;
    const day = Date.parse(record.workDate);
    if (!ranges.some(range => range.from <= day && day <= range.to)) continue;
    const entry = parsePerformanceApprovalSnapshot(record.snapshotJson)?.entry;
    if (entry && usable(entry)) entries.set(record.id,entry);
  }
  return entries;
}

type Source = Pick<WorkComparisonLine,"fileId" | "fileName" | "amount">;

// Resolve saved amounts only for displayed rows. A changed reply must not inherit
// an older approval's amount, even when the employee and date still match.
export function comparisonSources(approved: Map<string,Entry>, approvals: Iterable<PerformanceApprovalRecord>,
  overview: PerformanceOverviewRow[] = []) {
  const byEntry = new Map([...approved].map(([id,entry])=>[entry,id]));
  const byId = new Map(Array.from(approvals,record=>[record.id,record]));
  const byDisplay = new Map(overview.map(row=>[row.entry,row]));
  const cached = new Map<Entry,Source>();
  return (entry:Entry):Source => {
    const existing = cached.get(entry);
    if (existing) return existing;
    const display = byDisplay.get(entry);
    const id = display ? (display.approvalStatus==="approved" && !display.needsReapproval ? display.latestApprovalId : undefined)
      : byEntry.get(entry);
    const approval = id && byId.get(id);
    const result:Source = {fileId:display?.fileId || entry.performanceFileId, fileName:display?.sourceFileName};
    if (approval && approval.decision==="approved") {
      result.fileId ||= approval.fileId;
      result.fileName ||= approval.fileName;
      const saved = getLatestAllowanceCalculationByApprovalId(approval.id);
      if (saved && saved.employeeCode.trim()===entry.employeeCode.trim() && saved.workDate===entry.workDate &&
          saved.siteName===entry.siteName && saved.status!=="rejected") result.amount = saved.snapshot.totalAllowanceAmount;
    }
    cached.set(entry,result);
    return result;
  };
}

// Advisory only. A clock span includes breaks, so it cannot justify an automatic deduction.
export function reviewWork(targets: Entry[], peers: Iterable<Entry>, employees: Iterable<Person>,
  identityHistory: Iterable<PerformanceApprovalRecord> = [],
  confirmations: ReadonlyMap<string,WorkConfirmation> = new Map(),
  sourceFor: (entry:Entry)=>Source = entry=>({fileId:entry.performanceFileId}),
  includeOvertimePairs=false) {
  // Only a matching source can inherit a review. Either side of a pair may change.
  // Ignore display-only alerts and approval state, which change when switching screens.
  const selected = new Set(targets.filter(usable));
  const reviewIdentity = (kind: string, ...rows: Entry[]): Partial<WorkCheck> => {
    const data = rows.map(r=>JSON.stringify([r.logicalKey || r.id,r.sourceSignature,r.sourceRowNumber,
      r.employeeCode,r.employeeName,r.siteName,r.scheduleKey,r.workDate,r.section,r.workType,r.dutyCode,
      r.startTime,r.endTime,r.breakMinutes,r.totalWorkMinutes,r.baseWorkMinutes,r.overtimeMinutes,r.nightMinutes,
      r.reason,r.evidence,r.note,r.teamLabel,r.hourlyRate])).sort();
    const reviewKey = createHash("sha256").update(JSON.stringify([kind,...data])).digest("hex");
    // The detail dialog confirms against the selected row's month, even after an overnight shift.
    const target = rows.find(row=>selected.has(row)) ?? rows[0];
    const reviewMonths = [...new Set([target,...rows].map(r=>r.workDate.slice(0,7)))];
    return {reviewKey,reviewMonths,confirmed:confirmations.get(reviewKey)};
  };
  const results = new Map<Entry,WorkCheck[]>();
  if (!selected.size) return results;
  const push = (entry: Entry, check: WorkCheck) => {
    if (!selected.has(entry)) return;
    const items = results.get(entry) ?? [];
    items.push(check);
    results.set(entry,items);
  };
  const keys = new Set([...selected].map(t=>t.logicalKey).filter(Boolean));
  const ids = new Set([...selected].map(t=>t.id));
  const entries = [...selected,...Array.from(peers).filter(p=>usable(p) && !keys.has(p.logicalKey) && !ids.has(p.id))];
  const names = new Map<string,Map<string,string>>();
  const remember = (code:string,name:string) => {
    const key = codeOf(code);
    if (!key || isLegacyUnknownCode(key) || !nameOf(name)) return;
    const group = names.get(key) ?? new Map<string,string>();
    group.set(nameOf(name),name);
    names.set(key,group);
  };
  for (const employee of employees) remember(employee.employeeCode,employee.name);
  // Two uses of the same number can be months apart, including a restored placeholder "0".
  // Keep time comparisons bounded, and consult only current approved identities for the other months.
  const targetCodes = new Set([...selected].map(entry=>codeOf(entry.employeeCode)));
  for (const saved of identityHistory) {
    if (saved.decision === "approved" && targetCodes.has(codeOf(saved.employeeCode)) && isPayablePerformanceEntry(saved)) {
      remember(saved.employeeCode,saved.employeeName);
    }
  }
  for (const entry of entries) remember(entry.employeeCode,entry.employeeName);

  type Timed = {entry:Entry; start:number; end:number};
  const spans: Timed[] = [];
  const byDay = new Map<string,Timed[]>();
  const dayKey = (entry:Entry,day:number) => JSON.stringify([codeOf(entry.employeeCode),nameOf(entry.employeeName),day]);
  const fullDays: {entry:Entry;check:WorkCheck}[] = [];
  for (const entry of entries) {
    const code = codeOf(entry.employeeCode);
    const group = names.get(code);
    if (selected.has(entry) && group && group.size > 1) {
      push(entry,{label:"같은 사번에 다른 이름",guide:position(entry) + " · 사번 " + entry.employeeCode +
        "에 " + [...group.values()].join(" · ") + " 이름이 있습니다.",
        steps:["인력 관리에서 사번을 검색하고 등록된 이름을 확인하세요.",
          "현장 회신표의 이름·사번을 인력 명부와 대조하세요. 같은 번호라도 서로 다른 사람일 수 있습니다.",
          "잘못된 사번은 원본에서 바로잡고 다시 읽으세요. 결재를 마친 건은 수령인부터 확인하세요."]});
    }
    const range = createEntryRange(entry);
    const duration = range && range.end - range.start;
    const invalid = !duration || !Number.isFinite(entry.breakMinutes) || entry.breakMinutes < 0 ||
      entry.breakMinutes >= duration || !Number.isFinite(entry.totalWorkMinutes) || entry.totalWorkMinutes <= 0 ||
      entry.totalWorkMinutes > duration - entry.breakMinutes;
    if (duration === 1440 || invalid) {
      const same = duration === 1440;
      const check:WorkCheck = {...(same && !invalid ? reviewIdentity("full-day",entry) : {}),
        label:same ? "24시간 근무 확인" : "근무·휴게시간 확인",
        guide:who(entry) + " · " + position(entry) + " · " + (entry.startTime || "미입력") + "~" +
          (entry.endTime || "미입력") + (same ? "로 시작과 종료가 같아 24시간 범위입니다." :
          "의 시각과 휴게시간, 실근무 시간을 대조하세요.") + " 휴게 " + entry.breakMinutes + "분, 실근무 " + entry.totalWorkMinutes + "분.",
        steps:timeSteps};
      push(entry,check);
      if (same && !invalid && selected.has(entry)) fullDays.push({entry,check});
    }
    if (range && code && !isLegacyUnknownCode(code)) spans.push({entry,...range});
  }
  spans.sort((a,b)=>a.start-b.start || a.entry.sourceRowNumber-b.entry.sourceRowNumber);
  for (const span of spans) {
    // Include a previous night's shift, excluding a shift ending exactly at midnight.
    for (let day=Math.floor(span.start/1440);day<=Math.floor((span.end-1)/1440);day++) {
      const key = dayKey(span.entry,day);
      const lines = byDay.get(key) ?? [];
      lines.push(span);
      byDay.set(key,lines);
    }
  }
  const comparison = (anchor:Entry,peer?:Entry):WorkComparison => {
    const key = dayKey(anchor,Math.floor(Date.parse(anchor.workDate)/86400000));
    const lines = (byDay.get(key) ?? []).map(({entry,start,end})=>({
      workDate:entry.workDate,site:entry.siteName,type:typeOf(entry),row:entry.sourceRowNumber,
      start,end,minutes:entry.totalWorkMinutes,breakMinutes:entry.breakMinutes,
      selected:entry===anchor || entry===peer,...sourceFor(entry),
    }));
    return {day:anchor.workDate,person:who(anchor),lines};
  };
  for (const {entry,check} of fullDays) check.comparison = comparison(entry);
  const active = new Map<string,Timed[]>();
  for (const current of spans) {
    const row = current.entry;
    const key = JSON.stringify([codeOf(row.employeeCode),nameOf(row.employeeName)]);
    const prior = (active.get(key) ?? []).filter(p=>p.end > current.start);
    for (const other of prior) {
      const first = other.entry;
      if (!selected.has(first) && !selected.has(row)) continue;
      if (first.section === "overtime" && row.section === "overtime") {
        // This is a blocking check, never an advisory confirmation.
        if (includeOvertimePairs) push(row,{label:"연장근무 중복 확인",
          guide:who(row)+" · "+position(first)+" / "+position(row)+" · 중복된 연장근무를 원본과 대조하세요.",steps:overlapSteps});
        continue;
      }
      const end = Math.min(other.end,current.end);
      const check = {...reviewIdentity("overlap",first,row),comparison:comparison(row,first),label:"근무시간 겹침 확인", guide:who(row) + " · " + position(first) + " / " + position(row) +
        " · " + clock(current.start) + "~" + clock(end) + " (" + (end-current.start) + "분)이 겹칩니다.", steps:overlapSteps};
      push(first,check);
      push(row,check);
    }
    prior.push(current);
    active.set(key,prior);
  }
  return results;
}
