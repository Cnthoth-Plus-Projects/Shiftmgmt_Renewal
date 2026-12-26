import { assignmentContinuity } from "./assignment-continuity";
import type { EmployeeAssignmentInput } from "../../shared/bridge/contracts";
import type { EmployeeSiteAssignment } from "../../shared/domain/model";
import { assignmentEndAfter, lastAssignmentDay } from "../../shared/domain/employee-employment";
import { isValidIsoDateString } from "../../shared/domain/policy-history";
import type { WorkforceDialog } from "./workforce-dialog";

type Options = {
  dialog: WorkforceDialog;
  assignments: EmployeeSiteAssignment[];
  history?: EmployeeSiteAssignment[];
  workDate?: string;
  save: (input: EmployeeAssignmentInput) => Promise<{ok:boolean; message?:string}>;
  onSaved: () => void;
};

export function openAssignmentPeriod({ dialog, assignments, history = assignments, workDate, save, onSaved }: Options) {
  const box = document.createElement("div");
  box.className = "wf-flex-col wf-gap-14";
  box.innerHTML = `
    <div class="workforce-info-banner"><strong id="assignment-person"></strong></div>
    <label class="workforce-form-group"><span class="workforce-form-label">수정할 배정 이력</span>
      <select class="workforce-input" id="assignment-history-select"></select>
    </label>
    <div id="assignment-date-tip" class="workforce-form-hint"></div>
    <button type="button" class="workforce-btn workforce-btn-secondary wf-hidden" id="use-assignment-workday"></button>
    <label class="workforce-form-group"><span class="workforce-form-label">배정 시작일</span>
      <input class="workforce-input" id="assignment-period-start" type="date" required>
    </label>
    <label class="workforce-form-group"><span class="workforce-form-label">마지막 근무일 (이날까지 포함)</span>
      <input class="workforce-input" id="assignment-period-last" type="date" required>
    </label>
    <div class="workforce-form-hint">저장 전에 두 배정의 날짜를 확인하세요. 정원을 초과하거나 승인 실적·수당에 영향을 주는 변경은 저장되지 않습니다.</div>
    <div role="alert" class="workforce-form-error wf-hidden"></div>`;
  const selector = box.querySelector<HTMLSelectElement>("select")!;
  const start = box.querySelector<HTMLInputElement>("#assignment-period-start")!;
  const last = box.querySelector<HTMLInputElement>("#assignment-period-last")!;
  const error = box.querySelector<HTMLElement>("[role=alert]")!;
  const tip = box.querySelector<HTMLElement>("#assignment-date-tip")!;
  const useDay = box.querySelector<HTMLButtonElement>("#use-assignment-workday")!;
  const person = assignments[0];
  box.querySelector("#assignment-person")!.textContent =
    `${person.employeeName} (${person.employeeCode}) · ${person.siteName}${workDate ? " · 확인할 근무일 " + workDate : ""}`;
  assignments.forEach((a, index) => selector.add(new Option(
    `${a.shiftGroup ?? "조 미지정"} · ${a.startDate} ~ ${a.endDate ? lastAssignmentDay(a.endDate) : "계속"}`, String(index))));
  selector.disabled = assignments.length === 1;
  const showError = (text: string) => {
    error.textContent = text;
    error.classList.remove("wf-hidden");
    error.scrollIntoView({block:"nearest"});
  };
  const continuity = assignmentContinuity(history);
  continuity.box.addEventListener("change",()=>error.classList.add("wf-hidden"));
  last.parentElement!.after(continuity.box);
  const preview = () => {
    error.classList.add("wf-hidden");
    continuity.render(assignments[selector.selectedIndex], start.value,
      isValidIsoDateString(last.value) ? assignmentEndAfter(last.value) : undefined);
  };
  start.addEventListener("input",preview);
  last.addEventListener("input",preview);
  const select = () => {
    const a = assignments[selector.selectedIndex];
    error.classList.add("wf-hidden");
    start.value = a.startDate;
    last.value = a.endDate ? lastAssignmentDay(a.endDate) : "";
    preview();
    last.parentElement!.classList.toggle("wf-hidden", a.status === "active");
    tip.textContent = workDate
      ? "실제로 이 조에서 근무한 경우에만 배정 기간을 수정하세요. 근무하지 않았다면 취소 후 회신 엑셀의 ‘변경 후’ 칸에 None을 입력하세요."
      : a.status === "active" ? "시작일부터 계속 배정됩니다. 마지막 근무일은 배정이 시작된 뒤 ‘배정 해제’에서 정할 수 있습니다." : "마지막 근무일은 배정 시작일과 같아도 됩니다.";
    if (workDate) {
      const earlier = workDate < a.startDate;
      useDay.classList.toggle("wf-hidden", !earlier && (!a.endDate || workDate < a.endDate));
      useDay.textContent = `${workDate}을 ${earlier ? "시작일" : "마지막 근무일"}로 입력`;
      useDay.onclick = () => {
        const field = earlier ? start : last;
        field.value = workDate;
        preview();
        field.focus();
        error.classList.add("wf-hidden");
      };
    }
  };
  selector.addEventListener("change", select);
  select();
  dialog.open({
    id:"assignment-period-dialog", title:"배정 기간 수정", width:"510px", content:box,
    initialFocusSelector: assignments.length > 1 ? "#assignment-history-select" : "#assignment-period-start",
    buttons:[
      {id:"cancel-assignment-period", label:"취소", onClick:()=>dialog.close()},
      {id:"save-assignment-period", label:workDate ? "저장 후 실적 다시 조회" : "수정 저장", variant:"primary",
        onClick:async () => {
          const a = assignments[selector.selectedIndex];
          const startDate = start.value;
          const ended = a.status === "ended";
          if (!isValidIsoDateString(startDate) || (ended && (!isValidIsoDateString(last.value) || last.value < startDate))) {
            return showError("배정 시작일과 마지막 근무일을 확인하세요. 마지막 근무일은 시작일보다 빠를 수 없습니다.");
          }
          const endDate = ended ? assignmentEndAfter(last.value) : undefined;
          if (workDate && (startDate > workDate || (endDate && endDate <= workDate))) {
            return showError(`확인할 근무일(${workDate})이 선택한 기간에 없습니다. 실제 근무일과 배정 이력을 확인하세요.`);
          }
          if (startDate === a.startDate && endDate === a.endDate) return showError("변경할 날짜를 입력하세요.");
          const fields = continuity.read();
          if (!fields) return showError("이전 조를 이어서 배정할지, 미배정으로 둘지 확인하세요.");
          box.inert = true;
          const token = dialog.captureToken();
          dialog.setProcessing(true, "배정 기간을 확인하고 있습니다.", token);
          start.disabled = last.disabled = selector.disabled = true;
          try {
            const result = await save({
              employeeId:a.employeeId, siteId:a.siteId, shiftGroup:a.shiftGroup, startDate,
              revision:{assignmentId:a.id,expectedStartDate:a.startDate,expectedEndDate:a.endDate,endDate,...fields}
            });
            if (!dialog.isCurrent(token)) return;
            if (!result.ok) return showError(result.message || "저장하지 못했습니다. 배정 이력을 다시 확인하세요.");
            dialog.close();
            onSaved();
          } catch {
            if (dialog.isCurrent(token)) showError("저장 결과를 확인하지 못했습니다. 창을 닫고 다시 조회하세요.");
          } finally {
            box.inert = false;
            dialog.setProcessing(false, undefined, token);
            start.disabled = last.disabled = false;
            selector.disabled = assignments.length === 1;
          }
        }}
    ]
  });
}
