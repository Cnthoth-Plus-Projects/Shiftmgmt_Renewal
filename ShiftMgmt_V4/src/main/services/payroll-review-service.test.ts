import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import { comparePayroll as reconcile, type PayrollAmount } from "../../shared/domain/payroll-review";
import type { AllowanceProposalApprovalRecord } from "../../shared/domain/allowance-workflow";
import { readPayroll, payrollOutput, payrollReview } from "./payroll-review-service";
const date="2026-11-25";
function approval():AllowanceProposalApprovalRecord {
  const rows=[{workDate:"2026-10-11",totalAllowanceAmount:50000},{workDate:"2026-11-12",earlyPayoutDate:date,totalAllowanceAmount:20000},
    {workDate:"2026-10-29",supplemental:true,totalAllowanceAmount:30000}].map((r,i)=>({...r,calculationId:"c"+i,employeeName:"홍나리",employeeCode:"001",siteName:"본사"}));
  const totals={calculationCount:3,totalAllowanceAmount:100000,regularTotalAllowanceAmount:80000,earlyPayoutTotalAllowanceAmount:20000};
  return {id:"p1",calculationIds:["c0","c1","c2"],...totals,previewSnapshot:{rows,...totals,payoutDate:date}} as AllowanceProposalApprovalRecord;
}
function originals(a:AllowanceProposalApprovalRecord) {
  return a.previewSnapshot.rows.map(r=>({...r,id:r.calculationId,status:"proposal-approved",snapshot:{totalAllowanceAmount:r.totalAllowanceAmount}} as AllowanceCalculationResultRecord));
}
const comparePayroll = (day:string,records:AllowanceProposalApprovalRecord[],payments:PayrollAmount[]) =>
  reconcile(day,records,payments,records.length?originals(records[0]):[]);
const pay=(amount=100000):PayrollAmount=>({code:"001",amount,date,row:2});
async function file(values:unknown[][]) {
  const book=new ExcelJS.Workbook();const ws=book.addWorksheet("급여");ws.addRows(values);
  return Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
}
describe("급여 지급 대조",()=>{
  it("급여와 품의가 같아도 원본 금액이 다르면 두 단계 차액과 사유를 출력한다",async()=>{
    const a=approval(),source=originals(a);
    source[0].snapshot.totalAllowanceAmount+=5000;
    const report=reconcile(date,[a],[pay()],source);
    expect(report.lines[0]).toMatchObject({calculated:105000,proposalDifference:-5000,difference:0,status:"산출 확인"});
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(Buffer.from(await payrollOutput(report,"xlsx"),"base64"));
    const row=book.worksheets[0].getRow(2);
    expect(row.getCell(14).value).toBe(105000);
    expect(row.getCell(15).value).toBe(-5000);
    expect(row.getCell(16).value).toContain("금액");
    source[1].snapshot.totalAllowanceAmount-=5000;
    expect(reconcile(date,[a],[pay()],source).lines[0].status).toContain("산출 확인");
    expect(reconcile(date,[a],[pay()],[]).lines[0].calculated).toBeNull();
  });
  it("사번·지급일 변경, 고립된 산출 및 미결재 내역을 일치로 처리하지 않는다",()=>{
    const a=approval(),source=originals(a);
    source[0].employeeCode="OTHER";
    expect(reconcile(date,[a],[pay()],source).lines.every(l=>l.status!=="일치")).toBe(true);
    source[1].earlyPayoutDate="2026-11-24";
    expect(reconcile("2026-11-24",[a],[],source).lines[0].status).toContain("산출 확인");
    expect(reconcile(date,[],[],source).lines[0].status).toContain("품의 없음");
    const other=originals(a);other[0].status="pending";
    expect(reconcile(date,[a],[pay()],other).lines[0].status).toContain("산출 확인");
  });
  it("두 근무월의 같은 급여일을 한 사번으로 모아 조기·정규·추가 정산 및 합계와 전체 출력값 대조",async()=>{
    const a=approval(),before=JSON.stringify(a);
    const x=await file([["사번","급여일","수당액","구분"],["001",date,"50,000","정규"],["001",new Date(date),20000,"조기"],["001",date,30000,"추가정산"],["123","2026/12/25",100,""]]);
    const r=comparePayroll(date,[a],await readPayroll(x));
    expect(r).toMatchObject({expected:100000,actual:100000,excluded:1,lines:[{code:"001",status:"일치",amounts:{"정규":50000,"조기":20000,"추가 정산":30000},difference:0}]});
    expect(r.lines[0].sources).toHaveLength(2);
    const b=new ExcelJS.Workbook();await b.xlsx.load(Uint8Array.from(Buffer.from(await payrollOutput(r,"xlsx"),"base64")).buffer);
    expect(b.worksheets[0].getCell("B2").value).toBe("001");
    expect(b.worksheets[0].getRow(3).getCell(7).value).toBe(100000);
    expect(JSON.stringify(a)).toBe(before);
  });
  it("예시 양식 왕복, 합계만 적은 행과 구분 불일치 구분",async()=>{
    const example=await payrollReview({format:"sample",date});
    expect(await readPayroll(example.download!)).toHaveLength(2);
    expect(comparePayroll(date,[approval()],[pay()]).lines[0].status).toBe("일치");
    expect(comparePayroll(date,[approval()],[{...pay(),kind:"정규"}]).lines[0].status).toBe("지급 구분 확인");
  });
  it("급여 누락·품의 없음·이름 불일치 및 반영액 차이",()=>{
    expect(comparePayroll(date,[approval()],[{...pay(),code:"1"}]).lines.map(l=>l.status).sort()).toEqual(["급여 누락","품의 없음"].sort());
    expect(comparePayroll(date,[approval()],[pay(99000)]).lines[0]).toMatchObject({difference:-1000,status:"부족"});
    expect(comparePayroll(date,[approval()],[pay(110000)]).lines[0].status).toBe("초과");
    expect(comparePayroll(date,[approval()],[{...pay(),name:"다른 이름"}]).lines[0].status).toBe("이름 확인");
  });
  it("중복 지급행·중복 품의·다른 지급일·상이한 원본 합계는 거절",()=>{
    expect(()=>comparePayroll(date,[approval()],[pay(),{...pay(),row:4}])).toThrow("2, 4행");
    expect(()=>comparePayroll(date,[approval(),approval()],[pay()])).toThrow("두 번");
    expect(()=>comparePayroll(date,[],[{...pay(),date:"2026-12-25"}])).toThrow("지급일");
    expect(()=>comparePayroll(date,[{...approval(),totalAllowanceAmount:9}],[pay()])).toThrow("일치하지");
  });
  it.each([["",date,1],["A","2026-02-30",1],["B",date,""],["C",date,"4,56"],["D",date,{formula:"A3",result:2}]])("엑셀 오류 행 번호를 보여 주고 중단 (%s)",async(code,day,amount)=>{
    await expect(readPayroll(await file([["사번","지급일","수당액"],[code,day,amount]]))).rejects.toThrow("2행");
  });
  it("불완전하거나 복수로 해석되는 파일은 부분 합산하지 않음",async()=>{
    await expect(readPayroll("비정상")).rejects.toThrow();
    await expect(readPayroll(await file([["사번","지급일","수당액","지급액"]]))).rejects.toThrow("1행");
  });
});
