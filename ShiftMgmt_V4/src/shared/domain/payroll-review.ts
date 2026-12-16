import type { AllowanceCalculationResultRecord } from "./allowance-service";
import { payday, payoutKind, payoutDiscrepancy, validPayoutDate, validPreviewPayouts } from "./allowance-payout";
import type { AllowanceProposalApprovalRecord } from "./allowance-workflow";
import { isLegacyUnknownCode } from "./legacy-identity";

export const payKinds = ["정규", "조기", "추가 정산"] as const;
type Kind = typeof payKinds[number];
export interface PayrollInput {
  date: string;
  format: "sample" | "review" | "xlsx" | "pdf";
  file?: string;
  fingerprint?: string;
}
export interface PayrollAmount {
  code: string;
  date: string;
  amount: number;
  kind?: Kind;
  name?: string;
  row: number;
}
export interface PayrollLine {
  code: string;
  name: string;
  calculated: number | null;
  proposalDifference: number | null;
  calculationWarnings: string[];
  expected: number;
  amounts: Record<Kind, number>;
  actual: number | null;
  difference: number;
  status: string;
  sources: {proposalId:string; month:string; site:string}[];
  rowNumbers: number[];
  breakdown: string;
}
export interface PayrollReview {
  date: string;
  lines: PayrollLine[];
  calculated: number | null;
  expected: number;
  actual: number;
  excluded: number;
  fingerprint?: string;
  download?: string;
}
export function comparePayroll(date:string, approvals:AllowanceProposalApprovalRecord[], payments:PayrollAmount[],
  calculations:AllowanceCalculationResultRecord[]):PayrollReview {
  if (!validPayoutDate(date)) throw new Error("지급일을 다시 선택하세요.");
  const groups=new Map<string, {line:PayrollLine; names:Set<string>; paid:PayrollAmount[]}>();
  function group(code:string) {
    const key=code.trim().toUpperCase();
    if (!key) throw new Error("사번이 비어 있는 자료가 있습니다. 원본 사번을 확인하세요.");
    if (!groups.has(key)) groups.set(key,{names:new Set(),paid:[],line:{
      code:key,name:"",calculated:0,proposalDifference:null,calculationWarnings:[],expected:0,amounts:{"정규":0,"조기":0,"추가 정산":0},
      actual:null,difference:0,status:"",sources:[],rowNumbers:[],breakdown:""
    }});
    return groups.get(key)!;
  }
  // Attribute calculated amounts by their own date and employee, never by an edited proposal.
  const saved=new Map(calculations.map(c=>[c.id,c]));
  if (saved.size!==calculations.length) throw new Error("같은 산출 내역이 중복됩니다. 월 마감 점검에서 확인하세요.");
  const linked=new Set<string>();
  const used=new Set<string>();
  function warn(line:PayrollLine,reason:string) {
    if (!line.calculationWarnings.includes(reason)) line.calculationWarnings.push(reason);
  }
  function original(c:AllowanceCalculationResultRecord) {
    const {line,names}=group(c.employeeCode);
    names.add(c.employeeName.trim());
    if (line.calculated!==null) line.calculated+=c.snapshot.totalAllowanceAmount;
    const month=c.workDate.slice(0,7);
    if (!line.sources.some(s=>s.month===month && s.site===c.siteName))
      line.sources.push({month,site:c.siteName,proposalId:""});
    return line;
  }
  for (const proposal of approvals) {
    const preview=proposal.previewSnapshot;
    if (!preview?.rows?.length || preview.rows.some(r=>!validPayoutDate(r.workDate))) {
      throw new Error("개인별 내역이 없는 과거 품의가 있습니다. 품의 이력의 근무일과 지급 내역을 확인하세요.");
    }
    const rows=preview.rows.filter(row=>payday(row)===date);
    const whole=proposal.calculationIds.flatMap(id=>saved.get(id)??[]);
    if (!rows.length && preview.payoutDate!==date && !whole.some(c=>payday(c)===date)) continue;
    const ids=new Set(proposal.calculationIds);
    if (!validPreviewPayouts(preview) || preview.totalAllowanceAmount!==proposal.totalAllowanceAmount ||
        ids.size!==preview.rows.length || ids.size!==proposal.calculationCount ||
        preview.rows.some(r=>!ids.has(r.calculationId)) || new Set(preview.rows.map(r=>r.calculationId)).size!==ids.size)
      throw new Error("결재 당시 금액과 상세 자료가 일치하지 않습니다. 월 마감 점검에서 품의를 확인하세요.");
    const discrepancy=payoutDiscrepancy(proposal,whole);
    const splitMismatch=proposal.regularTotalAllowanceAmount!==preview.regularTotalAllowanceAmount ||
      proposal.earlyPayoutTotalAllowanceAmount!==preview.earlyPayoutTotalAllowanceAmount;
    for (const row of rows) {
      if (used.has(row.calculationId)) throw new Error("같은 수당이 두 번 품의됐습니다. 해당 지급일의 품의 이력을 확인하세요.");
      used.add(row.calculationId);
      const {line,names}=group(row.employeeCode);
      names.add(row.employeeName.trim());
      const source=saved.get(row.calculationId);
      if (!source) {
        line.calculated=null;
        warn(line,"연결된 산출 내역을 찾지 못했습니다.");
      } else if (source.employeeCode!==row.employeeCode || source.workDate!==row.workDate ||
        payday(source)!==date || source.snapshot.totalAllowanceAmount!==row.totalAllowanceAmount ||
        payoutKind(source)!==payoutKind(row) || source.siteName!==row.siteName || source.status!=="proposal-approved") {
        warn(line,discrepancy??"산출 내역의 근무지·지급 구분·결재 상태를 확인하세요.");
      }
      if (splitMismatch) warn(line,"품의의 정규·조기 합계가 개인별 내역과 다릅니다.");
      line.expected+=row.totalAllowanceAmount;
      line.amounts[payoutKind(row)]+=row.totalAllowanceAmount;
      const month=row.workDate.slice(0,7);
      if (!line.sources.some(s=>s.proposalId===proposal.id && s.site===row.siteName && s.month===month))
        line.sources.push({proposalId:proposal.id,month,site:row.siteName});
    }
    for (const c of whole) {
      if (linked.has(c.id)) throw new Error("같은 수당이 두 번 품의됐습니다. 해당 지급일의 품의 이력을 확인하세요.");
      linked.add(c.id);
      if (payday(c)!==date) continue;
      const line=original(c);
      if (!rows.some(r=>r.calculationId===c.id && r.employeeCode===c.employeeCode))
        warn(line,"산출과 품의의 사번 또는 지급일이 다릅니다.");
    }
  }
  for (const c of calculations) {
    if (!linked.has(c.id) && c.status==="proposal-approved" && payday(c)===date)
      warn(original(c),"산출 내역은 마감됐지만 연결된 품의가 없습니다.");
  }
  let excluded=0;
  for (const pay of payments) {
    if (pay.date!==date) {excluded++;continue;}
    const {line,names,paid}=group(pay.code);
    paid.push(pay);
    if (pay.name?.trim()) names.add(pay.name.trim());
    line.rowNumbers.push(pay.row);
  }
  if (payments.length && excluded===payments.length)
    throw new Error("선택한 지급일의 행이 없습니다. 엑셀의 지급일을 확인하거나 날짜를 변경하세요.");
  const lines:PayrollLine[]=[];
  for (const {line,names,paid} of groups.values()) {
    line.name=[...names].join(" / ");
    const detailed=paid.some(p=>p.kind);
    if (paid.length>1 && (paid.some(p=>!p.kind) || new Set(paid.map(p=>p.kind)).size!==paid.length))
      throw new Error(line.code+" 사번의 "+line.rowNumbers.join(", ")+"행이 중복됩니다. 지급일별 합계 한 행 또는 구분별 한 행으로 정리하세요.");
    line.actual=paid.length?paid.reduce((s,r)=>s+r.amount,0):null;
    line.difference=(line.actual??0)-line.expected;
    const discrepancy=detailed && payKinds.some(kind=>(paid.find(p=>p.kind===kind)?.amount??0)!==line.amounts[kind]);
    line.breakdown=paid.map(p=>(p.kind??"합계")+" "+p.amount.toLocaleString("ko-KR")+"원").join(" · ");
    line.status=!line.sources.length?"품의 없음":line.actual===null?"급여 누락":names.size>1?"이름 확인":
      isLegacyUnknownCode(line.code)?"임시 사번":line.difference<0?"부족":line.difference>0?"초과":discrepancy?"지급 구분 확인":"일치";
    line.proposalDifference=line.calculated===null?null:line.expected-line.calculated;
    if (line.proposalDifference && !line.calculationWarnings.length) warn(line,"산출액과 품의액이 다릅니다.");
    if (line.calculationWarnings.length) {
      const missing=!line.sources.some(s=>s.proposalId);
      line.status="산출 확인"+(missing?" · 품의 없음":line.status==="일치"?"":" · "+line.status);
    }
    lines.push(line);
  }
  lines.sort((a,b)=>Number(a.status==="일치")-Number(b.status==="일치") || a.code.localeCompare(b.code,"ko"));
  const expected=lines.reduce((s,l)=>s+l.expected,0), actual=lines.reduce((s,l)=>s+(l.actual??0),0);
  if (![expected,actual,actual-expected].every(Number.isSafeInteger)) throw new Error("합계가 원 단위 정수 범위를 벗어났습니다. 금액을 확인하세요.");
  const calculated=lines.some(l=>l.calculated===null)?null:lines.reduce((s,l)=>s+l.calculated!,0);
  if (calculated!==null && !Number.isSafeInteger(calculated)) throw new Error("산출 합계를 확인하세요.");
  return {date,lines,calculated,expected,actual,excluded};
}
