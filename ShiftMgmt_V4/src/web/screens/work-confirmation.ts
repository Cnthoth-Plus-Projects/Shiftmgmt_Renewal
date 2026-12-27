import { linkWorkSteps, showComparison } from "./work-comparison";
import type { WorkCheck, WorkConfirmation } from "../../shared/domain/performance-file";
import { guideButton } from "./workflow-guide";

const seoul = new Intl.DateTimeFormat("ko-KR", {
  timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
});

// A second inspection must not read the old count while a confirmation is being saved.
async function saveWithCloseControlsPaused<T>(box:HTMLElement,send:()=>Promise<T>):Promise<T> {
  const panel=box.closest(".close-check");
  const controls=panel ? Array.from(panel.querySelectorAll<HTMLInputElement|HTMLButtonElement>("button:enabled, input:enabled")) : [];
  for (const control of controls) control.disabled=true;
  try { return await send(); }
  finally { for (const control of controls) control.disabled=false; }
}

export function confirmationLine(entry: WorkConfirmation) {
  return (entry.noPaymentCode ? "지급 대상 없음 확인 · " : "정상 근무 확인 · ") + entry.reviewer + " · " + seoul.format(new Date(entry.confirmedAt));
}

export function addCancellation(parent: HTMLElement, entry: WorkConfirmation, canReview: boolean,
  done: (entry: WorkConfirmation) => void, month = entry.months[0]) {
  if (entry.cancelled) {
    const line = document.createElement("p");
    line.className = "work-cancelled";
    line.textContent = "확인 취소 · " + entry.cancelled.reviewer + " · " + seoul.format(new Date(entry.cancelled.at));
    parent.append(line);
    return;
  }
  if (!canReview) return;
  const box = document.createElement("div");
  box.className = "work-confirmation work-cancel";
  const message = document.createElement("span");
  message.setAttribute("role","status");
  const begin = guideButton("확인 취소", () => {
    message.textContent = entry.noPaymentCode ? "확인을 취소할까요? 이번 달 실적이 없다면 점검 목록에 다시 표시됩니다." : "정상 근무 확인을 취소할까요? 같은 근무라면 경고가 다시 표시됩니다. 실적 승인과 지급액은 그대로입니다.";
    box.replaceChildren(message,back,save);
    back.focus();
  });
  const back = guideButton("돌아가기", () => {
    message.textContent = "";
    box.replaceChildren(begin);
    begin.focus();
  });
  const save = guideButton("확인 취소 확정", async () => {
    save.disabled = back.disabled = true;
    message.textContent = "취소 기록을 저장하고 있습니다.";
    try {
      if (!window.appBridge) throw new Error();
      const bridge=window.appBridge;
      const result = await saveWithCloseControlsPaused(box,()=>bridge.cancelWorkConfirmation({
        key:entry.key, month, confirmationId:entry.confirmationId ?? entry.confirmedAt
      }));
      if (!result.ok) {
        message.textContent = result.message;
        return;
      }
      box.replaceChildren(message);
      message.textContent = "확인을 취소했습니다.";
      done(result.data);
    } catch {
      message.textContent = "취소 결과를 확인하지 못했습니다. 다시 조회하고 확인 이력을 살펴보세요.";
    } finally { save.disabled = back.disabled = false; }
  });
  save.className += " work-cancel-save";
  box.append(begin);
  parent.append(box);
}

export function addConfirmationButton(parent:HTMLElement,check:Pick<WorkCheck,"reviewKey"|"reviewMonths">,
  canReview:boolean,done:(result:WorkConfirmation)=>void,selectedMonth?:string,noPayment=false) {
  const key = check.reviewKey;
  const month = selectedMonth || check.reviewMonths?.[0];
  if (!key || !month) return;
  const box = document.createElement("div");
  box.className = "work-confirmation";
  const message = document.createElement("span");
  message.setAttribute("role","status");
  const begin = guideButton(noPayment ? "이번 달 대상 없음" : "정상 근무로 확인",()=>{
    message.textContent = noPayment ? "회신을 살펴보고 이번 달 지급할 수당이 없음을 확인하셨나요? 확인 이력에서 취소할 수 있습니다. 실적과 금액은 바뀌지 않습니다." : "원본과 대조하셨나요? 확인자와 시각이 기록되며 실적·지급액은 바뀌지 않습니다.";
    box.replaceChildren(message,cancel,save);
    cancel.focus();
  });
  const cancel = guideButton("취소",()=>{
    message.textContent = "";
    box.replaceChildren(begin,message);
    begin.focus();
  });
  const save = guideButton("확인 기록 저장",async()=>{
    save.disabled = cancel.disabled = true;
    message.textContent = "현재 근무 기록과 대조하고 있습니다.";
    try {
      if (!window.appBridge) throw new Error();
      const bridge=window.appBridge;
      const result = await saveWithCloseControlsPaused(box,()=>bridge.confirmWorkWarning({month,key,...(noPayment ? {noPayment:true} : {})}));
      if (!result.ok) { message.textContent = result.message; return; }
      message.textContent = confirmationLine(result.data);
      box.replaceChildren(message);
      done(result.data);
    } catch {
      message.textContent = "기록을 확인하지 못했습니다. 다시 조회하고 확인 이력을 살펴보세요.";
    } finally { save.disabled = cancel.disabled = false; }
  });
  if (!canReview) {
    begin.disabled = true;
    message.textContent = noPayment ? "검토자 또는 관리자만 확인할 수 있습니다." : "검토자 또는 관리자만 정상 근무를 확인할 수 있습니다.";
  }
  box.append(begin,message);
  parent.append(box);
}

export function renderWorkChecks(parent:HTMLElement,checks:WorkCheck[],canReview:boolean,
  onConfirmed?:(entry:WorkConfirmation)=>void) {
  const pending = checks.filter(item=>!item.confirmed);
  const past = checks.filter(item=>item.confirmed);
  parent.replaceChildren();
  parent.classList.toggle("work-all-reviewed",!pending.length);
  if (pending.length) {
    const title = document.createElement("strong");
    title.textContent = "원본과 확인할 근무 · " + pending.length + "건";
    parent.append(title);
  }
  for (const check of pending) {
    const item = document.createElement("div");
    item.className = "work-review-item";
    item.dataset.workStep = "true";
    const label = document.createElement("b");
    label.textContent = check.label;
    const description = document.createElement("p");
    description.textContent = check.guide;
    const help = document.createElement("details");
    help.className = "work-review-help";
    const summary = document.createElement("summary");
    summary.textContent = "조치하기";
    const steps = document.createElement("ol");
    for (const step of check.steps) {
      const li = document.createElement("li");
      li.textContent = step;
      steps.append(li);
    }
    const guide = document.createElement("div");
    guide.append(steps);
    help.append(summary,guide);
    help.addEventListener("toggle",()=>{ if (help.open) showComparison(guide,check.comparison); });
    addConfirmationButton(help,check,canReview,entry=>{
      check.confirmed = entry;
      renderWorkChecks(parent,checks,canReview,onConfirmed);
      onConfirmed?.(entry);
      parent.querySelector("summary")?.focus();
    });
    item.append(label,description,help);
    parent.append(item);
  }
  linkWorkSteps(parent);
  if (past.length) {
    const history = document.createElement("details");
    history.className = "work-review-history";
    const toggle = document.createElement("summary");
    toggle.textContent = "확인 이력 보기 · " + past.length + "건";
    history.append(toggle);
    for (const check of past) {
      const line = document.createElement("p");
      const entry = check.confirmed!;
      line.textContent = confirmationLine(entry) + " · " + check.guide;
      history.append(line);
      addCancellation(history,entry,canReview,archived=>{
        check.confirmed = undefined;
        renderWorkChecks(parent,checks,canReview,onConfirmed);
        onConfirmed?.(archived);
        parent.querySelector("summary")?.focus();
      });
    }
    parent.append(history);
  }
}
