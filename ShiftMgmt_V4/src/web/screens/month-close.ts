import { payChangeDetail } from "./pay-change-detail";
import { closeStages, comparisonRule, payChangeLine, pendingPayLine } from "../../shared/domain/month-close-progress";
import { mountPayroll, mountHistory } from "./close-tools";
import type { CloseReturn, CloseToolState } from "./workflow-guide";
import { linkWorkSteps, showComparison } from "./work-comparison";
import type { MonthCloseSite, MonthCloseCheck, CloseIssue } from "../../shared/domain/month-close";
import { getSeoulMonthContext } from "./home-model";
import { WorkforceDialog } from "./workforce-dialog";
import { guideButton, type OpenWorkflow, type WorkflowTarget } from "./workflow-guide";
import { addCancellation, addConfirmationButton, confirmationLine } from "./work-confirmation";
import type { UserRole } from "../../shared/domain/model";
import { canPerformAction } from "../../shared/domain/authorization";

const labels = {schedule: "근무표 확인", performance: "실적 확인", review: "수당 확인",
  proposal: "품의 대상 보기", documents: "문서 이력 보기"};
const printLabels = {latest:"최신 재출력본",original:"결재 원본",previous:"이전 재출력본"};
const printDate = new Intl.DateTimeFormat("ko-KR", {
  timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"
});

function node<K extends keyof HTMLElementTagNameMap>(tag: K, value = "", className = "") {
  const el = document.createElement(tag);
  el.textContent = value;
  el.className = className;
  return el;
}
function destination(issue: CloseIssue, month: string, site?: MonthCloseSite): WorkflowTarget {
  const siteName = site?.name;
  switch (issue.action) {
    case "schedule": return {menu:"schedule-create",target:{siteId:site?.siteId ?? "",month,scheduleId:site?.scheduleId}};
    case "performance": return {menu:"performance-intake",month,siteName,status:issue.status,employeeCode:issue.employeeCode};
    case "review": return {menu:"allowance-calc",month,siteName,status:issue.status ?? "all",employeeCode:issue.employeeCode};
    case "proposal": return {menu:"allowance-calc",month,siteName,status:"approved"};
    case "documents": return {menu:"proposal-export",month,proposalId:issue.proposalId,
      reprintFormat:issue.outputFormat,fileNotice:issue.documentProblem ? issue.guide : undefined};
  }
}

export class MonthCloseDialog {
  private modal = new WorkforceDialog();
  close() { this.modal.close(); }

  open(selected: string | undefined, navigate: OpenWorkflow, expired?: () => void,role:UserRole="operator", resume?:CloseReturn) {
    const content = node("div", "", "close-check");
    const controls = node("div", "", "close-check-controls");
    const label = node("label", "근무월");
    const month = node("input");
    month.type = "month";
    month.id = "close-month";
    month.value = selected && /^\d{4}-\d{2}$/.test(selected) ? selected : getSeoulMonthContext().yearMonth;
    label.htmlFor = month.id;
    const retry = guideButton("다시 점검", () => void load());
    retry.id = "close-recheck";
    const filter = node("label");
    const only = node("input");
    only.type = "checkbox";
    only.id = "close-issues-only";
    filter.append(only, "확인할 근무지만");
    let historyOpen = false;
    const history = guideButton("확인 이력 보기",()=>{
      historyOpen = !historyOpen;
      render();
    });
    history.id="close-history";
    controls.append(label,month,retry,history,filter);
    const summary = node("div");
    summary.setAttribute("role","status");
    const feedback = node("p","","close-review-feedback");
    feedback.setAttribute("role","status");
    feedback.hidden = true;
    const list = node("div","","close-check-list");
    const hint = node("p","접수된 자료와 출력 경로를 확인합니다. 승인이나 마감은 자동으로 처리되지 않습니다. 조치 후 다시 점검하세요.","close-check-hint");
    const standard=node("div");
    only.checked=resume?.only??false;
    const tools=node("div","","close-tools");
    const pay=guideButton("급여 지급 대조",()=>openTool("payroll"));
    pay.id="close-payroll";pay.disabled=!canPerformAction(role,"allowance-approval");
    if (pay.disabled) pay.title="급여 대조는 검토자 또는 관리자만 사용할 수 있습니다.";
    const all=guideButton("전체 기간 실적 점검",()=>openTool("history"));
    all.id="close-all-history";
    const next=guideButton("다음 문제",()=>move(1));next.disabled=true;
    next.id="close-next";
    const progress=node("span","","close-progress");
    tools.append(progress,next,all,pay);
    standard.append(controls,tools,summary,feedback,list,hint);
    content.append(standard);
    let cursor=-1;
    const rows=()=>Array.from(list.querySelectorAll<HTMLElement>(".close-check-step[data-issue]"));
    const capture=(item?:HTMLElement):CloseReturn=>({
      month:month.value,scroll:list.scrollTop,only:only.checked,
      expanded:Array.from(list.querySelectorAll<HTMLDetailsElement>(".close-check-site[open]"),d=>d.dataset.site??""),
      issue:item?.dataset.issue,site:item?.closest<HTMLElement>(".close-check-site")?.dataset.site,
      index:item?rows().indexOf(item):0
    });
    const depart=(target:WorkflowTarget,row?:HTMLElement,tool?:CloseToolState)=>{
      const restore=capture(row);this.close();navigate(target,{...restore,tool});
    };
    const openTool=(tool:"payroll"|"history",saved?:CloseToolState)=>{
      const back=guideButton("← 월 마감 점검",()=>{
        page.remove();standard.hidden=false;(tool==="payroll"?pay:all).focus();
      });
      const page=node("section","","close-tool-page");
      page.append(back);standard.hidden=true;content.append(page);back.focus();
      const end=()=>{this.close();expired?.();};
      const follow=(target:WorkflowTarget,state:CloseToolState)=>depart(target,undefined,state);
      if (tool==="payroll") mountPayroll(page,month.value,follow,end,saved?.tool==="payroll"?saved:undefined);
      else void mountHistory(page,follow,item=>{
        this.close();
        const value=item.date.slice(0,7);
        this.open(value,navigate,expired,role,{month:value,only:true,scroll:0,expanded:[item.site],site:item.site,index:0,issue:item.key});
      },end,saved?.tool==="history"?saved:undefined);
    };
    const move=(offset:number)=>{
      const items=rows();if (!items.length) return;
      const focused=items.findIndex(r=>r.contains(document.activeElement));
      cursor=((focused>=0?focused:cursor)+offset+items.length)%items.length;
      const row=items[cursor];
      const parent=row.closest<HTMLDetailsElement>("details");if(parent)parent.open=true;
      for(const item of items) item.classList.toggle("close-current",item===row);
      row.querySelector<HTMLElement>("[data-work-toggle],button:not(:disabled)")?.focus({preventScroll:true});
      row.scrollIntoView({block:"nearest"});
    };
    this.modal.open({id:"month-close",title:"월 마감 점검",width:"1040px",content,initialFocusSelector:"#close-month",
      buttons:[{id:"close-dismiss",label:"닫기",variant:"secondary",onClick:()=>this.close()}]});
    const token = this.modal.captureToken();
    let snapshot: MonthCloseCheck | undefined;
    let generation = 0;
    const step = (item:CloseIssue, site?:MonthCloseSite) => {
      const row = node("div","","close-check-step");
      row.dataset.issue=item.reviewKey??JSON.stringify([site?.siteId??site?.name,item.action,item.employeeCode,item.proposalId,item.label,item.fileName,item.documentKind,item.outputFormat,item.guide]);
      row.addEventListener("focusin",()=>{cursor=rows().indexOf(row);});
      if (item.reviewKey) row.dataset.reviewKey = item.reviewKey;
      if (item.printRole) row.dataset.printRole = item.printRole;
      const text = node("div");
      text.append(node("strong",item.label),node("p",item.guide));
      const button = item.status === "rejected" ? "반려 내역 보기" : item.status === "pending"
        ? item.action === "review" ? "검토 대기 보기" : "승인 대기 보기" : labels[item.action];
      const go = guideButton(item.proposalId ? "해당 품의 열기" : button, () => {
        const target = destination(item,month.value,site);
        depart(target,row);
      });
      const problem = item.documentProblem;
      if (problem) {
        row.dataset.documentProblem=problem;
        const action = problem==="changed" ? "변경 확인 및 다시 출력" :
          problem==="damaged" || problem==="empty" ? "원본 보존 후 다시 출력" :
          problem==="missing" ? "다시 출력" : "결재 내역 확인";
        go.textContent="해당 품의 열기 · "+action;
      }
      if (item.steps?.length) {
        const panel = node("div","","close-check-help");
        if (item.reviewKey || item.comparison) row.dataset.workStep = "true";
        const steps = node("ol");
        if (item.action === "performance") steps.append(node("li","‘실적 확인’을 누르면 조건이 채워집니다. 화면에서 ‘조회’를 누르세요."));
        if (item.action === "review") steps.append(node("li","‘수당 확인’을 누르면 해당 월과 근무지, 사번으로 내역을 좁힙니다."));
        for (const step of item.steps) steps.append(node("li",step));
        panel.append(steps);
        const actions=node("div","","close-help-actions");
        const setting=item.folderSetting;
        if (setting) {
          const settings=guideButton("저장 폴더 설정",()=>{
            depart({menu:"operations",setting},row);
          });
          actions.append(settings);
          if (role!=="admin") {
            settings.disabled=true;
            actions.append(node("span","폴더 설정은 관리자에게 요청하세요."));
          }
        }
        actions.append(go);
        panel.append(actions);
        addConfirmationButton(panel,item,canPerformAction(role,"allowance-approval"),entry=>{
          if (!snapshot || !this.modal.isCurrent(token) || !entry.months.includes(month.value)) return;
          for (const group of snapshot.sites) group.issues=group.issues.filter(i=>i.reviewKey!==entry.key);
          (snapshot.reviewHistory??=[]).unshift(entry);
          render();
          history.focus();
        },month.value);
        panel.hidden = true;
        const toggle = guideButton("조치하기",() => {
          panel.hidden = !panel.hidden;
          if (!panel.hidden) showComparison(panel,item.comparison);
          toggle.textContent = panel.hidden ? "조치하기" : "안내 접기";
          toggle.setAttribute("aria-expanded",String(!panel.hidden));
        });
        toggle.setAttribute("aria-expanded","false");
        toggle.dataset.workToggle = "true";
        text.append(panel);
        row.append(text,toggle);
      } else row.append(text,go);
      return row;
    };
    const render = () => {
      if (!snapshot) return;
      feedback.hidden = true;
      const {sites, notices} = snapshot;
      const records=snapshot.reviewHistory??[];
      history.disabled=false;
      history.setAttribute("aria-pressed",String(historyOpen));
      history.textContent=historyOpen ? "점검 목록 보기" : "확인 이력 보기 · "+records.length+"건";
      only.disabled=historyOpen;
      next.disabled=true;progress.textContent="";cursor=-1;
      if (historyOpen) {
        const cancelledCount = records.filter(entry=>entry.cancelled).length;
        summary.replaceChildren(node("p",month.value+" 근무 및 지급 대상 확인 이력 · 총 "+records.length+
          "건 중 취소 "+cancelledCount+"건. 확인을 취소하거나 실적을 수정해도 이전 기록은 남습니다.","close-check-summary"));
        list.replaceChildren();
        if (!records.length) list.append(node("p","확인한 항목이 없습니다. 점검 목록에서 ‘이번 달 대상 없음’ 또는 근무시간 경고의 ‘조치하기’를 누르세요."));
        for (const entry of records) {
          const item=node("div","","close-check-step");
          const text=node("div");
          text.append(node("strong",confirmationLine(entry)),node("p",entry.label+" · "+entry.guide));
          if (entry.noPaymentCode && !entry.cancelled && !snapshot.confirmedNoPayment?.includes(entry.key))
            text.append(node("p","자료가 바뀌어 이 확인은 현재 점검에 적용되지 않습니다."));
          addCancellation(text,entry,canPerformAction(role,"allowance-approval"),saved=>{
            if (this.modal.isCurrent(token) && saved.months.includes(month.value)) void load(saved.key);
          },month.value);
          item.append(text);
          list.append(item);
        }
        list.scrollTop=0;
        return;
      }
      const remaining = sites.filter(site => site.issues.length > 0);
      const unresolved=sites.reduce((n,s)=>n+s.issues.length,notices.length);
      const absent=snapshot.missingPerformance ?? [];
      progress.textContent=[
        "근무지 "+(sites.length-remaining.length)+"/"+sites.length+"곳 점검 완료",
        unresolved || !absent.length ? "남은 문제 "+unresolved+"건" : "",
        absent.length ? "실적 미확인 "+absent.length+"명" : "",
        snapshot.confirmedNoPayment?.length ? "대상 없음 확인 "+snapshot.confirmedNoPayment.length+"명" : ""
      ].filter(Boolean).join(" · ");
      const total = sites.reduce((sum,site) => sum + site.amount,0);
      const finalized = sites.reduce((sum,site) => sum + site.finalizedAmount,0);
      const ready = sites.length > 0 && !remaining.length && !notices.length && !absent.length;
      const title = !sites.length && !notices.length && !absent.length ? "점검할 자료가 없습니다" : ready ? "확인할 항목이 없습니다"
        : [remaining.length ? "근무지 " + remaining.length + "곳 확인 필요" : "",
          notices.length ? "별도 확인 " + notices.length + "건" : "",
          absent.length ? "전월 품의자 중 실적 미확인 "+absent.length+"명" : ""].filter(Boolean).join(" · ");
      const stats = node("div","", "close-check-summary" + (ready ? " is-clear" : ""));
      stats.append(node("strong", title),node("span","전체 " + sites.length + "곳"),
        node("span","수당 산출 " + total.toLocaleString("ko-KR") + "원"),
        node("span","결재 확인 " + finalized.toLocaleString("ko-KR") + "원"));
      const outstandingAmount = sites.reduce((n,site)=>n+(site.outstanding?.amount??0),0);
      const excluded = sites.reduce((n,site)=>n+(site.outstanding?.unpriced??0)+(site.outstanding?.rejected??0),0);
      const unknown = sites.reduce((n,site)=>n+(site.outstanding?.unknown??0),0);
      stats.append(node("strong","미처리 "+(snapshot.outstandingPeople??0)+"명 · 미결 산출액 "+outstandingAmount.toLocaleString("ko-KR")+"원"),
        node("span","미산출·반려 "+excluded+"건은 금액 제외"+(unknown ? " · 사번 미확인 "+unknown+"건은 인원 제외":"")));
      summary.replaceChildren(stats);
      list.replaceChildren();
      if (absent.length) {
        const panel=node("details","","close-print-checks");
        panel.open=true;
        panel.append(node("summary","지난달에 품의했지만 이번 달 실적이 없는 직원 "+absent.length+"명"),
          node("p","전체 근무지에서 확인했습니다. ‘실적 확인’을 누르고 ‘조회’한 뒤 회신 엑셀과 비교하세요. 수당을 지급할 근무가 없었다면 ‘이번 달 대상 없음’을 누르세요. 확인 이력에서 취소할 수 있습니다."));
        for (const item of absent) {
          const row=node("div","","close-check-step");
          row.dataset.issue=JSON.stringify(["missing-performance",month.value,item.code]);
          row.addEventListener("focusin",()=>{cursor=rows().indexOf(row);});
          const description=node("div");
          if (item.recheck) description.append(node("strong","자료가 바뀌었습니다. 다시 확인해 주세요. "));
          description.append(node("span",item.name+" ("+item.code+") · "+item.previousMonth+" 품의 "+item.amount.toLocaleString("ko-KR")+"원"));
          row.append(description,guideButton("실적 확인",()=>{
              if (this.modal.isCurrent(token)) depart({menu:"performance-intake",month:month.value,employeeCode:item.code},row);
            }));
          if (item.reviewKey) {
            row.dataset.reviewKey=item.reviewKey;
            const atMonth=month.value;
            addConfirmationButton(row,{reviewKey:item.reviewKey},canPerformAction(role,"allowance-approval"),entry=>{
              if (!this.modal.isCurrent(token) || !snapshot || month.value!==atMonth || snapshot.month!==atMonth) return;
              const index=rows().indexOf(row);
              snapshot.missingPerformance=absent.filter(r=>r.reviewKey!==entry.key);
              (snapshot.confirmedNoPayment??=[]).push(entry.key);
              (snapshot.reviewHistory??=[]).unshift(entry);
              render();
              feedback.hidden=false;
              feedback.textContent=item.name+"님의 지급 대상 없음 확인을 저장했습니다. ‘확인 이력 보기’에서 취소할 수 있습니다.";
              if (rows().length) { cursor=Math.max(0,Math.min(index,rows().length-1)); move(0); }
              else history.focus();
            },atMonth,true);
          }
          panel.append(row);
        }
        list.append(panel);
      }
      for (const item of notices) list.append(step(item));
      const visible = only.checked ? remaining : sites;
      if (!visible.length && !notices.length && !absent.length) {
        list.append(node("p", !sites.length ? "근무월을 확인하세요. 회신을 새로 넣었다면 실적 관리에서 먼저 조회하세요." :
          "모든 근무지를 확인했습니다. ‘확인할 근무지만’을 해제하면 전체 내역을 볼 수 있습니다.","close-check-hint"));
      }
      for (const [index,site] of visible.entries()) {
        const card = node("details","","close-check-site");
        card.dataset.site=site.name;
        card.open = index === 0 && !!site.issues.length;
        const top = node("summary");
        const badge = node("span",site.issues.length ? site.issues[0].label + (site.issues.length > 1 ? " 외 " + (site.issues.length-1) + "건" : "") :
          site.approved ? "확인 완료" : "지급 대상 없음",site.issues.length ? "needs-check" : "checked");
        top.append(node("strong",site.name),node("span","승인 " + site.approved + "건 · " + site.amount.toLocaleString("ko-KR") + "원"),badge);
        const state = node("div","","close-check-state");
        const stages=closeStages(site);
        const open=site.outstanding;
        const track=node("div","","close-track");
        for (const stage of stages) {
          const cell=node("div","",stage.done?"is-done":"is-open");
          cell.append(node("strong",(stage.done?"✓ ":"○ ")+stage.name),node("span",stage.label));
          track.append(cell);
        }
        top.append(node("span",stages.filter(s=>s.done).length+"/4단계 · 미처리 "+(open?.people??0)+"명 · "+(open?.amount??0).toLocaleString("ko-KR")+"원","close-progress"));
        state.append(node("span","문서 확인 "+site.documented+"건"));
        if (open) state.append(node("span","미산출 "+open.unpriced+"건 · 반려 "+open.rejected+"건"+(open.unknown?" · 사번 미확인 "+open.unknown+"건":"")));
        card.append(top,track,state);
        if (site.reviewPending) state.append(node("span","잠정 집계 · 검토 대기 "+site.reviewPending+"건은 전월 비교에서 제외했습니다."));
        if (site.payChanges?.length) {
          const changes=node("details","","close-print-checks");
          changes.append(node("summary","지난달과 수당 차이가 큰 인원 "+site.payChanges.length+"명"),
            node("p","전체 근무지 합산 · "+comparisonRule));
          for (const change of site.payChanges) {
            const row=node("div","","close-check-step");
            const desc=node("div");
            desc.append(node("span",payChangeLine(change)));
            for (const item of change.pending ?? []) desc.append(node("p",pendingPayLine(item)+" · 비교 금액에서 제외"));
            desc.append(payChangeDetail(change,snapshot.payChangeDetails?.find(d=>d.code===change.code && d.month===change.month)));
            row.append(desc,guideButton("수당 내역 확인",()=>{
              if (!this.modal.isCurrent(token)) return;
              depart({menu:"allowance-calc",month:month.value,employeeCode:change.code,status:"all"},row);
            }));
            changes.append(row);
          }
          card.append(changes);
        }
        card.append(...site.issues.map(item => step(item,site)));
        for (const note of site.replacementNotes??[]) card.append(node("p",note,"close-replacement"));
        if (site.printChecks?.length) {
          const details = node("details","","close-print-checks");
          details.append(node("summary","원본과 재출력본 비교 · " + site.printChecks.length + "세트"));
          for (const print of site.printChecks) {
            const group = node("div","","close-print-set");
            group.dataset.copy = print.role;
            const date = Date.parse(print.printedAt);
            const when = Number.isFinite(date) ? printDate.format(date) : "출력 시각 미확인";
            group.append(node("strong",printLabels[print.role] + " · " + print.format + " · " + when),
              node("p",print.proposalName));
            if (!print.problems.length) group.append(node("p","품의서와 별첨 2개가 모두 출력 당시와 일치합니다.","print-matched"));
            for (const problem of print.problems) group.append(node("p",problem,"print-problem"));
            details.append(group);
          }
          card.append(details);
        }
        list.append(card);
      }
      linkWorkSteps(list);
      next.disabled=rows().length===0;
      list.scrollTop = 0;
    };
    const load = async (cancelledKey?: string) => {
      const request = ++generation;
      feedback.hidden = true;
      snapshot = undefined;next.disabled=true;progress.textContent="";pay.disabled=!month.value||!canPerformAction(role,"allowance-approval");
      historyOpen=false;
      history.disabled=true;
      history.textContent="확인 이력 보기";
      list.replaceChildren();
      only.disabled = true;
      retry.disabled = true;
      if (!month.value) {
        summary.textContent = "먼저 점검할 근무월을 선택하세요.";
        return;
      }
      summary.textContent = "근무지별 실적과 문서 파일을 확인하고 있습니다.";
      const current = () => this.modal.isCurrent(token) && request === generation;
      try {
        if (!window.appBridge) throw new Error();
        const result = await window.appBridge.getMonthCloseCheck(month.value);
        if (!current()) return;
        if (!result.ok && result.errorCode === "AUTH_SESSION_REQUIRED" && expired) {
          this.close();
          expired();
          return;
        }
        if (!result.ok || result.data.month !== month.value) throw new Error();
        snapshot = result.data;
        only.disabled = false;
        render();
        if (resume && resume.month===month.value) {
          const saved=resume;resume=undefined;
          for(const card of Array.from(list.querySelectorAll<HTMLDetailsElement>(".close-check-site")))
            card.open=saved.expanded.includes(card.dataset.site??"");
          list.scrollTop=saved.scroll;
          if (saved.tool && (saved.tool.tool!=="payroll" || !pay.disabled)) openTool(saved.tool.tool,saved.tool);
          const items=rows(), index=items.findIndex(r=>r.dataset.issue===saved.issue);
          if (index>=0) {
            cursor=index;move(0);
            if(items[index].dataset.reviewKey) items[index].querySelector<HTMLElement>("[data-work-toggle]")?.click();
          } else if (saved.issue) {
            feedback.textContent="이전 항목이 현재 점검 목록에 없습니다. "+(items.length?"다음 항목을 확인하세요.":"남은 문제가 없습니다.");
            feedback.hidden=false;
            const local=items.findIndex(r=>r.closest<HTMLElement>(".close-check-site")?.dataset.site===saved.site);
            cursor=local>=0?local:Math.min(saved.index,items.length-1);
            move(0);
          }
        }
        if (cancelledKey) {
          const restored = Array.from(list.querySelectorAll<HTMLElement>("[data-review-key]"))
            .find(row => row.dataset.reviewKey === cancelledKey);
          feedback.textContent = restored ? "확인을 취소했습니다. 아래 항목을 다시 확인하세요." :
            "확인을 취소했습니다. 이번 달에 다시 확인할 같은 항목은 없습니다.";
          feedback.hidden = false;
          const card = restored?.closest("details");
          if (card) card.open = true;
          if (restored) {
            restored.scrollIntoView({block:"nearest"});
            restored.querySelector("button")?.focus({preventScroll:true});
          } else history.focus();
        }
      } catch {
        if (current()) summary.textContent = "점검을 끝내지 못했습니다. 폴더와 연결 상태를 확인하고 ‘다시 점검’을 누르세요.";
      } finally {
        if (current()) retry.disabled = false;
      }
    };
    only.addEventListener("change",render);
    month.addEventListener("change",() => void load());
    void load();
  }
}
