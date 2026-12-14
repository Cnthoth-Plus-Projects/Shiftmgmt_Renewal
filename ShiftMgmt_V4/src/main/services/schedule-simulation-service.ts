import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { dateAfter, surrounding } from "../../shared/domain/simulation-report";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { actionNames, type SimulationSnapshot, type ScenarioSet, type ScenarioWrite, type SimData, type SimRequest } from "../../shared/domain/schedule-simulation";
import { selectApplicableAllowanceRateVersion } from "../../shared/domain/allowance-rate-service";
import { buildAllowanceRateTable } from "../../shared/domain/allowance-rate-matrix";
import { selectPolicyForWorkDate } from "../../shared/domain/policy-history";
import { resolveWageRateForDate } from "../../shared/domain/wage-rate";
import { getActivePolicyTimeline } from "./policy-history-service";
import { readAllowanceRateVersions } from "./operations-storage-service";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { listStoredEmployeeWageRates } from "./employee-history-service";

// Drafts contain only edits to a specific source roster, never the pay data.
function location(root:string,r:SimRequest) {
  if(typeof r?.site!=="string"||!r.site||!/^\d{4}-(0[1-9]|1[012])$/.test(r.month)||!/^[a-f0-9]{64}$/.test(r.source))
    throw new Error("근무지와 근무월을 다시 선택하세요.");
  const key=createHash("sha256").update(JSON.stringify([r.site,r.month,r.source])).digest("hex");
  return path.join(root,"data","simulations",key+".json");
}
export function scenarios(root:string,r:SimRequest):ScenarioSet {
  const file=location(root,r);
  if(!existsSync(file))return {revision:0,entries:[]};
  try{
    const set:ScenarioSet=JSON.parse(readFileSync(file,"utf8"));
    if(!Number.isSafeInteger(set.revision)||!Array.isArray(set.entries)||set.entries.length>3)throw new Error();
    return set;
  }catch{throw new Error("저장한 안을 읽지 못했습니다. 기존 파일은 보존했습니다.");}
}
export function saveScenario(root:string,r:ScenarioWrite){
  const file=location(root,r);
  const set=scenarios(root,r);
  if(set.revision!==r.revision)throw new Error("다른 창에서 먼저 저장했습니다. 시뮬레이션을 다시 열어 주세요.");
  const {steps,name,minimum}=r.entry;
  if(![0,1,2].includes(r.slot)||typeof name!=="string"||!name.trim()||name.length>40||!Array.isArray(steps)||
    steps.some(s=>!Object.hasOwn(actionNames,s.kind)||[s.from,s.to,s.date,s.target,s.start,s.end].some(x=>typeof x!=="string"||x.length>200))||
    !minimum||Object.entries(minimum).some(([k,n])=>!["D","E","N"].includes(k)||!Number.isInteger(n)||n<0||n>999))throw new Error("저장할 안의 이름과 근무 변경 내용을 확인하세요.");
  set.entries[r.slot]={name:name.trim(),minimum,steps:steps.map(({kind,date,target,from,to,start,end})=>({kind,date,target,from,to,start,end})),savedAt:new Date().toISOString()};
  set.revision++;
  const text=JSON.stringify(set);
  if(Buffer.byteLength(text)>2000000)throw new Error("변경 내역이 너무 많습니다. 저장할 내용을 줄여 주세요.");
  const temp=file+"."+randomUUID()+".tmp";
  mkdirSync(path.dirname(file),{recursive:true});
  try{
    writeFileSync(temp,text,{flag:"wx",mode:0o600});renameSync(temp,file);
  }finally{if(existsSync(temp))unlinkSync(temp);}
  return set;
}
export function simulationData(root:string,r:SimRequest):SimulationSnapshot {
  const data:SimData={wages:[],policies:{},rates:{},scenarios:scenarios(root,r)};
  const [year,month]=r.month.split("-").map(Number);
  const days=Array.from({length:new Date(Date.UTC(year,month,0)).getUTCDate()},(_,n)=>r.month+"-"+String(n+1).padStart(2,"0"));
  const db=getSqliteDatabase();
  if(!db)throw new Error("근무 자료를 불러올 수 없습니다.");
  const timeline=getActivePolicyTimeline("substitute-eligibility",db,undefined,false);
  const versions=readAllowanceRateVersions();
  for(const date of days){
    const rate=selectApplicableAllowanceRateVersion({targetDate:date,versions});
    if(rate)data.rates[date]=buildAllowanceRateTable(rate);
    const rule=selectPolicyForWorkDate(timeline,date)?.revision.ruleKey;
    if(rule==="substitute-legacy"||rule==="substitute-team-type-v1")data.policies[date]=rule;
  }
  const wanted=new Set(r.workers);
  const employees=db.prepare("SELECT id,employee_code AS employeeCode FROM employees").all() as Array<{id:string;employeeCode:string}>;
  for(const e of employees){
    if(!wanted.has(e.employeeCode))continue;
    const wages=listStoredEmployeeWageRates(e.id);
    const map:Record<string,number>={};
    for(const day of days){
      const rate=resolveWageRateForDate(wages,day);
      if(rate)map[day]=rate.hourlyRate;
    }
    data.wages.push([e.employeeCode,map]);
  }
  // Resolve the latest revisions and substitute chains before filtering to our workers.
  const schedules=listStoredMonthlySchedules(undefined,{
    from:dateAfter(days[0],-1).slice(0,7),to:dateAfter(days[days.length-1],1).slice(0,7)
  });
  return {...data,...surrounding(schedules,r.site,days,wanted)};
}
