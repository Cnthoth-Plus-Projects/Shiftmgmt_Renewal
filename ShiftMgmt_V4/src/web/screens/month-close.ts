import type { MonthCloseSite, MonthCloseCheck, CloseIssue } from "../../shared/domain/month-close";
import { getSeoulMonthContext } from "./home-model";
import { WorkforceDialog } from "./workforce-dialog";
import { guideButton, type OpenWorkflow, type WorkflowTarget } from "./workflow-guide";

const labels = {schedule: "근무표 확인", performance: "실적 확인", review: "수당 확인",
  proposal: "품의 대상 보기", documents: "문서 이력 보기"};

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
    case "performance": return {menu:"performance-intake",month,siteName,status:issue.status};
    case "review": return {menu:"allowance-calc",month,siteName,status:issue.status ?? "all"};
    case "proposal": return {menu:"allowance-calc",month,siteName,status:"approved"};
    case "documents": return {menu:"proposal-export",month};
  }
}

export class MonthCloseDialog {
  private modal = new WorkforceDialog();
  close() { this.modal.close(); }

  open(selected: string | undefined, navigate: OpenWorkflow, expired?: () => void) {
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
    controls.append(label,month,retry,filter);
    const summary = node("div");
    summary.setAttribute("role","status");
    const list = node("div","","close-check-list");
    const hint = node("p","접수된 자료와 출력 경로를 확인합니다. 승인이나 마감은 자동으로 처리되지 않습니다. 조치 후 다시 점검하세요.","close-check-hint");
    content.append(controls,summary,list,hint);
    this.modal.open({id:"month-close",title:"월 마감 점검",width:"1040px",content,initialFocusSelector:"#close-month",
      buttons:[{id:"close-dismiss",label:"닫기",variant:"secondary",onClick:()=>this.close()}]});
    const token = this.modal.captureToken();
    let snapshot: MonthCloseCheck | undefined;
    let generation = 0;
    const step = (item:CloseIssue, site?:MonthCloseSite) => {
      const row = node("div","","close-check-step");
      const text = node("div");
      text.append(node("strong",item.label),node("p",item.guide));
      const button = item.status === "rejected" ? "반려 내역 보기" : item.status === "pending"
        ? item.action === "review" ? "검토 대기 보기" : "승인 대기 보기" : labels[item.action];
      const go = guideButton(button, () => {
        const target = destination(item,month.value,site);
        this.close();
        navigate(target);
      });
      row.append(text,go);
      return row;
    };
    const render = () => {
      if (!snapshot) return;
      const {sites, notices} = snapshot;
      const remaining = sites.filter(site => site.issues.length > 0);
      const total = sites.reduce((sum,site) => sum + site.amount,0);
      const finalized = sites.reduce((sum,site) => sum + site.finalizedAmount,0);
      const ready = sites.length > 0 && !remaining.length && !notices.length;
      const title = !sites.length && !notices.length ? "점검할 자료가 없습니다" : ready ? "확인할 항목이 없습니다"
        : [remaining.length ? "근무지 " + remaining.length + "곳 확인 필요" : "",
          notices.length ? "별도 확인 " + notices.length + "건" : ""].filter(Boolean).join(" · ");
      const stats = node("div","", "close-check-summary" + (ready ? " is-clear" : ""));
      stats.append(node("strong", title),node("span","전체 " + sites.length + "곳"),
        node("span","수당 산출 " + total.toLocaleString("ko-KR") + "원"),
        node("span","결재 확인 " + finalized.toLocaleString("ko-KR") + "원"));
      summary.replaceChildren(stats);
      list.replaceChildren();
      for (const item of notices) list.append(step(item));
      const visible = only.checked ? remaining : sites;
      if (!visible.length && !notices.length) {
        list.append(node("p", !sites.length ? "근무월을 확인하세요. 회신을 새로 넣었다면 실적 관리에서 먼저 조회하세요." :
          "모든 근무지를 확인했습니다. ‘확인할 근무지만’을 해제하면 전체 내역을 볼 수 있습니다.","close-check-hint"));
      }
      for (const [index,site] of visible.entries()) {
        const card = node("details","","close-check-site");
        card.open = index === 0 && !!site.issues.length;
        const top = node("summary");
        const badge = node("span",site.issues.length ? site.issues[0].label + (site.issues.length > 1 ? " 외 " + (site.issues.length-1) + "건" : "") :
          site.approved ? "확인 완료" : "지급 대상 없음",site.issues.length ? "needs-check" : "checked");
        top.append(node("strong",site.name),node("span","승인 " + site.approved + "건 · " + site.amount.toLocaleString("ko-KR") + "원"),badge);
        const state = node("div","","close-check-state");
        state.append(...[site.published ? "배포됨" : site.exported ? "엑셀 출력됨" : site.scheduled ? "근무표 생성됨" : "근무표 없음",
          site.returned ? "회신 확인" : "회신 미확인", "승인 " + site.approved + "건",
          "품의 결재 " + site.finalized + "건", "문서 확인 " + site.documented + "건"].map(text => node("span",text)));
        card.append(top,state,...site.issues.map(item => step(item,site)));
        list.append(card);
      }
      list.scrollTop = 0;
    };
    const load = async () => {
      const request = ++generation;
      snapshot = undefined;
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
