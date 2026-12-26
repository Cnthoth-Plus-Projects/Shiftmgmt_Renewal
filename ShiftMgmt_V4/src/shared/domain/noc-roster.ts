import { getDateDifferenceInDays, calculateRotationIndexFromOffset } from "./rotation-index";
import { parseScheduleTiming, resolveDateScheduleExceptions } from "./schedule-exceptions";
import type { ScheduleTiming, DateScheduleException } from "./schedule-exceptions";
import type { EmployeeRecord } from "./model";
import type { SchedulePlanTemplateVariant } from "./schedule-plan";
import { formatEmployeeDisplayName } from "./employment-type";
import type { MonthlyScheduleDraftItem } from "./monthly-schedule-draft";

export const isPangyoNoc = (siteName?: string) => siteName?.replace(/\s+/g, "").toUpperCase() === "판교NOC";
export const NOC_TEMPLATE = "template-schedule-sample2-2026-1";
export const LEGACY_NOC_TEMPLATE = "template-schedule-sample1-2026-1";
export const isLegacyNoc = (schedule: {siteName?: string; templateVersionId?: string}) =>
  isPangyoNoc(schedule.siteName) && schedule.templateVersionId === LEGACY_NOC_TEMPLATE;
export const NOC_CAPACITY_NOTICE = "기존 판교NOC 1번 양식에 모든 인원을 넣을 수 없습니다.";
export const NOC_TITLE = "판교NOC 전용 · 기본조 / 주말조";
/** A legacy NOC plan can be re-exported in template 2. Use the actual workbook's layout. */
export function numberedVacancyMarker(siteName: string | undefined, variant: SchedulePlanTemplateVariant | undefined) {
  const enabled = variant === "sample2" && isPangyoNoc(siteName);
  return (value?:string|null) => enabled && /^none_[a-h][1-9]\d*$/i.test(value?.trim() ?? "");
}
export const NOC_GROUPS = "ABCDEFGH";
export const NOC_SETUP_HINT = "근무지 관리에서 판교NOC 설정을 열고 근무시간 설정 단계의 ‘판교NOC 조 편성’에서 기본조와 주말조를 정한 뒤 저장하세요. 기존 저장본은 그대로 열 수 있습니다.";
export function nocTeamLabels(roster:NocRoster) {
  const labels = new Set<string>();
  for(const person of roster.members) {
    if(person.base) labels.add(person.base+"조");
    if(person.weekend) labels.add(person.weekend+"조(주말)");
  }
  return [...labels].sort();
}
export interface NocCycle extends ScheduleTiming {
  startDate: string;
  /** One element per eligible day. ABC means three teams work together, - means no shift. */
  order: string[];
}
export interface NocMember {
  employeeId: string;
  base: string;
  weekend: string;
}
export interface NocRoster {
  members: NocMember[];
  weekday: NocCycle;
  weekend: NocCycle;
  night: NocCycle;
  publicDay?: NocCycle;
}

function parseCycle(input: unknown, label: string, groups: Set<string>): NocCycle {
  const cycle = input as NocCycle;
  if (!cycle || typeof cycle.startDate !== "string" || !/^\d{4}-\d\d-\d\d$/.test(cycle.startDate) ||
    !Number.isFinite(Date.parse(cycle.startDate)) || new Date(cycle.startDate).toISOString().slice(0,10) !== cycle.startDate)
    throw Error(`${label} 순번의 기준일을 확인하세요.`);
  if (!Array.isArray(cycle.order) || !cycle.order.length || cycle.order.length > 1000)
    throw Error(`${label} 순서를 1~1,000일 범위로 입력하세요.`);
  for (const slot of cycle.order) {
    if (slot === "-") continue;
    if (typeof slot !== "string" || !/^[A-H]+$/.test(slot) || new Set(slot).size !== slot.length)
      throw Error(`${label} 순서는 같은 날에 같은 조를 두 번 넣지 말고 A~H 또는 - 로 입력하세요.`);
    for (const group of slot) if (!groups.has(group))
      throw Error(`${label} ${group}조에 인원이 없습니다. 조원을 선택하거나 순서를 고쳐 주세요.`);
  }
  const time = parseScheduleTiming(cycle);
  const minutes = (s: string) => Number(s.slice(0,2)) * 60 + Number(s.slice(3));
  const span = (minutes(time.endTime) - minutes(time.startTime) + 1440) % 1440;
  if (span <= time.breakMinutes) throw Error(`${label} 근무시간이 휴게시간보다 길어야 합니다.`);
  return {startDate:cycle.startDate, order:[...cycle.order], ...time};
}

export function parseNocRoster(value: unknown): NocRoster {
  const input = value as NocRoster;
  if (!input || !Array.isArray(input.members) || !input.members.length) throw Error("판교NOC에 인력을 배정한 다음 조를 편성하세요.");
  const ids = new Set<string>();
  const members = input.members.map(m => {
    if (!m || typeof m.employeeId !== "string" || !m.employeeId.trim() || ids.has(m.employeeId))
      throw Error("판교NOC 조 편성에 중복되거나 확인할 수 없는 직원이 있습니다.");
    ids.add(m.employeeId);
    if (![m.base,m.weekend].every(v => typeof v === "string" && /^[A-H]?$/.test(v)) || (!m.base && !m.weekend))
      throw Error("직원마다 기본조나 주말조를 한 곳 이상 선택하세요.");
    return {employeeId:m.employeeId,base:m.base,weekend:m.weekend};
  });
  const base = new Set(members.map(m=>m.base)), weekend = new Set(members.map(m=>m.weekend));
  return {
    members, weekday:parseCycle(input.weekday,"평일 주간",base),
    weekend:parseCycle(input.weekend,"주말 주간",weekend), night:parseCycle(input.night,"매일 야간",base),
    ...(input.publicDay === undefined ? {} : {publicDay:parseCycle(input.publicDay,"평일 공휴일",base)})
  };
}

export const weekendDate = (date:string) => [0,6].includes(new Date(date+"T00:00:00Z").getUTCDay());
type Lane = "weekday" | "weekend" | "night" | "publicDay";

// Count eligible dates in [anchor, target), including across month and year boundaries.
// A weekday holiday consumes its own turn only when the extra cycle is enabled.
export function nocTurn(roster:NocRoster, lane:Lane, date:string, holidays:ReadonlySet<string>) {
  const cycle = roster[lane]!;
  const start = cycle.startDate;
  let offset = getDateDifferenceInDays(start,date);
  if (lane !== "night") {
    const [from,to,sign] = offset < 0 ? [date,start,-1] as const : [start,date,1] as const;
    const days = Math.abs(offset);
    let weekends = Math.floor(days/7)*2;
    const weekday = new Date(from+"T00:00:00Z").getUTCDay();
    for (let i=0;i<days%7;i++) if ([0,6].includes((weekday+i)%7)) weekends++;
    let special = 0;
    if (roster.publicDay && lane !== "weekend") {
      for (const holiday of holidays) if (from<=holiday && holiday<to && !weekendDate(holiday)) special++;
    }
    offset = sign * (lane==="weekend" ? weekends : lane==="publicDay" ? special : days-weekends-special);
  }
  return cycle.order[calculateRotationIndexFromOffset(offset,0,cycle.order.length)]!;
}

export function nocDay(roster:NocRoster, date:string, holidays:ReadonlySet<string>) {
  const lane = weekendDate(date) ? "weekend" : roster.publicDay && holidays.has(date) ? "publicDay" : "weekday";
  return { lane, day:roster[lane]!, dayTeams:nocTurn(roster,lane,date,holidays), nightTeams:nocTurn(roster,"night",date,holidays) };
}

export function generateNocRoster(
  roster:NocRoster, dates:string[], employees:EmployeeRecord[], holidays:ReadonlySet<string>,
  exceptions:DateScheduleException[] | undefined,
  available:(employee:EmployeeRecord,date:string)=>boolean
) {
  const byId = new Map(roster.members.map(m=>[m.employeeId,m]));
  const unsupported = exceptions?.find(e=>e.dutyCode && !["O","D","N"].includes(e.dutyCode) && dates.some(d=>e.from<=d && d<=e.to));
  if (unsupported) return {items:[], errors:[unsupported.from+" 판교NOC 전용 양식에는 주간·야간·휴무만 지정할 수 있습니다. 날짜 예외를 확인하세요."]};
  const items:MonthlyScheduleDraftItem[]=[];
  const errors = new Set<string>();
  for(const date of dates) {
    const {lane,day,dayTeams,nightTeams}=nocDay(roster,date,holidays);
    const weekend=lane==="weekend";
    const dayShift = {dutyCode:"D",startTime:day.startTime,endTime:day.endTime,breakMinutes:day.breakMinutes};
    const nightShift = {dutyCode:"N",startTime:roster.night.startTime,endTime:roster.night.endTime,breakMinutes:roster.night.breakMinutes};
    const counts = {D:0,N:0};
    const activeDay = new Set<string>(), activeNight = new Set<string>();
    for (const employee of employees) {
      if (!available(employee,date)) continue;
      const m=byId.get(employee.id);
      if (!m) {
        errors.add(`${employee.name}님의 판교NOC 조를 선택하세요. 근무지 관리에서 ‘판교NOC 조 편성’을 여세요.`);
        continue;
      }
      const group=weekend ? m.weekend : m.base;
      const daytime=!!group && dayTeams.includes(group);
      const nighttime=!!m.base && nightTeams.includes(m.base);
      if (daytime) activeDay.add(group);
      if (nighttime) activeNight.add(m.base);
      const baseLabel=m.base && m.base+"조";
      const weekendLabel=m.weekend && m.weekend+"조(주말)";
      const dayLabel=weekend ? weekendLabel : baseLabel;
      const label=(nighttime ? baseLabel : dayLabel) || baseLabel || weekendLabel;
      const base=nighttime ? nightShift : daytime ? dayShift : {dutyCode:"O",breakMinutes:0};
      const resolved=resolveDateScheduleExceptions(exceptions,date,label,employee.id,base,[dayShift,nightShift]);
      if (daytime && nighttime && !exceptions?.some(e => e.scope==="employee" && e.employeeId===employee.id &&
        e.from<=date && date<=e.to && e.dutyCode)) {
        errors.add(`${date} ${employee.name}님의 주간과 야간이 겹칩니다. ‘날짜·개인 예외’에서 해당 날짜에 실제로 맡을 근무를 선택하세요.`);
      }
      if(resolved.dutyCode==="D" || resolved.dutyCode==="N") counts[resolved.dutyCode]++;
      if (resolved.dutyCode==="D" && !dayLabel || resolved.dutyCode==="N" && !baseLabel)
        errors.add(date+" "+employee.name+"님의 해당 근무조가 없습니다. 조 편성 또는 날짜 예외를 확인하세요.");
      items.push({teamLabel:(resolved.dutyCode==="D" ? dayLabel : resolved.dutyCode==="N" ? baseLabel : label) || label,
        employeeCode:employee.employeeCode,employeeName:formatEmployeeDisplayName(employee),
        sortOrder:employee.currentAssignmentOrder,workDate:date,...resolved});
    }
    for (const [slot,active,kind] of [[dayTeams,activeDay,"주간"],[nightTeams,activeNight,"야간"]] as const) {
      for(const group of slot) if(group!=="-" && !active.has(group))
        errors.add(`${date} ${kind} ${group}조에 유효한 배정이 없습니다. 조 편성과 배정 기간을 확인하세요.`);
    }
    if(counts.D>12 || counts.N>4) errors.add(`${date} 주간 ${counts.D}명, 야간 ${counts.N}명입니다. 전용 양식은 주간 12명, 야간 4명까지 가능합니다. 조 편성을 확인하세요.`);
  }
  if (!items.length) errors.add("해당 월에 판교NOC에 배정된 인력이 없습니다.");
  return {items,errors:[...errors]};
}
