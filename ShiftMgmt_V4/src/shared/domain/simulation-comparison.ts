import { actionNames, changePlan, type SimInput, type SimPlan } from "./schedule-simulation";
import { analyze, type Report, type SimulationContext } from "./simulation-report";

export const scenarioLetters = ["A", "B", "C"];
export interface Comparison {
  key: string;
  title: string;
  report: Report;
}

export function comparePlans(ctx: SimulationContext, base: Report, current: Report, minimum: Record<string, number>) {
  const plans: Comparison[] = [
    {key:"base", title:"원래 편성", report:Object.keys(minimum).length ? analyze(ctx,ctx.baseline,minimum) : base},
    {key:"current", title:"현재 편성", report:current}
  ];
  const unavailable: number[] = [];
  ctx.data.scenarios.entries.forEach((entry,index) => {
    if (!entry) return;
    const prefix = scenarioLetters[index]+"안";
    try {
      const plan = entry.steps.reduce(changePlan,ctx.baseline);
      plans.push({key:scenarioLetters[index],title:prefix+(entry.name===prefix?"":" · "+entry.name),
        report:analyze(ctx,plan,entry.minimum)});
    } catch {
      // An older plan can become incompatible. Keep the other plans and the user's edits available.
      unavailable.push(index);
    }
  });
  return {plans,unavailable};
}

export function distribution(report: Report) {
  const rows = report.people.map(person => {
    const night: string[] = [], holiday: string[] = [];
    for (const [day,t] of person.days) {
      if (t.siteNight>0) night.push(day);
      if (t.siteHoliday>0) holiday.push(day);
    }
    return {person,night,holiday};
  });
  const average = (kind: "night"|"holiday") => {
    if (!rows.length || report.total.timeUnknown) return null;
    return rows.reduce((sum,row)=>sum+row[kind].length,0)/rows.length;
  };
  return {rows, night:average("night"), holiday:average("holiday")};
}

export interface HistoryPoint { day:string; code?:string }
export interface HistoryRow {
  number: number;
  origin: "저장본"|"공휴일 조정"|"이번 편집";
  kind: string;
  text: string;
  points: HistoryPoint[];
}

function stepPoints(s: SimInput): HistoryPoint[] {
  const day = s.kind==="cover" ? s.date : s.target;
  if (s.kind==="extra" || s.kind==="undo-extra") return [{day,code:s.to}];
  return [{day:s.date,code:s.from},{day,code:s.to}];
}

export function changeHistory(ctx:SimulationContext, plan:SimPlan, steps:SimInput[]): HistoryRow[] {
  const before = ctx.baseline.changes.history.length;
  const corrections = ctx.baseline.holidayCorrections ?? 0;
  const dates = new Set(ctx.dates);
  return plan.changes.history.map((text,i):HistoryRow => {
    const step = i>=before ? steps[i-before] : undefined;
    if (step) return {number:i+1,origin:"이번 편집",kind:actionNames[step.kind],text,points:stepPoints(step)};
    const correction = i>=before-corrections;
    // Previously applied schedules store labels only. Link dates, never guess an identity from a name.
    const points = new Set<string>();
    for (const match of text.matchAll(/(?:^|\s)((?:\d{4}-)?\d{2}-\d{2})(?=\s|$)/g)) {
      const day = match[1].length===5 ? ctx.dates[0].slice(0,5)+match[1] : match[1];
      if (dates.has(day)) points.add(day);
    }
    const kind = Object.values(actionNames).find(name=>text.startsWith(name+" · "));
    return {number:i+1,origin:correction?"공휴일 조정":"저장본",kind:correction?"공휴일 조정":kind??"기타",
      text,points:[...points].map(day=>({day}))};
  }).reverse();
}

export function filterChanges(rows:HistoryRow[], query:string, day:string, kind:string, origin:string) {
  const normalize = (text:string) => text.normalize().toLowerCase().replace(/\s/g,"");
  const match = normalize(query);
  return rows.filter(row => (!kind||row.kind===kind) && (!origin||row.origin===origin)
    && (!day||row.points.some(p=>p.day===day))
    && (!match || normalize([row.text,...row.points.map(p=>p.code??"")].join(" ")).includes(match)));
}
