import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { comparePayroll, payKinds, type PayrollAmount, type PayrollInput, type PayrollReview } from "../../shared/domain/payroll-review";
import { validPayoutDate } from "../../shared/domain/allowance-payout";
import { escapeGuide } from "../../shared/domain/guide";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { listAllowanceProposalApprovalHistory } from "./allowance-proposal-approval-service";
import { renderHtmlToPdfBytes } from "./installed-chrome-pdf-service";

const text = (v: unknown) => String(v ?? "").trim();
const key = (v:unknown) => text(v).replace(/\s+/g,"");
const asDate = (v:unknown) => v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString().slice(0,10) :
  text(v).replace(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/,(_,y,m,d)=>y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0"));
const invalid = (line:number, reason:string):never => { throw new Error(line+"행 · "+reason); };

export async function readPayroll(file:string): Promise<PayrollAmount[]> {
  if (!file || typeof file!=="string" || file.length>960000 || !/^[\w+/]+=*$/.test(file))
    throw new Error("720KB 이하의 엑셀(.xlsx)을 선택하세요. 예시 양식에 해당 지급일의 값만 붙여 넣어도 됩니다.");
  const book=new ExcelJS.Workbook();
  try {
    const bytes=Buffer.from(file,"base64");
    const zip=await JSZip.loadAsync(bytes);
    const members=Object.values(zip.files);
    const size=members.reduce((sum,item)=>sum+(item.dir?0:Number((item as unknown as {_data:{uncompressedSize:number}})._data.uncompressedSize)),0);
    if (!zip.file("xl/workbook.xml") || members.length>300 || !Number.isSafeInteger(size) || size>16*1024*1024) throw new Error();
    await book.xlsx.load(Uint8Array.from(bytes).buffer);
  } catch { throw new Error("급여 파일을 읽지 못했습니다. 암호와 불필요한 시트를 제거하거나 예시 양식에 값을 붙여 넣어 주세요."); }
  const sheets=book.worksheets.filter(s=>s.actualRowCount>0);
  if (sheets.length!==1 || sheets[0].state!=="visible") throw new Error("대조할 자료만 보이는 시트 하나에 모아 주세요.");
  const sheet=sheets[0];
  if (sheet.rowCount>10001 || sheet.columnCount>100) throw new Error("한 파일에 1만 행과 100열까지 읽을 수 있습니다. 지급일별로 파일을 분리하세요.");
  const headers=new Map<string,number[]>();
  sheet.getRow(1).eachCell((cell,i)=>{const name=key(cell.value);headers.set(name,[...(headers.get(name)??[]),i]);});
  function col(required:boolean,...names:string[]) {
    const found=names.flatMap(name=>headers.get(name)??[]);
    if (found.length>1 || (required && !found.length)) invalid(1,names[0]+" 열을 하나만 넣어 주세요.");
    return found[0];
  }
  const code=col(true,"사번","직원번호"),date=col(true,"지급일","급여일"),amount=col(true,"수당액","수당금액","실제수당액","급여반영액","지급액"),
    name=col(false,"성명","이름"),kind=col(false,"지급구분","구분");
  const payments:PayrollAmount[]=[];
  sheet.eachRow((r,i)=>{
    if (i===1) return;
    const value=(index?:number)=>{
      if (!index) return undefined;
      const cell=r.getCell(index);
      if (cell.isMerged || cell.isHyperlink || cell.formula || (cell.value && typeof cell.value==="object" && !(cell.value instanceof Date)))
        invalid(i,"수식이나 병합 대신 ‘값 붙여넣기’로 입력하세요.");
      return cell.value;
    };
    const identity=value(code),raw=value(amount),day=asDate(value(date)),category=key(value(kind)),person=text(value(name));
    if (![text(identity),text(raw),day,category,person].some(Boolean)) {
      if (r.actualCellCount) invalid(i,"비어 있는 사번과 지급일을 확인하세요.");
      return;
    }
    if (!text(identity) || (typeof identity!=="string" && !Number.isSafeInteger(identity)) ||
        (typeof identity==="number" && (identity<0 || /^00/.test(r.getCell(code).numFmt??""))))
      invalid(i,"사번은 앞의 0을 포함해 텍스트로 입력하세요.");
    if (!validPayoutDate(day)) invalid(i,"지급일을 2026-11-25처럼 입력하세요.");
    if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text(raw)) || !Number.isSafeInteger(Number(text(raw).replace(/,/g,""))))
      invalid(i,"급여에 반영된 수당액을 원 단위 숫자로 입력하세요. 미지급은 0을 넣으세요.");
    const type=payKinds.find(k=>key(k)===category);
    if (category && !type) invalid(i,"지급 구분에 정규, 조기, 추가 정산 중 하나를 쓰거나 합계라면 비워 주세요.");
    payments.push({code:text(identity),amount:Number(text(raw).replace(/,/g,"")),date:day,kind:type,name:person,row:i});
  });
  if (!payments.length) throw new Error("입력된 급여 내역이 없습니다. 제목 아래에 사번, 지급일, 수당액을 입력하세요.");
  return payments;
}

export async function payrollOutput(review:PayrollReview, format:"sample"|"xlsx"|"pdf"):Promise<string> {
  const sample=format==="sample";
  const title="급여 대조 · "+review.date;
  const headers=sample?["사번","지급일","수당액","성명","지급 구분"]:
    ["지급일","사번","성명","정규","조기","추가 정산","품의 합계","급여 반영","급여−품의","결과","급여 원본 행","급여 구분 내역","근무월 · 근무지","산출액","품의−산출","산출 확인 사유"];
  const rows:(string|number)[][]=sample ? [["00123",review.date,120000,"예시직원","정규"],["00123",review.date,30000,"예시직원","조기"]] :
    review.lines.map(l=>[review.date,l.code,l.name,...payKinds.map(k=>l.amounts[k]),l.expected,l.actual??"미기재",l.difference,l.status,
      l.rowNumbers.join(", "),l.breakdown,l.sources.map(s=>s.month+" "+s.site).join(", "),l.calculated??"자료 없음",l.proposalDifference??"확인 필요",l.calculationWarnings.join(" ")]);
  if (!sample) rows.push(["합계","","",...payKinds.map(k=>review.lines.reduce((s,r)=>s+r.amounts[k],0)),review.expected,review.actual,
    review.actual-review.expected,"확인 "+review.lines.filter(l=>l.status!=="일치").length+"건","","다른 지급일 "+review.excluded+"행 제외","",review.calculated??"확인 필요",review.calculated===null?"확인 필요":review.expected-review.calculated,""]);
  if (format==="pdf") {
    const cells=(values:(string|number)[],tag:string)=>values.map(v=>"<"+tag+">"+escapeGuide(typeof v==="number"?v.toLocaleString("ko-KR"):v)+"</"+tag+">").join("");
    const html='<!doctype html><html lang="ko"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;"><style>'+
      '@page{size:A4 landscape;margin:9mm}body{font:10px "Malgun Gothic",sans-serif;color:#18304c}table{border-collapse:collapse;width:100%}th,td{border:1px solid #bdcddd;padding:5px 3px;text-align:right;word-break:break-word;max-width:106px}th,tbody:last-child{background:#e6f2ff}tr,tbody{break-inside:avoid}th{white-space:nowrap}</style></head><body><h2>'+
      title+'</h2><p>금액은 원 단위입니다. 품의 차액은 품의에서 산출액을 뺀 값이고, 급여 차액은 급여 반영액에서 품의를 뺀 값입니다.  제출한 자료 기준이며 실제 송금 여부는 별도로 확인하세요.</p><table><thead><tr>'+
      cells(["지급일","사번","성명","정규","조기","추가 정산","산출액","품의 합계","품의 차액","급여 반영","급여 차액","결과"],"th")+
      "</tr></thead>"+rows.map(r=>"<tbody><tr>"+cells([0,1,2,3,4,5,13,6,14,7,8,9].map(i=>r[i]),"td")+
        '</tr><tr><td colspan="12" style="text-align:left">'+escapeGuide([r[15],r[10]?"급여 원본 "+r[10]+"행":"",r[11],r[12]].filter(Boolean).join(" · "))+
        "</td></tr></tbody>").join("")+"</table></body></html>";
    return (await renderHtmlToPdfBytes(html)).toString("base64");
  }
  const book=new ExcelJS.Workbook();
  const sheet=book.addWorksheet(sample?"급여 입력":"급여 대조",{views:[{state:"frozen",ySplit:1}],pageSetup:{orientation:"landscape",fitToPage:true,fitToWidth:1,fitToHeight:0}});
  sheet.addRow(headers);
  sheet.addRows(rows);
  sheet.columns.forEach((c,i)=>{ c.width=sample?19:i>9?32:17; });
  sheet.getColumn(sample?1:2).numFmt="@";
  for (const i of sample?[3]:[4,5,6,7,8,9,14,15]) sheet.getColumn(i).numFmt="#,##0;[Red]-#,##0;0";
  sheet.getRow(1).font={bold:true,color:{argb:"FF123969"}};
  sheet.getRow(1).fill={type:"pattern",pattern:"solid",fgColor:{argb:"FFDDEEFF"}};
  if (!sample) {sheet.getColumn(16).width=50;sheet.getColumn(16).alignment={wrapText:true};sheet.getColumn(10).width=32;}
  if (sample) sheet.getCell("A1").note="예시 두 행을 지우고 사번을 텍스트로 붙여 넣으세요. 지급일별 합계 한 행이면 지급 구분은 비웁니다.";
  else sheet.lastRow!.font={bold:true};
  return Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
}

export async function payrollReview(input:PayrollInput):Promise<PayrollReview> {
  if (!input || typeof input.date!=="string" || !validPayoutDate(input.date) || !["sample","review","xlsx","pdf"].includes(input.format))
    throw new Error("지급일과 파일 형식을 다시 선택하세요.");
  if (input.format==="sample") {
    const empty=comparePayroll(input.date,[],[],[]);
    return {...empty,download:await payrollOutput(empty,"sample")};
  }
  const paid=await readPayroll(input.file??"");
  const review=comparePayroll(input.date,listAllowanceProposalApprovalHistory(),paid,listApprovedAllowanceCalculationResults());
  review.fingerprint=createHash("sha256").update(JSON.stringify(review)).digest("hex");
  if (input.format!=="review") {
    if (input.fingerprint!==review.fingerprint) throw new Error("대조한 뒤 자료가 변경되었습니다. 다시 대조하고 내려받으세요.");
    review.download=await payrollOutput(review,input.format);
  }
  return review;
}
