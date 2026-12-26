import type { EmployeeAssignmentInput } from "../../shared/bridge/contracts";
import { adjacentAssignments, lastAssignmentDay } from "../../shared/domain/employee-employment";
import type { EmployeeSiteAssignment } from "../../shared/domain/model";
import { isValidIsoDateString } from "../../shared/domain/policy-history";
import type { WorkforceDialog } from "./workforce-dialog";

type Revision = NonNullable<EmployeeAssignmentInput["revision"]>;
const team = (row:EmployeeSiteAssignment) => `${row.siteName} · ${row.shiftGroup ?? "조 미지정"}`;
const through = (end?:string) => end ? lastAssignmentDay(end)+"까지" : "계속";
export type ReservationEditor = {
  row: EmployeeSiteAssignment;
  history: EmployeeSiteAssignment[];
  onSaved: () => void;
};

/** Build the choice from the original boundary. Changing dates clears any earlier confirmation. */
export function assignmentContinuity(history: EmployeeSiteAssignment[]) {
  const box = document.createElement("div");
  box.className = "wf-continuity";
  box.setAttribute("aria-live","polite");
  let read = ():Pick<Revision,"previous"|"confirmGapBefore"> | null => ({});
  const render = (row:EmployeeSiteAssignment, start:string, end?:string, cancel=false) => {
    box.replaceChildren();
    read = () => ({});
    if (!isValidIsoDateString(start) || (end && !isValidIsoDateString(end))) return;
    const {previous,following} = adjacentAssignments(history,row);
    const boundary = cancel ? end : start;
    const connect = previous && (cancel || row.startDate !== start);
    const tail = !cancel && following && end && end < following.startDate;
    const addOption = (parent:HTMLElement, text:string, value:string, radio=true) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = radio ? "radio" : "checkbox";
      input.name = radio ? "previous-assignment" : "end-gap";
      input.value = value;
      label.append(input,document.createTextNode(text));
      parent.append(label);
      return input;
    };
    let join:HTMLInputElement | undefined, gap:HTMLInputElement | undefined, confirm:HTMLInputElement | undefined;
    if (connect) {
      const earlier = !cancel && start < row.startDate;
      const group = document.createElement("fieldset");
      const title = document.createElement("legend");
      title.textContent = earlier ? `기존 조와 ${start}부터 근무가 겹칩니다.`
        : `${row.startDate}부터 ${boundary ? through(boundary)+" " : ""}어느 조에서 근무하나요?`;
      group.append(title);
      join = addOption(group, `${team(previous)}에서 ${through(boundary)} 근무`, "join");
      if (!earlier) gap = addOption(group, "미배정 유지 · 위 기간에는 근무표에 표시하지 않음", "gap");
      box.append(group);
    } else if (cancel) {
      const notice = document.createElement("p");
      notice.textContent = `이어지는 이전 배정이 없어 ${start}부터 ${through(end)} 미배정됩니다.`;
      box.append(notice);
    }
    if (tail) {
      confirm = addOption(box,`${end} ~ ${lastAssignmentDay(following.startDate)}은 미배정으로 두고 다음 예약은 유지합니다.`,"gap",false);
    }
    read = () => {
      if ((join && !join.checked && !gap?.checked) || (confirm && !confirm.checked)) {
        const field = join && !join.checked && !gap?.checked ? join : confirm;
        field?.focus();
        return null;
      }
      return {
        ...(previous && join ? {previous:{id:previous.id,startDate:previous.startDate,siteId:previous.siteId,
          shiftGroup:previous.shiftGroup,mode:join.checked ? "join" as const : "gap" as const}} : {}),
        ...(tail && following ? {confirmGapBefore:following.id} : {})
      };
    };
  };
  return {box,render,read:()=>read()};
}

export function openCancelReservation(dialog:WorkforceDialog, {row,history,onSaved}:ReservationEditor,
  save:(input:EmployeeAssignmentInput)=>Promise<{ok:boolean;message?:string}>) {
  const body = document.createElement("div");
  body.className = "wf-flex-col wf-gap-14";
  const summary = document.createElement("strong");
  summary.textContent = `${row.employeeName} (${row.employeeCode}) · ${team(row)}`;
  const info = document.createElement("div");
  info.textContent = `${row.startDate}에 시작하는 배정을 취소합니다. 이전 근무 기록은 유지됩니다.`;
  const error = document.createElement("div");
  error.className = "workforce-form-error";
  error.setAttribute("role","alert");
  const choice = assignmentContinuity(history);
  choice.render(row,row.startDate,row.endDate,true);
  choice.box.addEventListener("change",()=>{error.textContent="";});
  body.append(summary,info,choice.box,error);
  dialog.open({
    id:"cancel-reservation-dialog",title:"배정 예약 취소",content:body,width:"500px",initialFocusSelector:"#keep-reservation",
    buttons:[
      {id:"keep-reservation",label:"예약 유지",onClick:()=>dialog.close()},
      {id:"confirm-cancel-reservation",label:"예약 취소 확정",variant:"danger",onClick:async()=>{
        const fields=choice.read();
        if (!fields) { error.textContent="예약을 취소한 뒤 어느 조에서 근무할지 선택하세요."; return; }
        const token=dialog.captureToken();
        dialog.setProcessing(true,"배정과 정원을 확인하고 있습니다.",token);
        choice.box.inert=true;
        try {
          const result=await save({employeeId:row.employeeId,siteId:row.siteId,shiftGroup:row.shiftGroup,startDate:row.startDate,
            revision:{assignmentId:row.id,expectedStartDate:row.startDate,expectedEndDate:row.endDate,endDate:row.endDate,
              reservation:{action:"cancel"},...fields}});
          if (!dialog.isCurrent(token)) return;
          if (!result.ok) { error.textContent=result.message || "예약 취소에 실패했습니다. 배정 이력을 다시 확인하세요."; return; }
          dialog.close();
          onSaved();
        } catch {
          if (dialog.isCurrent(token)) error.textContent="취소 결과를 확인하지 못했습니다. 창을 닫고 다시 조회하세요.";
        } finally {
          choice.box.inert=false;
          dialog.setProcessing(false,undefined,token);
        }
      }}
    ]
  });
}
