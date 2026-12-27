import type { AllowanceDocumentFolderSetting } from "../../shared/domain/allowance-document";

export interface ScheduleTarget {
  month: string;
  siteId: string;
  scheduleId?: string;
  fromHome?: boolean;
}

export type PreparationIssue = "pattern" | "assignments" | "new-site" | "noc";
export interface HolidayImportTarget {
  year: number;
  returnTo?: ScheduleTarget;
}
export type WorkflowFolderSetting = "scheduleExportDir" | AllowanceDocumentFolderSetting;
export type WorkflowTarget =
  | { menu: "home"; scheduleSelection?: Pick<ScheduleTarget, "siteId" | "month"> }
  | { menu: "schedule-create"; target: ScheduleTarget }
  | { menu: "sites"; target: ScheduleTarget; issue: PreparationIssue }
  | { menu: "proposal-export"; month?: string; proposalId?: string; fileNotice?: string; reprintFormat?: import("../../shared/domain/allowance-document").AllowanceDocumentExportFormat }
  | { menu: "operations"; setting: WorkflowFolderSetting; holiday?: never }
  | { menu: "operations"; holiday: HolidayImportTarget; setting?: never }
  | { menu: "performance-intake"; month: string; approvedSource?: boolean; fromSchedule?: { fileId: string; fileName: string; scope: "pending" | "approved" }; siteName?: string; employeeCode?: string; status?: "pending" | "rejected"; fromHome?: boolean; fromAllowance?: boolean; fromProposal?: boolean }
  | { menu: "allowance-calc"; month: string; siteName?: string; employeeCode?: string; status: "all" | "pending" | "approved" | "rejected"; fromHome?: boolean };

// Kept by the session's return button only. Never write the payroll file to app settings.
export type CloseToolState =
  | {tool:"payroll";date:string;file:File;query:string;only:boolean;sort:number;dir:number;code:string;scroll:number}
  | {tool:"history";kind:string;query:string;expanded:string[];scroll:number};
export interface CloseReturn {
  tool?:CloseToolState;
  month:string; only:boolean; expanded:string[]; scroll:number;
  issue?:string; site?:string; index:number;
}
export type OpenWorkflow = (target: WorkflowTarget, resume?:CloseReturn) => void;

export function guideButton(label: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn-secondary";
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

export function guideDetails(label: string): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "workflow-details";
  const summary = document.createElement("summary");
  summary.textContent = label;
  details.append(summary);
  return details;
}

export function guideSteps(labels: readonly string[], current: number, name: string): HTMLOListElement {
  const list = document.createElement("ol");
  list.className = "workflow-steps";
  list.setAttribute("aria-label", name);
  labels.forEach((label, index) => {
    const item = document.createElement("li");
    if (index === current) item.setAttribute("aria-current", "step");
    const number = document.createElement("span");
    number.setAttribute("aria-hidden", "true");
    number.textContent = String(index + 1);
    item.append(number, label);
    list.append(item);
  });
  return list;
}

export function guidePanel(container: Element, message: string, ...buttons: HTMLButtonElement[]): HTMLElement {
  const panel = document.createElement("section");
  panel.className = "workflow-guide";
  panel.setAttribute("aria-label", "다음에 할 일");
  const description = document.createElement("p");
  description.textContent = message;
  panel.append(description, ...buttons);
  container.append(panel);
  return panel;
}

export function copyGuidance(container: Element, message: string, label: string, copyLabel: string): void {
  const box = document.createElement("textarea");
  box.readOnly = true;
  box.rows = 3;
  box.setAttribute("aria-label", label);
  box.value = message;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const copy = guideButton(copyLabel, async () => {
    try {
      await navigator.clipboard.writeText(message);
      status.textContent = "복사했습니다. Ctrl+V로 붙여 넣을 수 있습니다.";
    } catch {
      box.focus();
      box.select();
      status.textContent = "내용을 선택했습니다. Ctrl+C로 복사한 뒤 Ctrl+V로 붙여 넣어 주세요.";
    }
  });
  container.append(box, copy, status);
}

export function requestHelp(container: Element, message: string): HTMLElement {
  const panel = guidePanel(container, "계획 담당자나 관리자에게 아래 내용을 보내 주세요. 조치가 끝나면 이 근무표에서 미리보기를 다시 조회하세요.");
  copyGuidance(panel, message, "담당자에게 전달할 요청 내용", "담당자에게 보낼 내용 복사");
  return panel;
}
