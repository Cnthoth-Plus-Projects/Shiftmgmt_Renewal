import { nocDay } from "./noc-roster";
import type { EmployeeRecord, EmployeeSiteAssignment, MonthlyScheduleRecord, ShiftPatternRecord } from "./model";
import { isAssignmentOnDate, isEmployeeEmployedOnDate } from "./employee-employment";
import { buildScheduleRuleWarnings, defaultScheduleRuleWarningSettings, type ScheduleRuleWarningSettings } from "./schedule-rule-warning";
import { endMinute, materialize, minutes, planFor, startMinute, work, type Shift } from "./schedule-simulation";

export const checkLabels = {
  assignment: "날짜별 배정", overlap: "중복 근무", team: "조별 인원", employment: "재직 기간",
  holiday: "공휴일", hours: "근무·휴게시간", folder: "엑셀과 게시 폴더"
};
export type CheckKey = keyof typeof checkLabels;
export interface PublicationCheck { key: CheckKey; blocked: boolean; details: string[]; regenerate?: boolean }
export interface PublicationReport { exportId: string; checks: PublicationCheck[] }

export function checkRoster(schedule: MonthlyScheduleRecord, pattern: ShiftPatternRecord | undefined,
  employees: EmployeeRecord[], assignments: EmployeeSiteAssignment[], holidays: string[],
  rules: Partial<ScheduleRuleWarningSettings>, adjacent: MonthlyScheduleRecord[] = []): PublicationCheck[] {
  const checks = new Map<CheckKey, PublicationCheck>();
  for (const key of Object.keys(checkLabels) as CheckKey[]) checks.set(key, {key, blocked:false, details:[]});
  function flag(key: CheckKey, detail: string, blocked = false) {
    const row = checks.get(key)!;
    row.blocked ||= blocked;
    if (!row.details.includes(detail)) row.details.push(detail);
  }
  const [year, month] = schedule.scheduleMonth.split("-").map(Number);
  if (!holidays.some(d => d.startsWith(year+"-"))) flag("holiday", year+"년 공휴일 목록이 비어 있습니다. 휴일 근무시간이 다를 수 있습니다.");
  if (!schedule.items.length) flag("assignment", "저장된 근무표에 인원이 없습니다.", true);
  const people = new Map(employees.map(e => [e.id,e]));
  const byWorker = new Map<string,EmployeeSiteAssignment[]>();
  for (const item of assignments) {
    if (item.siteId !== schedule.siteId) continue;
    const rows = byWorker.get(item.employeeId) ?? [];
    rows.push(item);
    byWorker.set(item.employeeId, rows);
  }
  const days = new Map<string, Set<string>>();
  const noc = pattern?.holidayPolicy?.nocRoster;
  const holidaySet = new Set(holidays);
  const teamChanges = new Map<string,Set<string>>();
  for (const row of schedule.items) {
    const who = people.get(row.employeeId);
    const name = row.employeeName || row.employeeCode || "알 수 없는 인원";
    const day = row.workDate;
    if (!who || who.deletedAt || !isEmployeeEmployedOnDate(who, day) ||
        (who.status === "retired" && !who.retireDate && !who.employmentPeriods?.length)) {
      flag("employment", day+" "+name+" · 퇴사 또는 재직 기간 밖입니다.", true);
    } else if (who.status === "leave") flag("employment",day+" "+name+" · 현재 휴직 중입니다.");
    const current = byWorker.get(row.employeeId)?.find(a => isAssignmentOnDate(a, day));
    if (!current) flag("assignment",day+" "+name+" · 이 근무지 배정 기록이 없습니다.");
    const savedGroup = row.teamLabel?.trim();
    if (savedGroup && current) {
      let expected = current.shiftGroup?.trim();
      if (noc) {
        // A weekend day crew is independent of the base (every-night) crew.
        const member = noc.members.find(m=>m.employeeId===row.employeeId);
        const weekend = row.dutyCode !== "N" && nocDay(noc,day,holidaySet).lane === "weekend";
        const weekendLabel = member?.weekend && member.weekend+"조(주말)";
        const baseLabel = member?.base && member.base+"조";
        expected = weekend && weekendLabel && (row.dutyCode==="D" || savedGroup.endsWith("(주말)"))
          ? weekendLabel : baseLabel || weekendLabel;
      }
      if (expected !== savedGroup) {
        const line = name+" ("+row.employeeCode+") · 근무표 "+savedGroup+" → 현재 "+(expected || "조 미지정");
        const dates = teamChanges.get(line) ?? new Set<string>();
        dates.add(day);
        teamChanges.set(line,dates);
      }
    }
    const seen = days.get(day) ?? new Set<string>();
    if (seen.has(row.employeeId)) flag("overlap",day+" "+name+" · 기본 배정이 두 번 들어갔습니다.",true);
    seen.add(row.employeeId);
    days.set(day,seen);
  }
  for (const [line,dates] of teamChanges) {
    const sorted = [...dates].sort();
    const span = sorted.length===1 ? sorted[0] : sorted[0]+" 등 "+sorted.length+"일";
    flag("team",span+" · "+line+" · 의도한 변경인지 확인하세요.");
  }
  // The configured headcount is a ceiling, not the minimum number on duty.
  // Compare dated assignments, including off days. NOC has two independent rosters.
  const groups = new Set((pattern?.teamCycleAssignments?.length ? pattern.teamCycleAssignments : pattern?.teamIndexes ?? [])
    .map(t=>t.teamLabel).filter(t=>!pattern?.teamSettings?.some(v=>v.teamLabel===t && (!v.isActive || v.workType==="POOL"))));
  if (!pattern) flag("team","저장할 때 사용한 조 설정을 찾지 못했습니다.");
  for (let i=1; i<=new Date(Date.UTC(year,month,0)).getUTCDate(); i++) {
    const date = schedule.scheduleMonth+"-"+String(i).padStart(2,"0");
    const seen = days.get(date);
    if (!seen?.size) { flag("assignment",date+" · 근무표에 배정된 인원이 없습니다."); continue; }
    const represented = new Set<string>();
    for (const [id,rows] of byWorker) {
      const current = rows.find(a=>isAssignmentOnDate(a,date));
      const group = current?.shiftGroup?.trim();
      if (!current || !group || (!noc && !groups.has(group))) continue;
      if (seen.has(id)) represented.add(group);
      else if (!noc) flag("team",date+" "+group+" · 배정된 "+(people.get(id)?.name ?? "직원")+" 누락");
    }
    if (noc) {
      const turn = nocDay(noc,date,holidaySet);
      const live = noc.members.filter(member=>seen.has(member.employeeId) &&
        byWorker.get(member.employeeId)?.some(row=>isAssignmentOnDate(row,date)));
      for (const g of turn.dayTeams) if (g!=="-" && !live.some(m=>(turn.lane==="weekend"?m.weekend:m.base)===g))
        flag("team",date+" 주간 "+g+"조 · 배정 인원 0명");
      for (const g of turn.nightTeams) if (g!=="-" && !live.some(m=>m.base===g))
        flag("team",date+" 야간 "+g+"조 · 배정 인원 0명");
    }
    if (!noc) for (const group of groups) if (!represented.has(group)) flag("team",date+" "+group+" · 배정 인원 0명");
  }
  let shifts: Shift[] = [];
  try { shifts = materialize(planFor(schedule)); }
  catch (error) { flag("assignment",error instanceof Error ? error.message : "대체·추가 근무를 확인하세요.",true); }
  const valid: Shift[] = [];
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  for (const s of shifts) {
    if (["O","X","OFF","휴","휴무"].includes(s.dutyCode.toUpperCase())) continue;
    if (!work(s) || !clock.test(s.startTime!) || !clock.test(s.endTime!) || s.startTime===s.endTime ||
        !Number.isInteger(s.breakMinutes) || s.breakMinutes<0 || minutes(s)<=0) {
      flag("hours",s.workDate+" "+(s.employeeName || s.employeeCode)+" · 근무 시각과 휴게시간을 확인하세요.",true);
    } else valid.push(s);
  }
  const end = new Map<string,number>();
  for (const s of valid.sort((a,b)=>startMinute(a)-startMinute(b))) {
    const previous = end.get(s.employeeCode) ?? -Infinity;
    if (previous > startMinute(s)) flag("overlap",s.workDate+" "+(s.employeeName||s.employeeCode)+" · 앞 근무와 시간이 겹칩니다.",true);
    end.set(s.employeeCode,Math.max(previous,endMinute(s)));
  }
  checkOtherRosters(schedule,valid,adjacent,rules.minimumRestMinutes ?? defaultScheduleRuleWarningSettings.minimumRestMinutes,flag);
  for (const w of buildScheduleRuleWarnings(valid,rules).warnings)
    flag("hours",w.dates[0]+" "+(w.employeeName || w.employeeCode)+" · "+w.message);
  return Array.from(checks.values());
}

// Compare actual shifts (including covers and extras), never two historical shifts with each other.
function checkOtherRosters(schedule:MonthlyScheduleRecord, shifts:Shift[], neighbors:MonthlyScheduleRecord[],
  minimumRest:number, flag:(key:CheckKey,detail:string,blocked?:boolean)=>void) {
  const workers = new Map<string,Array<{shift:Shift;start:number;end:number}>>();
  for (const shift of shifts) {
    const rows = workers.get(shift.employeeCode) ?? [];
    rows.push({shift,start:startMinute(shift),end:endMinute(shift)});
    workers.set(shift.employeeCode,rows);
  }
  for (const neighbor of neighbors) {
    if (neighbor.siteId===schedule.siteId && neighbor.scheduleMonth===schedule.scheduleMonth) continue;
    if (!neighbor.items.some(i=>workers.has(i.employeeCode || i.employeeId))) continue;
    const site = neighbor.siteName ?? neighbor.siteId;
    let others:Shift[];
    try { others = materialize(planFor(neighbor)); }
    catch {
      flag("hours",neighbor.scheduleMonth+" "+site+"의 대체·추가 근무를 읽지 못했습니다. 해당 근무표의 근무시간을 확인하세요.");
      continue;
    }
    for (const outside of others) {
      const rows=workers.get(outside.employeeCode);
      if (!rows || !work(outside) || outside.startTime===outside.endTime) continue;
      const start=startMinute(outside), end=endMinute(outside);
      for (const row of rows) {
        if (row.start>=end+minimumRest) break; // Current shifts are sorted by start.
        if (row.end+minimumRest<=start) continue;
        const gap=Math.max(row.start,start)-Math.min(row.end,end);
        if (gap>=minimumRest) continue;
        const label=(place:string,s:Shift)=>place+" "+s.workDate+" "+s.startTime+"~"+s.endTime;
        const pair=[label(schedule.siteName ?? schedule.siteId,row.shift),label(site,outside)];
        if (start<row.start) pair.reverse();
        const line=(row.shift.employeeName || outside.employeeCode)+" · "+pair.join(" / ");
        if (gap<0) flag("overlap",line+" · "+(-gap)+"분 겹칩니다. 두 근무표의 배정을 확인하세요.",true);
        else flag("hours",line+" · 휴식 "+gap+"분으로 설정한 최소 "+minimumRest+"분보다 짧습니다.");
      }
    }
  }
}
