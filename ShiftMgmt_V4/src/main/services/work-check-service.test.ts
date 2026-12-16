import { describe, expect, it } from "vitest";
import type { PerformanceApprovalRecord, PerformanceEntryRecord as Entry } from "../../shared/domain/performance-file";
import { reviewWork } from "./work-check-service";

function row(id:string, changes:Partial<Entry>={}): Entry {
  return { id, logicalKey:id, sourceRowNumber:Number(id), workDate:"2026-01-01", siteName:"시험근무지",
    employeeName:"테스트", employeeCode:"001", workType:"holiday",section:"legal-holiday",
    startTime:"09:00",endTime:"18:00",breakMinutes:60,totalWorkMinutes:480,...changes } as Entry;
}
const hour = {section:"overtime",workType:"overtime",startTime:"12:00",endTime:"13:00",breakMinutes:0,totalWorkMinutes:60} as const;

describe("월 마감 및 실적·품의 사전 확인",()=>{
  it("같은 날 휴일 4개 행의 겹치는 네 쌍을 찾아 양쪽을 안내하고 원본을 보존한다",()=>{
    const records=[row("1",{startTime:"08:00",endTime:"17:00"}),row("2"),
      row("3",{...hour,section:"legal-holiday",workType:"holiday"}),
      row("4",{startTime:"17:00",endTime:"18:00",breakMinutes:0,totalWorkMinutes:60})];
    const before = structuredClone(records);
    const checks=reviewWork(records,structuredClone(records),[]);
    expect(new Set([...checks.values()].flat()).size).toBe(4);
    expect(checks.get(records[0])?.some(c=>c.guide.includes("480분"))).toBe(true);
    expect(records).toEqual(before);
    const review = reviewWork(records,[],[],[],new Map(), entry=>({
      fileId:"f",fileName:"회신.xlsx",amount:entry.id==="4" ? undefined : Number(entry.id)*1000
    }));
    const comparisons = [...new Set([...review.values()].flat())].map(check=>check.comparison!);
    expect(comparisons).toHaveLength(4);
    expect(comparisons[0].lines.map(line=>line.row)).toEqual([1,2,3,4]);
    expect(comparisons[0].lines.map(line=>line.amount)).toEqual([1000,2000,3000,undefined]);
    expect(comparisons[0].lines.reduce((sum,line)=>sum+line.minutes,0)).toBe(1080);
    expect(comparisons[0].lines[3].end-comparisons[0].lines[0].start).toBe(600);
    expect(comparisons.map(c=>c.lines.filter(line=>line.selected).map(line=>line.row).join(",")).sort())
      .toEqual(["1,2","1,3","2,3","2,4"]);
    expect(records).toEqual(before);
  });

  it("휴게 가능성이 있는 대체·연장, 휴일·연장, 휴일·대체를 구분해 안내한다",()=>{
    const a=row("1",{section:"substitute",workType:"substitute"});
    const b=row("2",hour);
    const c=row("3");
    const checks=reviewWork([a,b,c],[],[]);
    expect(new Set([...checks.values()].flat()).size).toBe(3);
    expect(checks.get(b)?.[0].guide).toContain("12:00~13:00 (60분)");
    expect(checks.get(b)?.[0].steps.join(" ")).toContain("휴게시간");
  });

  it("다른 근무지와 연도 경계를 넘는 야간 실적을 비교하되 맞닿은 시간은 제외한다",()=>{
    const prior=row("1",{workDate:"2025-12-31",siteName:"전 근무지",startTime:"23:30",endTime:"12:30"});
    const next=row("2",hour);
    const checks=reviewWork([next],[prior],[]);
    expect(checks.size).toBe(1);
    expect(checks.get(next)?.[0].guide).toContain("12:00~12:30 (30분)");
    const january=checks.get(next)?.[0];
    const december=reviewWork([prior],[next],[]).get(prior)?.[0];
    expect(january?.reviewMonths).toEqual(["2026-01","2025-12"]);
    expect(december?.reviewMonths).toEqual(["2025-12","2026-01"]);
    expect(january?.comparison?.day).toBe("2026-01-01");
    expect(january?.comparison?.lines.map(l=>l.site)).toEqual(["전 근무지","시험근무지"]);
    expect(january?.comparison?.lines).toEqual(december?.comparison?.lines);
    expect(january?.reviewKey).toBeTruthy();
    expect(january?.reviewKey).toBe(december?.reviewKey);
    expect(reviewWork([next],[{...prior,endTime:"12:00"}],[]).size).toBe(0);
  });

  it("자기 자신, 급여 제외자, 같은 이름의 다른 사번, 정상 야간, 기존 연장 차단의 중복 안내를 제외한다",()=>{
    const a=row("1",hour);
    const others=[row("2",{employeeCode:"002"}),row("3",{isPoolWorker:true}),
      row("4",{...hour}),row("5",{logicalKey:"1"}),row("6",{startTime:"19:00",endTime:"07:00"})];
    expect(reviewWork([a],others,[]).size).toBe(0);
    expect(reviewWork([others[4]],[],[]).size).toBe(0);
  });

  it("비교 막대는 같은 사람의 하루치만 포함하고 승인 금액이 없으면 0원으로 채우지 않는다",()=>{
    const current=row("1",{performanceFileId:"file-A"});
    const next=row("2",hour);
    const other=[row("3",{employeeName:"다른 사람"}),row("4",{employeeCode:"타인"}),row("5",{workDate:"2025-12-31",endTime:"00:00"}),
      row("6",{isPoolWorker:true}),row("7",{workDate:"2026-01-02"}),row("8",{...hour,startTime:"19:00",endTime:"20:00"})];
    const check=reviewWork([current],[next,...other],[]).get(current)?.find(item=>item.comparison);
    if (!check) throw new Error("비교할 근무가 누락됐습니다.");
    expect(check.comparison?.lines.map(l=>l.row)).toEqual([1,2,8]);
    expect(check.comparison?.lines[0].fileId).toBe("file-A");
    expect(check.comparison?.lines.every(line=>line.amount===undefined)).toBe(true);
    expect(check.comparison?.lines[2].selected).toBe(false);
  });

  it("자정과 임의의 같은 시각, 비정상 휴게·실근무 시간은 삭제 없이 안내한다",()=>{
    for(const fields of [{startTime:"00:00",endTime:"00:00",totalWorkMinutes:1440,breakMinutes:0},
      {startTime:"19:00",endTime:"19:00"},{breakMinutes:540},{breakMinutes:-1},{totalWorkMinutes:560},
      {startTime:"25:00"},{endTime:undefined}]) {
      const a=row("1",fields);
      const result=reviewWork([a],[],[]).get(a)!;
      expect(result).toHaveLength(1);
      expect(result[0].label).toMatch(/24시간|휴게시간/);
      expect(result[0].steps.length).toBeGreaterThan(1);
    }
  });

  it("0 사번도 검사하고 동명이인·띄어쓰기와 구분하며 다른 이름을 한 사람으로 합산하지 않는다",()=>{
    const a=row("1",{employeeCode:"0"}), b=row("2",{employeeCode:"0",employeeName:"다른이름",siteName:"다른근무지"});
    expect(reviewWork([a,b],[],[]).get(a)?.map(i=>i.label)).toEqual(["같은 사번에 다른 이름"]);
    expect(reviewWork([a],[],[{employeeCode:"0",name:"테 스 트"}]).size).toBe(0);
    expect(reviewWork([a],[],[{employeeCode:"0",name:"명부이름"}]).get(a)?.[0].guide).toContain("명부이름");
    const saved = {employeeCode:"0",employeeName:"이전이름",decision:"approved",workDate:"2025-03-01"} as PerformanceApprovalRecord;
    expect(reviewWork([a],[],[],[saved]).get(a)?.[0].guide).toContain("이전이름");
    expect(reviewWork([a],[],[],[{...saved,decision:"rejected"}]).size).toBe(0);
  });
});
