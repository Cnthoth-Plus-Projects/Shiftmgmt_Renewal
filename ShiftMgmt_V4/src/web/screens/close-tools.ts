import type { HistoricalIssue } from "../../shared/domain/month-close";
import type { PayrollInput, PayrollReview } from "../../shared/domain/payroll-review";
import { regularPayday } from "../../shared/domain/allowance-payout";
import { guideButton, type CloseToolState, type WorkflowTarget } from "./workflow-guide";

type Follow = (target:WorkflowTarget,state:CloseToolState)=>void;
function el<K extends keyof HTMLElementTagNameMap>(tag:K,text="",cls="") {
  const node=document.createElement(tag);
  node.textContent=text;
  if (cls) node.className=cls;
  return node;
}
function search(placeholder:string,filter:()=>void) {
  const field=el("input");
  field.type="search"; field.placeholder=placeholder; field.setAttribute("aria-label",placeholder);
  field.oninput=filter;
  return field;
}
function action(label:string,run:()=>void) {
  const b=guideButton(label,run);
  b.classList.add("close-action");
  return b;
}
function download(name:string,bytes:string) {
  const a=el("a");
  const data=Uint8Array.from(atob(bytes),c=>c.charCodeAt(0));
  a.href=URL.createObjectURL(new Blob([data],{type:name.endsWith(".pdf")?"application/pdf":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}));
  a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
const money=(n:number)=>n.toLocaleString("ko-KR")+"원";
function encode(file:File):Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(",")[1]);
    reader.onerror=()=>reject(new Error("선택한 파일을 열 수 없습니다. 파일을 닫고 다시 선택하세요."));
    reader.readAsDataURL(file);
  });
}

export function mountPayroll(panel:HTMLElement,month:string,navigate:Follow,expired:()=>void,saved?:Extract<CloseToolState,{tool:"payroll"}>) {
  const controls=el("div","","close-check-controls"),message=el("p","","close-check-summary");
  message.setAttribute("role","status");
  const date=el("input");date.type="date";date.value=regularPayday(month+"-01");date.id="payroll-date";
  const label=el("label","1. 지급일");label.append(date);
  const file=el("input");file.type="file";file.accept=".xlsx";file.id="payroll-file";file.setAttribute("aria-label","급여 엑셀 선택");
  const sample=guideButton("예시 양식 받기",()=>void run("sample"));
  const compare=action("2. 급여 대조하기",()=>void run("review"));
  const result=el("div");
  let review:PayrollReview|undefined;
  let busy=false;
  const reset=()=>{
    review=undefined;result.replaceChildren();
    message.textContent="급여명세서의 총액 대신 교대근무 수당만 입력하세요. 실제 송금 여부는 급여 담당자에게 확인하세요.";
  };
  date.onchange=reset;file.onchange=reset;reset();
  controls.append(label,file,compare,sample);
  panel.append(el("h3","급여 지급 대조"),el("p","예시 두 행을 지우고 사번·지급일·수당액을 채우세요. 사번은 텍스트로, 수당액은 원 단위로 입력합니다. 정규·조기·추가 정산을 나눌 때만 지급 구분을 적으세요. 한 시트, 720KB 이하 .xlsx 파일을 사용하세요."),controls,message,result);
  if (saved) {
    date.value=saved.date;
    const files=new DataTransfer();files.items.add(saved.file);file.files=files.files;
    void run("review");
  }
  async function run(format:PayrollInput["format"]) {
    if (busy) return;
    if (format==="review") reset();
    busy=true;
    const buttons=Array.from(panel.querySelectorAll<HTMLButtonElement>("button"));
    buttons.forEach(b=>b.disabled=true);file.disabled=true;date.disabled=true;
    message.textContent="자료를 확인하고 있습니다…";
    try {
      if (!date.value) throw new Error("급여에 반영한 지급일을 선택하세요.");
      const chosen=file.files?.[0];
      if (format!=="sample" && (!chosen || !/\.xlsx$/i.test(chosen.name) || chosen.size>720000))
        throw new Error("720KB 이하의 급여 엑셀(.xlsx)을 선택하세요. 예시 양식에 해당 지급일 자료만 넣어도 됩니다.");
      const bytes=format!=="sample" && chosen?await encode(chosen):undefined;
      if (!panel.isConnected) return;
      const res=await window.appBridge!.payrollReview({date:date.value,format,file:bytes,fingerprint:review?.fingerprint});
      if (!panel.isConnected) return;
      if (!res.ok) {
        if (res.errorCode==="AUTH_SESSION_REQUIRED") return expired();
        if (format==="xlsx" || format==="pdf") reset();
        throw new Error(res.message);
      }
      if (format==="review") {
        review=res.data;
        display(review);saved=undefined;
      } else if (res.data.download) {
        download((format==="sample"?"급여입력예시":"급여대조")+"_"+date.value+"."+(format==="pdf"?"pdf":"xlsx"),res.data.download);
        message.textContent="내려받기를 시작했습니다. "+(format==="sample"?"예시 행은 모두 지우고 작성하세요.":"선택한 지급일의 전체 결과를 저장합니다.");
      }
    } catch (err) { message.textContent=err instanceof Error?err.message:"파일을 확인한 후 다시 대조하세요."; }
    finally { busy=false;buttons.forEach(b=>b.disabled=false);file.disabled=false;date.disabled=false; }
  }

  function display(data:PayrollReview) {
    const checks=data.lines.filter(l=>l.status!=="일치").length;
    message.textContent=data.lines.length+"명 중 "+checks+"명 확인 필요 · 다른 지급일 "+data.excluded+"행 제외";
    const bar=el("div","","close-check-controls");
    const q=search("사번 또는 이름",render),only=el("input");only.type="checkbox";
    const lbl=el("label","차이만 보기");lbl.prepend(only);only.onchange=render;
    const view=el("div","","close-tool-table"),table=el("table");
    const header=table.createTHead().insertRow(),body=table.createTBody();
    let sort=saved?.sort??-1,dir=saved?.dir??1;
    q.value=saved?.query??"";only.checked=saved?.only??false;
    const selectedFile=file.files![0];
    ["사번 · 이름","산출액","품의액","품의−산출","급여 반영","급여−품의","결과","근거 확인"].forEach((name,i)=>{
      const th=el("th");
      if (i===7) th.textContent=name;
      else th.append(guideButton(name,()=>{dir=sort===i?-dir:1;sort=i;render();}));
      header.append(th);
    });
    bar.append(q,lbl,guideButton("전체 엑셀",()=>void run("xlsx")),guideButton("전체 PDF",()=>void run("pdf")));
    view.append(table);
    result.replaceChildren(el("p","산출 합계 "+(data.calculated===null?"확인 필요":money(data.calculated))+"  ·  품의 합계 "+money(data.expected)+"  ·  급여 반영 "+money(data.actual)+"  ·  차액 "+money(data.actual-data.expected)+" (급여 − 품의)"),bar,view);
    function render() {
      body.replaceChildren();
      const filtered=data.lines.filter(l=>(!only.checked||l.status!=="일치")&&(l.code+" "+l.name).toLowerCase().includes(q.value.trim().toLowerCase()));
      const cells=(l:PayrollReview["lines"][number])=>[l.code+" "+l.name,l.calculated??"자료 없음",l.expected,l.proposalDifference??"확인 필요",l.actual??"미기재",l.difference,l.status];
      if (sort>=0) filtered.sort((a,b)=>{
        const left=cells(a)[sort],right=cells(b)[sort];
        if (typeof left==="number" && typeof right==="number") return dir*(left-right);
        return dir*String(left).localeCompare(String(right),"ko",{numeric:true});
      });
      for (const l of filtered) {
        const tr=body.insertRow();
        if (l.status!=="일치") tr.className="close-flag";
        for (const v of cells(l)) tr.insertCell().textContent=typeof v==="number"?v.toLocaleString("ko-KR"):v;
        const details=el("details");details.append(el("summary","상세"));
        details.append(el("p",l.rowNumbers.length?"엑셀 "+l.rowNumbers.join(", ")+"행 · "+l.breakdown:"급여 파일에서 이 사번을 찾지 못했습니다."));
        details.append(el("p","품의 내역 · 정규 "+money(l.amounts.정규)+" · 조기 "+money(l.amounts.조기)+" · 추가 정산 "+money(l.amounts["추가 정산"])));
        for(const warning of l.calculationWarnings) details.append(el("p",warning,"close-source-warning"));
        const follow=(target:WorkflowTarget)=>navigate(target,{tool:"payroll",date:data.date,file:selectedFile,
          query:q.value,only:only.checked,sort,dir,code:l.code,scroll:view.scrollTop});
        for (const source of l.sources) {
          const {site,month:worked,proposalId}=source;
          details.append(el("div",worked+" "+site),action("산출 확인",()=>follow({menu:"allowance-calc",month:worked,siteName:site,employeeCode:l.code,status:"all"})));
          if(proposalId) details.append(guideButton("품의서",()=>follow({menu:"proposal-export",month:worked,proposalId})));
          details.append(guideButton("실적 확인",()=>follow({menu:"performance-intake",approvedSource:true,month:worked,siteName:site,employeeCode:l.code})));
        }
        if (!l.sources.length) details.append(el("p","사번의 앞자리 0과 지급일, 미품의 수당을 확인하세요."));
        details.open=saved?.code===l.code;
        tr.insertCell().append(details);
      }
      if (!filtered.length) {const td=body.insertRow().insertCell();td.colSpan=8;td.textContent="조건에 맞는 내역이 없습니다. 검색어나 차이만 보기를 확인하세요.";}
    }
    render();
    if (saved) view.scrollTop=saved.scroll;
  }
}

export async function mountHistory(panel:HTMLElement,navigate:Follow,monthCheck:(issue:HistoricalIssue)=>void,expired:()=>void,saved?:Extract<CloseToolState,{tool:"history"}>) {
  const message=el("p","저장된 승인 이력을 확인하고 있습니다…","close-check-summary");
  message.setAttribute("role","status");
  panel.append(el("h3","전체 기간 실적 점검"),el("p","저장된 최신 승인 내역 기준입니다. 확인한 근무는 제외합니다. 표시된 항목만으로 과지급을 판단하거나 차감하지 마세요."),message);
  try {
    const res=await window.appBridge!.historicalReview();
    if (!panel.isConnected) return;
    if (!res.ok) {
      if (res.errorCode==="AUTH_SESSION_REQUIRED") return expired();
      throw new Error();
    }
    const {issues,reviewed,months}=res.data;
    const bar=el("div","","close-check-controls");
    const kind=el("select"); kind.setAttribute("aria-label","점검 항목");
    kind.add(new Option("전체 항목",""));
    for (const label of new Set(issues.map(i=>i.label))) kind.add(new Option(label,label));
    const query=search("근무월 · 근무지 · 사번 · 이름",render);
    const list=el("div","","close-check-list");
    if (saved) {kind.value=saved.kind;query.value=saved.query;}
    kind.onchange=render;
    bar.append(kind,query);panel.append(bar,list);
    function render() {
      const rows=issues.filter(i=>(!kind.value||kind.value===i.label)&&[i.date,i.site,i.code,i.name,i.file].join(" ").toLowerCase().includes(query.value.trim().toLowerCase()));
      message.textContent=months+"개월 · 승인 "+reviewed.toLocaleString("ko-KR")+"건 · 전체 확인 항목 "+issues.length+"건 중 "+rows.length+"건 표시";
      list.replaceChildren();
      if (!rows.length) list.append(el("p",issues.length?"일치하는 항목이 없습니다. 조건을 지워 보세요.":reviewed?"현재 기준에서 추가 확인할 항목이 없습니다.":"승인 자료가 없습니다. 실적 관리에서 근무월을 조회하세요."));
      const groups=new Map<string,HTMLDetailsElement>();
      for (const item of rows) {
        const month=item.date.slice(0,7);
        if (!groups.has(month)) {
          const block=el("details","","close-check-site"); block.dataset.month=month;block.open=saved?saved.expanded.includes(month):groups.size===0;
          block.append(el("summary",month+" · "+rows.filter(r=>r.date.startsWith(month)).length+"건"));
          groups.set(month,block);list.append(block);
        }
        const row=el("div","","close-check-step"),text=el("div");
        text.append(el("strong",item.label+" · "+item.date+" "+item.site+" "+item.name+" ("+item.code+")"),
          el("p",item.guide),el("small",item.file+(item.row?" · "+item.row+"행":"")));
        row.append(text,item.key?action("근무 비교",()=>monthCheck(item)):guideButton("실적 확인",()=>navigate({menu:"performance-intake",approvedSource:true,month,siteName:item.site||undefined,employeeCode:item.code},
          {tool:"history",kind:kind.value,query:query.value,scroll:list.scrollTop,
            expanded:Array.from(list.querySelectorAll<HTMLDetailsElement>("details[open]"),d=>d.dataset.month??"")})));
        groups.get(month)!.append(row);
      }
    }
    render();
    if (saved) {list.scrollTop=saved.scroll;saved=undefined;}
  } catch {message.textContent="점검하지 못했습니다. 월 마감 점검으로 돌아가 다시 열어 주세요.";}
}
