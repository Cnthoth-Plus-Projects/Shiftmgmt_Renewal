import path from "node:path";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { reviewAllowanceCalculations } from "./allowance-approval-service";
import { approvePerformanceFile } from "./performance-approval-flow-service";
import { getStoredPerformanceFileDetail } from "./performance-file-storage-service";
import { listPerformanceOverview } from "./performance-management-service";
import { syncPreparedReturnedSchedule,testAdminSession } from "./performance-test-helpers";
import { approveAllowanceProposal, previewAllowanceProposalApproval } from "./allowance-proposal-approval-service";
import {copyFileSync,existsSync,readFileSync,writeFileSync} from "node:fs";
import {afterEach,describe,expect,it} from "vitest";
import {prepareReturnedScheduleFixture,resetPreparedReturnedScheduleRoot} from "./performance-test-helpers";
import {getSqliteDatabase,resetSqliteStorageForTest} from "./sqlite-storage-service";
import {saveStoredMonthlySchedule,listStoredMonthlySchedules} from "./monthly-schedule-storage-service";
import {parseReturnedSchedulePerformanceFile} from "./schedule-return-performance-parser";
import {exportMonthlySchedulePlan} from "./schedule-plan-export-service";
import {assertSimulationFits} from "./schedule-plan-preview-service";
import {runDatabaseBackupNow} from "./database-backup-service";
import {parseAndValidateBackupJson} from "./database-restore-json";
import {surrounding} from "../../shared/domain/simulation-report";
import {simulationData,saveScenario,scenarios} from "./schedule-simulation-service";
import {blankStep,changePlan,noChanges,type SimPlan} from "../../shared/domain/schedule-simulation";

const root=path.resolve("artifacts","tests","simulated-schedule");
const fixture=async(variant:"sample1"|"sample2"="sample1")=>{
  const f=await prepareReturnedScheduleFixture({rootDir:root,templateVariant:variant});
  const source=listStoredMonthlySchedules().find(s=>s.siteName===f.siteName&&s.scheduleMonth==="2026-03")!;
  const a=f.workers.holiday.employeeCode,b=f.workers.holidayReplacement.employeeCode,c=f.workers.overtime.employeeCode;
  const day="2026-03-01",next="2026-03-03";
  const free=(employeeCode:string,workDate:string,teamLabel:string)=>({employeeCode,workDate,teamLabel,dutyCode:"O",breakMinutes:0});
  const plan:SimPlan={changes:noChanges(),items:[day,next].flatMap(workDate=>[
    {...free(a,workDate,"A조"),dutyCode:"D",startTime:"08:00",endTime:"17:00",breakMinutes:60},
    free(b,workDate,"B조"),free(c,workDate,"D조")
  ])};
  const save=(p:SimPlan)=>saveStoredMonthlySchedule({siteId:source.siteId,scheduleMonth:source.scheduleMonth,
    patternId:source.patternId,templateVersionId:source.templateVersionId,items:p.items,simulation:p.changes,generatedBy:"test"});
  const parse=async(p:SimPlan)=>{
    const saved=save(p);
    const out=await exportMonthlySchedulePlan({scheduleId:saved.id,userDataPath:f.userDataPath,outputDir:f.exportDir});
    const parsed=await parseReturnedSchedulePerformanceFile({filePath:out!.outputPath,fileId:"sim-"+variant});
    return {parsed,saved};
  };
  return {f,source,plan,save,parse,a,b,c,day,next};
};
afterEach(()=>{resetSqliteStorageForTest();resetPreparedReturnedScheduleRoot(root);});

describe("근무 시뮬레이션 저장 및 배포",()=>{
  it.each(["sample1","sample2"] as const)("대체와 추가를 양식의 각 영역으로 보내고 원 근무자 휴일 실적을 남기지 않음 %s",async variant=>{
    const {source,plan,parse,a,b,c,day,next}=await fixture(variant);
    const cover=changePlan(plan,{...blankStep(day,a),kind:"cover",to:b});
    const extra=changePlan(cover,{...blankStep(next,c),start:"19:30",end:"21:00"});
    const {parsed,saved}=await parse(extra);
    expect(saved.id).not.toBe(source.id);
    expect(listStoredMonthlySchedules().find(s=>s.id===source.id)).toEqual(source);
    expect(parsed.entries.map(e=>[e.section,e.employeeCode,e.workDate])).toEqual([["substitute",b,day],["overtime",c,next]]);
    expect(parsed.entries[1].startTime).toBe("19:30");
    expect(saved.simulation).toEqual(extra.changes);
  });
  it.each(["sample1","sample2"] as const)("시뮬레이션의 대체·연장근무를 실제 회신 파일에서 승인하고 정산까지 보존 %s", async variant => {
    const {f,plan,a,b,c,day,next,save}=await fixture(variant);
    const cover = changePlan(plan,{...blankStep(day,a),kind:"cover",to:b});
    const extra = changePlan(cover,{...blankStep(next,c),start:"19:30",end:"21:00"});
    const saved = save(extra);
    const out = await exportMonthlySchedulePlan({scheduleId:saved.id,userDataPath:f.userDataPath,outputDir:f.exportDir});
    copyFileSync(out!.outputPath,f.filePath);
    const detail = await syncPreparedReturnedSchedule(f);
    expect(detail.entries.map(e=>e.section).sort()).toEqual(["overtime","substitute"]);
    const report = (await listPerformanceOverview({scheduleMonth: "2026-03"})).distributionComparisons?.[0];
    expect(report?.baseline?.legacy).toBe(false);
    expect(report?.rows.map(row => [row.date, row.change, row.plan?.minutes, row.actual?.minutes, row.issue])).toEqual([
      [day, "same", 480, 480, undefined], [next, "same", 480, 480, undefined], [next, "same", 90, 90, undefined]
    ]);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
    for (const entry of detail.entries) {
      const response=await approvePerformanceFile({fileId:detail.id,entryId:entry.id},testAdminSession,{userDataPath:f.userDataPath});
      expect(response.ok,JSON.stringify(response.ok?"":response)).toBe(true);
    }
    const amounts=listApprovedAllowanceCalculationResults();
    expect(amounts).toHaveLength(2);
    const overtime=amounts.find(r=>r.employeeName===f.workers.overtime.name)!;
    expect(overtime.hourlyRate).toBe(14100);
    expect(overtime.snapshot.breakdown.totalWorkMinutes).toBe(90);
    expect(overtime.snapshot.breakdown.nightMinutes).toBe(0);
    expect(overtime.snapshot.totalAllowanceAmount).toBe(31725);
    const reviewed=await reviewAllowanceCalculations({calculationIds:amounts.map(v=>v.id),decision:"approved"},testAdminSession,{userDataPath:f.userDataPath});
    expect(reviewed.ok).toBe(true);
    expect(getStoredPerformanceFileDetail(detail.id)).toMatchObject({directoryType:"approved",isEffective:true,approvedEntryCount:2});
    expect(listApprovedAllowanceCalculationResults().every(r=>r.status==="approved")).toBe(true);
    const calculationIds=amounts.map(r=>r.id);
    const total=amounts.reduce((sum,r)=>sum+r.snapshot.totalAllowanceAmount,0);
    const preview=previewAllowanceProposalApproval({calculationIds});
    expect(preview).toMatchObject({ok:true,data:{calculationCount:2,totalAllowanceAmount:total}});
    const closed=await approveAllowanceProposal({calculationIds,comment:"월 마감 확인",outputFormat:"xlsx"},testAdminSession,{userDataPath:f.userDataPath});
    expect(closed).toMatchObject({ok:true,data:{totalAllowanceAmount:total}});
    if (!closed.ok) throw new Error(closed.message);
    const backup=closed.data.backupSummary.jsonBackupPath;
    expect(existsSync(backup)).toBe(true);
    expect(JSON.parse(readFileSync(backup,"utf8")).purpose).toBe("before-proposal-approval");
    expect(listApprovedAllowanceCalculationResults().map(r=>r.status)).toEqual(["proposal-approved","proposal-approved"]);
  });
  it("기존 양식을 유지하며 칸을 넘는 배치는 저장 전에 거부",async()=>{
    const {source,plan}=await fixture();
    const input={siteId:source.siteId,scheduleMonth:source.scheduleMonth,patternId:source.patternId,
      templateVersionId:source.templateVersionId,generatedBy:"test",items:plan.items,simulation:plan.changes};
    await expect(assertSimulationFits(input)).resolves.toBe(source.templateVersionId);
    const items=Array.from({length:100},(_,i)=>({...plan.items[0],employeeCode:"worker-"+i}));
    await expect(assertSimulationFits({...input,items})).rejects.toThrow("칸을 넘습니다");
  });
  it("맞교환은 일반 배치이며 대체 실적을 만들지 않음",async()=>{
    const {plan,a,b,day,parse}=await fixture();
    Object.assign(plan.items[1],{dutyCode:"N",startTime:"18:00",endTime:"23:00",breakMinutes:30});
    const {parsed,saved}=await parse(changePlan(plan,{...blankStep(day,a),kind:"swap",to:b}));
    expect(saved.items.find(s=>s.employeeCode===b&&s.workDate===day)?.dutyCode).toBe("D");
    expect(parsed.entries.filter(e=>e.section==="substitute")).toHaveLength(0);
    expect(parsed.entries.some(e=>e.employeeCode===b&&e.section==="legal-holiday")).toBe(true);
  });
  it("시뮬레이션은 인접 월과 타 근무지의 최신 근무를 전체 조회와 동일하게 읽는다",async()=>{
    const {source,a,plan}=await fixture();
    const database=getSqliteDatabase()!;
    const other=database.prepare("SELECT id FROM sites WHERE id<>? LIMIT 1").get(source.siteId) as {id:string};
    const store=(workDate:string,siteId=source.siteId)=>saveStoredMonthlySchedule({
      siteId,scheduleMonth:workDate.slice(0,7),patternId:source.patternId,templateVersionId:source.templateVersionId,
      items:[{...plan.items[0],workDate}],generatedBy:"test"
    });
    store("2026-01-31");store("2026-02-28");store("2026-04-01");store("2026-05-01");store("2026-03-13",other.id);
    const dates=["2026-03-01","2026-03-31"];
    const all=listStoredMonthlySchedules();
    expect(listStoredMonthlySchedules(undefined,{from:"2026-02",to:"2026-04"}))
      .toEqual(all.filter(row=>row.scheduleMonth>="2026-02"&&row.scheduleMonth<="2026-04"));
    const loaded=simulationData(root,{site:source.siteId,month:"2026-03",source:"b".repeat(64),workers:[a]});
    expect({others:loaded.others,missingMonths:loaded.missingMonths}).toEqual(surrounding(all,source.siteId,dates,new Set([a])));
    expect(loaded.others.map(i=>i.workDate).sort()).toEqual(["2026-02-28","2026-03-13","2026-04-01"]);
  });
  it("안 저장, 시급 조회, 동시 수정 거부와 운영 자료 분리",async()=>{
    const {source,day,a,b}=await fixture();
    const database=getSqliteDatabase()!;
    const writes=()=>database.prepare("SELECT total_changes() AS n").get();
    const before=writes();
    const req={site:source.siteId,month:"2026-03",source:"a".repeat(64),workers:[a,b]};
    const data=simulationData(root,req);
    expect(new Map(data.wages).get(a)?.[day]).toBe(13200);
    expect(data.rates[day]).toBeDefined();
    const entry={name:"검토안",steps:[{...blankStep(day,a),kind:"cover" as const,to:b}],minimum:{D:1},savedAt:""};
    const write={...req,slot:2,revision:0,entry};
    saveScenario(root,write);
    expect(scenarios(root,req).entries[2].name).toBe("검토안");
    expect(()=>saveScenario(root,write)).toThrow("다른 창");
    expect(scenarios(root,{...req,source:"b".repeat(64)}).entries).toEqual([]);
    expect(writes()).toEqual(before);
  });
  it("백업은 변경 내역을 보존하고 기존 백업의 근무표도 수용",async()=>{
    const {plan,a,b,save,day,f}=await fixture();
    const next=save(changePlan(plan,{...blankStep(day,a),kind:"cover",to:b}));
    const {jsonBackupPath}=await runDatabaseBackupNow({userDataPath:f.userDataPath});
    const loaded=parseAndValidateBackupJson(jsonBackupPath).snapshot.tables.monthly_schedules;
    expect(JSON.parse(String(loaded.find(r=>r.id===next.id)?.simulation_json))).toEqual(next.simulation);
    const data=JSON.parse(readFileSync(jsonBackupPath,"utf8"));
    const invalid=path.join(root,"invalid.json");
    data.tables.monthly_schedules[0].simulation_json='{"covers":{}}';
    writeFileSync(invalid,JSON.stringify(data));
    expect(()=>parseAndValidateBackupJson(invalid)).toThrow("변경 내역");
    delete data.tables.monthly_schedules[0].simulation_json;
    writeFileSync(invalid,JSON.stringify(data));
    expect(()=>parseAndValidateBackupJson(invalid)).toThrow("simulation_json");
    for(const row of data.tables.monthly_schedules)delete row.simulation_json;
    const legacy=path.join(root,"before.json");
    writeFileSync(legacy,JSON.stringify(data));
    expect(parseAndValidateBackupJson(legacy).snapshot.tables.monthly_schedules.every(r=>r.simulation_json===null)).toBe(true);
  });
});
