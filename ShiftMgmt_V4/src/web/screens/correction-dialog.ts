import type { CorrectionDecision, CorrectionView } from "../../shared/domain/performance-correction";
import type { PerformanceOverviewRow } from "../../shared/domain/performance-file";
import { WorkforceDialog } from "./workforce-dialog";
import { guideButton } from "./workflow-guide";

function el<K extends keyof HTMLElementTagNameMap>(tag:K,text="",cls="") {
  const node=document.createElement(tag);
  node.textContent=text;
  if(cls)node.className=cls;
  return node;
}

export class CorrectionDialog {
  private modal=new WorkforceDialog();
  close(){this.modal.close();}
  async open(row:PerformanceOverviewRow,allowed:boolean,readAgain:()=>void,onChanged:(pending:boolean)=>void) {
    const box=el("section","","close-check close-tool-page");
    const message=el("p","요청 이력을 확인하고 있습니다.","close-check-summary");
    message.setAttribute("role","status");
    const body=el("div");
    box.append(el("strong",row.entry.siteName+" · "+row.sourceFileName),message,body);
    this.modal.open({id:"perf-correction",title:"회신 수정 요청 및 이력",width:"830px",content:box,
      buttons:[{id:"close-correction",label:"닫기",onClick:()=>this.close()}]});
    const token=this.modal.captureToken();
    const active=()=>this.modal.isCurrent(token);
    const render=(data:CorrectionView,notice?:string)=>{
      body.replaceChildren();
      message.textContent=notice??(data.revised?"확인한 뒤 회신이 다시 바뀌었습니다. 마지막 확인본과 비교한 후 재확인해야 승인할 수 있습니다.":data.active?data.changes.length?"수정된 행이 있습니다. 요청한 내용이 맞는지 비교한 뒤 확인하세요.":"수정본을 기다리고 있습니다. 같은 근무지와 근무월의 수정본을 넣고 다시 읽어 주세요.":
        data.requestable?"이 회신 전체에 수정 요청을 기록합니다. 이력이 남으며 요청을 처리하기 전에는 승인할 수 없습니다.":"승인 완료 자료는 이력만 확인할 수 있습니다.");
      if(data.active) body.append(el("p",(data.revised?"지난 확인 사유 · ":"요청 사유 · ")+data.active.note));
      if(data.changes.length){
        const wrap=el("div","","close-tool-table"),table=el("table");
        const header=table.createTHead().insertRow();
        header.append(el("th",data.revised?"마지막 확인본":"요청 당시"),el("th","다시 읽은 회신"),el("th","예상 수당 차이"));
        const changes=table.createTBody();
        for (const change of data.changes) {
          const tr=changes.insertRow();
          const money=(n?:number)=>n===undefined?"산출 불가":n.toLocaleString("ko-KR")+"원";
          tr.insertCell().append(el("p",change.before),el("strong",change.before==="새 행"?"—":money(change.beforeAmount)));
          tr.insertCell().append(el("p",change.after),el("strong",change.after==="행 삭제"?"—":money(change.afterAmount)));
          const before=change.before==="새 행"?0:change.beforeAmount,after=change.after==="행 삭제"?0:change.afterAmount;
          tr.insertCell().textContent=before===undefined || after===undefined?"확인 필요":(after>before?"+":"")+money(after-before);
        }
        wrap.append(table);body.append(el("p","수당은 각 시점의 근무일 시급과 요율로 계산한 예상액입니다. 시급이나 계산 근거가 없으면 ‘산출 불가’로 표시합니다."),wrap);
      }
      const input=el("textarea");
      input.rows=2;input.maxLength=500;
      input.setAttribute("aria-label",data.active?"확인 또는 취소 사유":"수정 요청 사유");
      input.placeholder=data.active?"확인하거나 요청을 취소하는 이유를 적어 주세요.":"예) "+row.entry.sourceRowNumber+"행에서 연장근무 종료 시각을 확인해 주세요.";
      const actions=el("div","","close-check-controls");
      const submit=async(action:CorrectionDecision["action"])=>{
        const note=input.value.trim();
        if(!note){message.textContent="처리 사유를 입력한 뒤 다시 눌러 주세요.";input.focus();return;}
        this.modal.setProcessing(true,"처리 이력을 저장하고 있습니다.");
        input.disabled=true;
        try {
          const result=await window.appBridge!.recordCorrection({action,note,fileId:data.fileId,fingerprint:data.fingerprint});
          if (!active())return;
          this.modal.setProcessing(false);
          if(!result.ok){message.textContent=result.message;return;}
          onChanged(!!result.data.active);
          render(result.data,action==="request"?"수정 요청을 기록했습니다. 사유를 현장에 전달하고 수정한 회신을 받으면 다시 읽어 주세요.":
            action==="accept"?"변경 내용을 확인했습니다. 창을 닫고 실적을 검토한 후 승인하세요.":"요청을 취소했습니다. 원본과 승인 내역은 그대로입니다.");
        }catch{if(active())message.textContent="처리하지 못했습니다. 창을 닫고 다시 조회하세요.";}
        finally{if(active()){input.disabled=false;this.modal.setProcessing(false);}}
      };
      if(data.requestable||data.active) {
        body.append(el("p","기록은 이 프로그램에만 남습니다. 현장에 자동 전송되지 않으며 기존 승인·수당 금액도 바뀌지 않습니다."),input,actions);
        input.disabled=!allowed;
        if(!allowed)body.append(el("p","기록은 검토자나 관리자에게 요청하세요."));
        const primary=guideButton(data.revised?"변경 내용 재확인":data.active?"수정본 확인 기록":"수정 요청 기록",()=>void submit(data.active?"accept":"request"));
        primary.classList.add("close-action");
        primary.disabled=!allowed||!data.requestable||!!data.active&&!data.changes.length;
        actions.append(primary);
        if(data.active) {
          const cancel=guideButton("사유를 남기고 요청 취소",()=>void submit("cancel"));cancel.disabled=!allowed;
          if(!data.revised) actions.append(cancel);
          actions.append(guideButton("수정본 다시 읽기",()=>{this.close();readAgain();}));
        }
      }
      const history=el("details");history.open=true;
      history.append(el("summary","처리 이력 "+data.events.length+"건"));
      for (const event of data.events) {
        const label=({request:"수정 요청",accept:"수정본 확인",cancel:"요청 취소"})[event.action];
        history.append(el("p",new Date(event.at).toLocaleString("ko-KR",{timeZone:"Asia/Seoul"})+" · "+event.by+" · "+label+" · "+event.file+" — "+event.note));
      }
      body.append(history);
    };
    try{
      const result=await window.appBridge!.getCorrectionStatus(row.fileId);
      if (!active())return;
      if(result.ok)render(result.data);else message.textContent=result.message;
    }catch{if(active())message.textContent="실적 관리에서 조회한 뒤 다시 열어 주세요.";}
  }
}
