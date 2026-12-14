import { describe,it,expect } from "vitest";
import { create4Team3ShiftTemplate,create2Team2ShiftTemplate,setDraftTeamCount,validatePatternDraft,draftFromPattern,serializePatternDraft } from "./sites-pattern-model";
import { projectTeamPatterns,applyTeamPatterns,resizeTeamPatterns,makePatternPreset,loadPatternPreset,patternText } from "./sites-team-pattern";
import { draftToPatternRecord,runThreeMonthSimulation } from "./sites-simulation";
const draft=()=>{const d=create4Team3ShiftTemplate("site-a");d.effectiveFrom="2026-01-01";d.patternStartDate="2026-01-01";d.cycles[0].patternStartDate="2026-01-01";return d;};
const items=(d:ReturnType<typeof draft>)=>runThreeMonthSimulation({draft:d,startMonth:"2026-01",publicHolidayDates:new Set(["2026-01-01"])}).months.map(m=>m.items);
const fill=(d:ReturnType<typeof draft>,n=8)=>resizeTeamPatterns(projectTeamPatterns(d),n).map((r,j)=>({...r,steps:Array.from({length:n},(_,i)=>({...d.cycles[0].steps[(i+j)%4],stepIndex:i}))}));
describe("GUI team patterns",()=>{
  it("uses the same cycle slots as export when a restored B/A/C roster starts with an evening",()=>{
    const p=draftToPatternRecord(draft());
    const steps=[["B","08:00","17:00"],["X",undefined,undefined],["A","09:00","18:00"],["C","18:00","08:00"]].map(([dutyCode,startTime,endTime],stepIndex)=>({
      id:"tmp"+stepIndex,dutyCode:dutyCode!,startTime,endTime,stepIndex,breakMinutes:dutyCode==="X"?0:60,holidayStartTime:dutyCode==="B"?"00:00":startTime,holidayEndTime:dutyCode==="B"?"00:00":endTime
    }));
    p.cycles[0].steps=steps;p.cycles[0].holidayTimeMode="split";
    const d=draftFromPattern(p);
    expect(d.cycles[0].steps.map(s=>s.dutyCode)).toEqual(["E","O","D","N"]);
    expect(d.dutyTypes.filter(t=>t.kind==="work").map(t=>[t.label,t.startTime])).toEqual([["주간","09:00"],["석간","08:00"],["야간","18:00"]]);
    expect(p.cycles[0].steps[0].dutyCode).toEqual("B");
    d.holidayPolicy={version:1,rules:{public:{mode:"normal",excludedDutyCodes:["E"],teamDutyEnabled:{"A조":{E:true}}}}};
    const preset=makePatternPreset(d);
    const loaded=draft();
    loadPatternPreset(loaded,preset);
    expect(serializePatternDraft(loaded).holidayPolicy?.rules.public?.teamDutyEnabled).toEqual({"A조":{E:true}});
  });
  it("excludes site-specific exceptions from portable presets and remaps team holiday times while retaining destination exceptions",()=>{
    const source=draft();source.holidayPolicy={version:1,rules:{saturday:{mode:"normal",excludedDutyCodes:[],teamTimes:{"A조":{D:{startTime:"09:00",endTime:"19:00",breakMinutes:60}}}}},dateExceptions:[{id:"source-date",from:"2026-01-02",to:"2026-01-02",scope:"employee",employeeId:"source-person",reason:"연차",dutyCode:"O"}]};
    const p=makePatternPreset(source);expect(p.holidayPolicy?.dateExceptions).toBeUndefined();expect(source.holidayPolicy.dateExceptions).toHaveLength(1);
    const target=draft();target.holidayPolicy={version:1,rules:{},dateExceptions:[{id:"target-date",from:"2026-01-05",to:"2026-01-05",scope:"site",reason:"고유 예외",dutyCode:"O"}]};
    const row=p.rows[0];row.teamLabel="원본조";p.holidayPolicy!.rules.saturday!.teamTimes={"원본조":p.holidayPolicy!.rules.saturday!.teamTimes!["A조"]};
    loadPatternPreset(target,p);expect(target.holidayPolicy?.rules.saturday?.teamTimes?.["A조"].D.startTime).toBe("09:00");expect(target.holidayPolicy?.dateExceptions?.[0].id).toBe("target-date");
  });
  it("projects stored offsets without mutating any draft data",()=>{const d=draft(),before=structuredClone(d),rows=projectTeamPatterns(d);expect(rows[1].steps.map(s=>s.dutyCode)).toEqual([...d.cycles[0].steps.slice(1),d.cycles[0].steps[0]].map(s=>s.dutyCode));expect(d).toEqual(before);});
  it("preserves generated timing across date offsets, rotation and save/reload",()=>{const d=draft();d.patternStartDate="2025-12-29";d.cycles[0].holidayTimeMode="split";d.cycles[0].steps[0].holidayStartTime="08:30";d.cycles[0].steps[0].holidayEndTime="16:30";d.cycles[0].steps[0].holidayBreakMinutes=37;const before=items(d),rows=projectTeamPatterns(d);const shifted=structuredClone(rows);shifted[0].steps=[...rows[0].steps.slice(1),rows[0].steps[0]];applyTeamPatterns(d,shifted);applyTeamPatterns(d,rows);expect(items(d)).toEqual(before);expect(items(draftFromPattern(draftToPatternRecord(d)))).toEqual(before);expect(serializePatternDraft(d).cycles?.some(c=>c.teamIndexes.some(i=>i.index===0))).toBe(true);});
  it("extends every team with explicit unassigned cells and blocks review",()=>{const d=draft(),rows=resizeTeamPatterns(projectTeamPatterns(d),8);expect(rows.every(r=>r.steps.length===8&&r.steps.slice(4).every(s=>s.dutyCode===""))).toBe(true);applyTeamPatterns(d,rows);expect(validatePatternDraft(d,"시험").isValid).toBe(false);});
  it("stores the requested eight-slot rows and generated Korean strings",()=>{const d=draft(),rows=fill(d);rows[0].steps=["D","D","O","O","N","N","O","O"].map((dutyCode,i)=>({...d.cycles[0].steps.find(s=>s.dutyCode===dutyCode)!,stepIndex:i}));applyTeamPatterns(d,rows);expect(projectTeamPatterns(d).every(r=>r.steps.length===8)).toBe(true);expect(patternText(projectTeamPatterns(d)[0].steps)).toBe("주주휴휴야야휴휴");expect(validatePatternDraft(d,"시험").isValid).toBe(true);});
  it("supports eight active teams without silently adding a ninth cycle",()=>{const d=draft();setDraftTeamCount(d,8);applyTeamPatterns(d,fill(d));expect(d.cycles.length).toBe(8);expect(projectTeamPatterns(d)).toHaveLength(8);});
  it("preserves inactive mappings and refuses an unrepresentable edit atomically",()=>{const d=draft();d.teamSettings[3].isActive=false;const old=structuredClone(d.cycles[0]);applyTeamPatterns(d,fill(d));expect(d.cycles[0]).toEqual(old);expect(d.teamCycleAssignments.find(a=>a.teamLabel==="D조")?.cycleKey).toBe(old.cycleKey);const full=draft();for(let i=1;i<8;i++)full.cycles.push({...structuredClone(full.cycles[0]),cycleKey:`retained-${i}`,order:i});const before=structuredClone(full);expect(()=>applyTeamPatterns(full,fill(full))).toThrow("최대 8개");expect(full).toEqual(before);});
  it("rejects mismatched team lengths and duplicate team rows",()=>{const d=draft(),rows=fill(d);rows[1].steps.pop();expect(()=>applyTeamPatterns(d,rows)).toThrow("칸 수");});
  it("saves definitions without worksite or employee identities and loads only into a draft",()=>{const source=draft();applyTeamPatterns(source,fill(source));const p=makePatternPreset(source);expect(p).not.toHaveProperty("siteId");expect(p).not.toHaveProperty("patternId");const target=draft();target.siteId="another-site";target.patternId="existing-version";target.baselineRevision="unchanged";loadPatternPreset(target,p);expect(target.siteId).toBe("another-site");expect(target.patternId).toBe("existing-version");expect(target.baselineRevision).toBe("unchanged");expect(projectTeamPatterns(target).map(r=>r.steps)).toEqual(projectTeamPatterns(source).map(r=>r.steps));const smaller=draft();setDraftTeamCount(smaller,2);const before=structuredClone(smaller);expect(()=>loadPatternPreset(smaller,p)).toThrow("조 수");expect(smaller).toEqual(before);});
  it("keeps inactive-team duty codes when loading a two-shift preset",()=>{const d=draft();setDraftTeamCount(d,2);const inactiveCycle=structuredClone(d.cycles[0]);loadPatternPreset(d,makePatternPreset(create2Team2ShiftTemplate("source")));expect(d.cycles[0]).toEqual(inactiveCycle);expect(validatePatternDraft(d,"시험").isValid).toBe(true);expect(d.dutyTypes.some(t=>t.label==="석간")).toBe(true);});
  it("recovers a legacy top-level pattern without losing its steps",()=>{const record=draftToPatternRecord(draft());record.cycles=[];record.teamCycleAssignments=[];const d=draftFromPattern(record);expect(d.cycles[0].steps).toEqual(record.steps);expect(projectTeamPatterns(d)).toHaveLength(4);});
  it("preserves an inactive index even when it has no current assignment",()=>{const d=draft();d.teamSettings[3].isActive=false;d.teamCycleAssignments=d.teamCycleAssignments.filter(a=>a.teamLabel!=="D조");const original=structuredClone(d.cycles[0]);applyTeamPatterns(d,fill(d));expect(d.cycles[0]).toEqual(original);expect(d.cycles[0].teamIndexes.find(i=>i.teamLabel==="D조")?.index).toBe(3);});
  it("freezes the old inactive anchor when the active pattern start changes",()=>{const d=draft();delete d.cycles[0].patternStartDate;d.teamSettings[3].isActive=false;const before=structuredClone(d);before.teamSettings[3].isActive=true;const expected=items(before).map(rows=>rows.filter(i=>i.teamLabel==="D조"));applyTeamPatterns(d,projectTeamPatterns(d),"2026-01-02");d.teamSettings[3].isActive=true;expect(items(d).map(rows=>rows.filter(i=>i.teamLabel==="D조"))).toEqual(expected);});
  it("rejects a preset that would rename an inactive team's duty",()=>{const d=draft();setDraftTeamCount(d,2);const p=makePatternPreset(create2Team2ShiftTemplate("source"));p.dutyTypes.find(t=>t.kind==="work")!.label="다른 주간 이름";const before=structuredClone(d);expect(()=>loadPatternPreset(d,p)).toThrow("비활성 조");expect(d).toEqual(before);});
});
