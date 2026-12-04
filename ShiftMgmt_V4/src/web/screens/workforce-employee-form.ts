import { renderRetirementGuidance, showRetirementResult } from "./workforce-retirement";
import { resolveShiftPatternForDate } from "../../shared/domain/shift-pattern-version";
// 인력 관리 화면: 인력 신규 등록, 기본정보 수정, 삭제 확인 모달
import type { EmployeeRecord, ShiftPatternRecord, SiteRecord } from "../../shared/domain/model";
import type { EmployeeUpsertInput, EmployeeSaveResult } from "../../shared/bridge/contracts";
import { employeeRankOptions, isEmployeeRank } from "../../shared/domain/employee-rank";
import { isBpEmploymentType } from "../../shared/domain/employment-type";
import {
  getSeoulMaxHireDateString,
  getSeoulTodayDateString,
  isValidDateString,
  MIN_HIRE_DATE,
  validateEmployeeFormInput
} from "./workforce-model";
import { WorkforceDialog } from "./workforce-dialog";

export interface WorkforceEmployeeFormOptions {
  dialog: WorkforceDialog;
  sites: SiteRecord[];
  onSave: (input: EmployeeUpsertInput) => Promise<{ ok: boolean; employee?: EmployeeSaveResult; message?: string }>;
  forAssignment?: boolean;
  onDelete?: (employeeId: string) => Promise<{ ok: boolean; message?: string }>;
  onSuccess: (employee?: EmployeeSaveResult) => void;
  onFetchShiftPatterns?: (siteId: string) => Promise<{ ok: boolean; patterns?: ShiftPatternRecord[] }>;
}

export class WorkforceEmployeeForm {
  private dialog: WorkforceDialog;
  private sites: SiteRecord[];
  private onSave: (input: EmployeeUpsertInput) => Promise<{ ok: boolean; employee?: EmployeeSaveResult; message?: string }>;
  private forAssignment: boolean;
  private onDelete?: (employeeId: string) => Promise<{ ok: boolean; message?: string }>;
  private onSuccess: (employee?: EmployeeSaveResult) => void;
  private onFetchShiftPatterns?: (siteId: string) => Promise<{ ok: boolean; patterns?: ShiftPatternRecord[] }>;
  private todayStr: string;

  constructor(options: WorkforceEmployeeFormOptions) {
    this.dialog = options.dialog;
    this.sites = options.sites;
    this.onSave = options.onSave;
    this.forAssignment = options.forAssignment ?? false;
    this.onDelete = options.onDelete;
    this.onSuccess = options.onSuccess;
    this.onFetchShiftPatterns = options.onFetchShiftPatterns;
    this.todayStr = getSeoulTodayDateString();
  }

  public updateSites(sites: SiteRecord[]): void {
    this.sites = sites;
  }

  /** E8 신규 인력 등록 모달 열기 */
  public openNewModal(triggerBtn?: HTMLElement | null): void {
    const formContainer = document.createElement("div");
    formContainer.className = "workforce-form-container wf-flex-col wf-gap-12";

    const maxHireDate = getSeoulMaxHireDateString(this.todayStr);

    formContainer.innerHTML = `
      <div class="workforce-info-banner">
        <span class="material-symbols-outlined wf-icon-18" aria-hidden="true">info</span>
        <div>
          ${this.forAssignment ? "직원 정보와 첫 시급을 먼저 저장합니다. 등록 후 조직 구성으로 돌아와 실제 배정 시작일과 근무 조를 선택하세요." : "<strong>안내:</strong> 입사일은 첫 시급 시작일과 배정 시작일을 동시에 정합니다. 등록 후에는 기본정보 수정에서 입사일을 정정할 수 있습니다."}
        </div>
      </div>

      <div class="workforce-form-error wf-hidden" id="e8-global-error"></div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label workforce-form-label-required" for="modal-e8-code">사원번호</label>
          <input type="text" class="workforce-input" id="modal-e8-code" placeholder="예: 50001 (BP는 생략 가능)" />
          <div class="workforce-form-hint">BP(외부인력)는 사번 생략 시 자동 생성됩니다.</div>
          <div class="workforce-form-error" id="err-e8-code"></div>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label workforce-form-label-required" for="modal-e8-name">이름</label>
          <input type="text" class="workforce-input" id="modal-e8-name" placeholder="홍길동" />
          <div class="workforce-form-error" id="err-e8-name"></div>
        </div>
      </div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="modal-e8-emp-type">고용형태</label>
          <select class="workforce-select" id="modal-e8-emp-type">
            <option value="정규" selected>정규직</option>
            <option value="계약">계약직</option>
            <option value="BP">BP(외부인력)</option>
          </select>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label" for="modal-e8-rank">직급</label>
          <select class="workforce-select" id="modal-e8-rank">
            ${employeeRankOptions.map((r) => `<option value="${r}">${r}</option>`).join("")}
          </select>
          <div class="workforce-form-error" id="err-e8-rank"></div>
        </div>
      </div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label workforce-form-label-required" for="modal-e8-hire-date">입사일</label>
          <input type="date" class="workforce-input" id="modal-e8-hire-date" min="${MIN_HIRE_DATE}" max="${maxHireDate}" value="${this.todayStr}" />
          <div class="workforce-form-hint">${MIN_HIRE_DATE} ~ ${maxHireDate} (오늘+1년)</div>
          <div class="workforce-form-error" id="err-e8-hire-date"></div>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label" for="modal-e8-contact">연락처</label>
          <input type="tel" class="workforce-input" id="modal-e8-contact" placeholder="010-0000-0000" />
        </div>
      </div>

      <div class="${this.forAssignment ? "wf-hidden" : "wf-grid-2"}">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="modal-e8-site">근무지</label>
          <select class="workforce-select" id="modal-e8-site">
            <option value="">선택 안 함</option>
          </select>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label" for="modal-e8-shift-group">조</label>
          <select class="workforce-select" id="modal-e8-shift-group" disabled>
            <option value="">근무지를 먼저 선택하세요</option>
          </select>
        </div>
      </div>

      <div class="workforce-form-group">
        <label class="workforce-form-label" for="modal-e8-email">이메일</label>
        <input type="email" class="workforce-input" id="modal-e8-email" maxlength="254" placeholder="name@example.com (선택)" autocomplete="email" />
      </div>

      <div class="workforce-form-group" id="group-e8-rate">
        <label class="workforce-form-label" for="modal-e8-rate">통상시급 (원)</label>
        <input type="number" class="workforce-input" id="modal-e8-rate" placeholder="10000" min="0" step="100" />
        <div class="workforce-form-hint">입사일 기준으로 첫 시급 이력이 자동 등록됩니다. (BP는 시급 없음)</div>
        <div class="workforce-form-error" id="err-e8-rate"></div>
      </div>
    `;

    // 근무지 목록 안전 주입 (DOM Option API)
    const siteSelect = formContainer.querySelector<HTMLSelectElement>("#modal-e8-site")!;
    for (const s of this.sites) {
      siteSelect.appendChild(new Option(s.name, s.id));
    }

    const groupSelect = formContainer.querySelector<HTMLSelectElement>("#modal-e8-shift-group")!;

    // 근무지 선택 시 실제 활성 패턴의 조 목록 동적 조회 (UI01-D06)
    const hireDateInput = formContainer.querySelector<HTMLInputElement>("#modal-e8-hire-date")!;
    let groupGeneration = 0;
    const loadGroups = async () => {
      const gen = ++groupGeneration, siteId = siteSelect.value, date = hireDateInput.value;
      groupSelect.replaceChildren(new Option("조를 선택하세요", "")); groupSelect.disabled = true;
      if (!siteId || !isValidDateString(date) || !this.onFetchShiftPatterns) return;
      try {
        const res = await this.onFetchShiftPatterns(siteId);
        if (gen !== groupGeneration || !formContainer.isConnected || siteSelect.value !== siteId || hireDateInput.value !== date) return;
        const pattern = res.ok && res.patterns ? resolveShiftPatternForDate(res.patterns, date) : null;
        const teams = pattern?.teamSettings.filter(t => t.isActive) ?? [];
        groupSelect.replaceChildren(new Option(teams.length ? "조를 선택하세요" : "선택 가능한 조 없음", ""));
        teams.forEach(t => groupSelect.appendChild(new Option(t.displayName || t.teamLabel, t.teamLabel)));
        groupSelect.disabled = teams.length === 0;
      } catch {
        if (gen !== groupGeneration || !formContainer.isConnected) return;
        groupSelect.replaceChildren(new Option("조 목록 조회 실패 — 근무지를 다시 선택하세요", "")); groupSelect.disabled = true;
      }
    };
    siteSelect.addEventListener("change", () => { void loadGroups(); });
    hireDateInput.addEventListener("input", () => { void loadGroups(); });
    hireDateInput.addEventListener("change", () => { void loadGroups(); });

    // BP 선택 시 시급 입력 비활성화
    const empTypeSelect = formContainer.querySelector<HTMLSelectElement>("#modal-e8-emp-type")!;
    const rateGroup = formContainer.querySelector<HTMLElement>("#group-e8-rate")!;
    const rateInput = formContainer.querySelector<HTMLInputElement>("#modal-e8-rate")!;
    const codeLabel = formContainer.querySelector<HTMLLabelElement>("label[for='modal-e8-code']")!;

    empTypeSelect.addEventListener("change", () => {
      const isBp = isBpEmploymentType(empTypeSelect.value);
      if (isBp) {
        rateInput.value = "";
        rateInput.disabled = true;
        rateGroup.style.opacity = "0.5";
        codeLabel.classList.remove("workforce-form-label-required");
      } else {
        rateInput.disabled = false;
        rateGroup.style.opacity = "1";
        codeLabel.classList.add("workforce-form-label-required");
      }
    });

    this.dialog.open({
      id: "modal-e8",
      title: "신규 인력 등록",
      width: "560px",
      content: formContainer,
      initialFocusSelector: "#modal-e8-name",
      triggerElement: triggerBtn,
      buttons: [
        {
          id: "btn-cancel-e8",
          label: "취소",
          variant: "secondary",
          onClick: () => this.dialog.close()
        },
        {
          id: "btn-submit-e8",
          label: "등록",
          variant: "primary",
          onClick: async () => {
            await this.handleNewSubmit(formContainer);
          }
        }
      ]
    });
  }

  private async handleNewSubmit(container: HTMLElement): Promise<void> {
    const codeInput = container.querySelector<HTMLInputElement>("#modal-e8-code")!;
    const nameInput = container.querySelector<HTMLInputElement>("#modal-e8-name")!;
    const empTypeSelect = container.querySelector<HTMLSelectElement>("#modal-e8-emp-type")!;
    const rankSelect = container.querySelector<HTMLSelectElement>("#modal-e8-rank")!;
    const hireInput = container.querySelector<HTMLInputElement>("#modal-e8-hire-date")!;
    const contactInput = container.querySelector<HTMLInputElement>("#modal-e8-contact")!;
    const emailInput = container.querySelector<HTMLInputElement>("#modal-e8-email")!;
    const siteSelect = container.querySelector<HTMLSelectElement>("#modal-e8-site")!;
    const shiftGroupInput = container.querySelector<HTMLInputElement>("#modal-e8-shift-group")!;
    const rateInput = container.querySelector<HTMLInputElement>("#modal-e8-rate")!;
    const globalErr = container.querySelector<HTMLElement>("#e8-global-error")!;

    if (!emailInput.checkValidity()) { emailInput.reportValidity(); return; }

    // 초기 에러 리셋
    container.querySelectorAll(".workforce-form-error").forEach((el) => {
      el.textContent = "";
      el.classList.add("wf-hidden");
    });

    const hourlyRateVal = rateInput.value.trim() ? parseInt(rateInput.value.trim(), 10) : undefined;

    const validation = validateEmployeeFormInput(
      {
        employeeCode: codeInput.value,
        name: nameInput.value,
        employmentType: empTypeSelect.value,
        rank: rankSelect.value,
        status: "active",
        hireDate: hireInput.value,
        hourlyRate: hourlyRateVal
      },
      this.todayStr,
      false
    );

    if (!validation.valid) {
      if (validation.errors.employeeCode) {
        const el = container.querySelector<HTMLElement>("#err-e8-code")!;
        el.textContent = validation.errors.employeeCode;
        el.classList.remove("wf-hidden");
      }
      if (validation.errors.name) {
        const el = container.querySelector<HTMLElement>("#err-e8-name")!;
        el.textContent = validation.errors.name;
        el.classList.remove("wf-hidden");
      }
      if (validation.errors.rank) {
        const el = container.querySelector<HTMLElement>("#err-e8-rank")!;
        el.textContent = validation.errors.rank;
        el.classList.remove("wf-hidden");
      }
      if (validation.errors.hireDate) {
        const el = container.querySelector<HTMLElement>("#err-e8-hire-date")!;
        el.textContent = validation.errors.hireDate;
        el.classList.remove("wf-hidden");
      }
      if (validation.errors.hourlyRate) {
        const el = container.querySelector<HTMLElement>("#err-e8-rate")!;
        el.textContent = validation.errors.hourlyRate;
        el.classList.remove("wf-hidden");
      }
      return;
    }

    const payload: EmployeeUpsertInput = {
      employeeCode: codeInput.value.trim(),
      name: nameInput.value.trim(),
      employmentType: empTypeSelect.value,
      rank: isEmployeeRank(rankSelect.value) ? rankSelect.value : undefined,
      status: "active",
      hireDate: hireInput.value,
      contact: contactInput.value.trim() || undefined,
      email: emailInput.value.trim(),
      siteId: siteSelect.value || undefined,
      shiftGroup: shiftGroupInput.value.trim() || undefined,
      hourlyRate: hourlyRateVal
    };

    const dialogToken = this.dialog.captureToken();
    this.dialog.setProcessing(true, "인력 등록 중...", dialogToken);
    try {
      const res = await this.onSave(payload);
            if (!this.dialog.isCurrent(dialogToken)) return;
      if (res.ok) {
        this.dialog.close();
        this.onSuccess(res.employee);
      } else {
        globalErr.textContent = res.message || "등록에 실패했습니다. 다시 시도해 주세요.";
        globalErr.classList.remove("wf-hidden");
      }
    } catch (err) {
      globalErr.textContent = err instanceof Error ? err.message : "등록 중 오류가 발생했습니다.";
      globalErr.classList.remove("wf-hidden");
    } finally {
      this.dialog.setProcessing(false, undefined, dialogToken);
    }
  }

  /** 기본정보 수정 모달 열기 (R05) */
  public openEditModal(emp: EmployeeRecord, triggerBtn?: HTMLElement | null): void {
    this.todayStr = getSeoulTodayDateString();
    const formContainer = document.createElement("div");
    formContainer.className = "workforce-form-container wf-flex-col wf-gap-12";

    const isBp = isBpEmploymentType(emp.employmentType);

    formContainer.innerHTML = `
      <div class="workforce-form-error wf-hidden" id="edit-global-error"></div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-code">사원번호</label>
          <input type="text" class="workforce-input wf-disabled-input" id="edit-code" disabled />
          <div class="workforce-form-hint">사원번호는 변경할 수 없습니다.</div>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label workforce-form-label-required" for="edit-name">이름</label>
          <input type="text" class="workforce-input" id="edit-name" />
          <div class="workforce-form-error wf-hidden" id="err-edit-name"></div>
        </div>
      </div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-emp-type">고용형태</label>
          <select class="workforce-select" id="edit-emp-type">
            <option value="정규">정규직</option>
            <option value="계약">계약직</option>
            <option value="BP">BP(외부인력)</option>
          </select>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-rank">직급</label>
          <select class="workforce-select" id="edit-rank">
            ${employeeRankOptions
              .map((r) => `<option value="${r}">${r}</option>`)
              .join("")}
          </select>
        </div>
      </div>

      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-hire-date">등록 입사일</label>
          <input type="date" class="workforce-input" id="edit-hire-date" min="${MIN_HIRE_DATE}" max="${getSeoulMaxHireDateString(this.todayStr)}" aria-describedby="hint-edit-hire-date err-edit-hire-date" />
          <div class="workforce-form-error wf-hidden" id="err-edit-hire-date"></div>
          <div class="workforce-form-hint" id="hint-edit-hire-date">정정한 입사일은 이후 근무표 생성·실적 다시 읽기의 대상 기간에 반영됩니다. 기존 시급·배정 기간과 승인 수당은 유지됩니다.</div>
        </div>

        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-contact">연락처</label>
          <input type="tel" class="workforce-input" id="edit-contact" />
        </div>
      </div>

      <div class="workforce-form-group">
        <label class="workforce-form-label" for="edit-email">이메일</label>
        <input type="email" class="workforce-input" id="edit-email" maxlength="254" placeholder="name@example.com (선택)" autocomplete="email" />
      </div>
      <div class="wf-grid-2">
        <div class="workforce-form-group">
          <label class="workforce-form-label" for="edit-status">재직 상태</label>
          <select class="workforce-select" id="edit-status">
            <option value="active">재직</option>
            <option value="leave">휴직</option>
            <option value="retired">퇴사</option>
          </select>
        </div>

        <div class="workforce-form-group" id="group-edit-retire">
          <label class="workforce-form-label" for="edit-retire-date">퇴사일</label>
          <input type="date" class="workforce-input wf-disabled-input" id="edit-retire-date" disabled />
          <div class="workforce-form-error wf-hidden" id="err-edit-retire-date"></div>
        </div>
      </div>
    `;

    // DOM property로 안전하게 초기값 할당 (UI01-D02)
    const codeInput = formContainer.querySelector<HTMLInputElement>("#edit-code")!;
    const nameInput = formContainer.querySelector<HTMLInputElement>("#edit-name")!;
    const hireInput = formContainer.querySelector<HTMLInputElement>("#edit-hire-date")!;
    const contactInput = formContainer.querySelector<HTMLInputElement>("#edit-contact")!;
    const empTypeSelect = formContainer.querySelector<HTMLSelectElement>("#edit-emp-type")!;
    const rankSelect = formContainer.querySelector<HTMLSelectElement>("#edit-rank")!;
    const statusSelect = formContainer.querySelector<HTMLSelectElement>("#edit-status")!;
    const retireInput = formContainer.querySelector<HTMLInputElement>("#edit-retire-date")!;
    const retirementNotice = document.createElement("div");retirementNotice.id="employee-retirement-guidance";retirementNotice.className="wf-retirement-guide";
    retireInput.setAttribute("aria-describedby",[retireInput.getAttribute("aria-describedby"),retirementNotice.id].filter(Boolean).join(" "));
    const updateRetirementNotice = () => { retirementNotice.classList.toggle("wf-hidden",statusSelect.value!=="retired");renderRetirementGuidance(retirementNotice,retireInput.value,emp.status==="retired"); };
    statusSelect.addEventListener("change",updateRetirementNotice);retireInput.addEventListener("input",updateRetirementNotice);formContainer.appendChild(retirementNotice);


    codeInput.value = emp.employeeCode || "";
    nameInput.value = emp.name;
    hireInput.value = emp.hireDate || "";
    const initialHireInputValue = hireInput.value;
    formContainer.appendChild(createEmployeeHireDateGuidance(emp.hireDate,Boolean(emp.employmentPeriods)));
    if (emp.hireDate && !initialHireInputValue) {
      formContainer.querySelector<HTMLElement>("#hint-edit-hire-date")!.textContent = `기존 입사일(${emp.hireDate})은 달력 형식으로 표시할 수 없습니다. 새 날짜를 선택하면 정정되며, 다른 항목만 저장하면 기존 값은 유지됩니다. 기존 시급·배정 기간과 승인 수당은 유지됩니다.`;
    }
    contactInput.value = emp.contact || "";
    const emailInput = formContainer.querySelector<HTMLInputElement>("#edit-email")!;
    emailInput.value = emp.email || "";

    if (isBp) {
      empTypeSelect.value = "BP";
    } else if (emp.employmentType === "계약" || emp.employmentType === "계약직") {
      empTypeSelect.value = "계약";
    } else {
      empTypeSelect.value = "정규";
    }

    if (emp.rank) {
      rankSelect.value = emp.rank;
    }

    statusSelect.value = emp.status;
    if(emp.employmentPeriods){hireInput.readOnly=true;formContainer.querySelector<HTMLElement>("#hint-edit-hire-date")!.textContent="재입사 이력이 있어 최초 입사일을 유지합니다. 새 재입사일·시급·배정은 직원 상세의 재입사 또는 예약 변경에서 확인해 주세요.";}
    if(emp.scheduledRehire){statusSelect.disabled=true;empTypeSelect.disabled=true;}
    if (emp.status === "retired") {
      retireInput.disabled = false;
      retireInput.classList.remove("wf-disabled-input");
      retireInput.value = emp.retireDate || "";
    } else {
      retireInput.disabled = true;
      retireInput.classList.add("wf-disabled-input");
      retireInput.value = "";
    }

    statusSelect.addEventListener("change", () => {
      if (statusSelect.value === "retired") {
        retireInput.disabled = false;
        retireInput.classList.remove("wf-disabled-input");
        if (!retireInput.value) retireInput.value = this.todayStr;
      } else {
        retireInput.disabled = true;
        retireInput.classList.add("wf-disabled-input");
        retireInput.value = "";
      }
      updateRetirementNotice();
    });

    updateRetirementNotice();
    this.dialog.open({
      id: "modal-edit-employee",
      title: `기본정보 수정 (${emp.name})`,
      width: "520px",
      content: formContainer,
      initialFocusSelector: "#edit-name",
      triggerElement: triggerBtn,
      buttons: [
        {
          id: "btn-cancel-edit",
          label: "취소",
          variant: "secondary",
          onClick: () => this.dialog.close()
        },
        {
          id: "btn-submit-edit",
          label: "저장",
          variant: "primary",
          onClick: async () => {
            const empType = empTypeSelect.value;
            const rankVal = rankSelect.value;
            const contactVal = contactInput.value.trim();
            if (!emailInput.checkValidity()) { emailInput.reportValidity(); return; }
            const statusVal = statusSelect.value as "active" | "leave" | "retired";
            const retireVal = retireInput.value.trim();
            const hireVal = hireInput.value.trim();
            const hireDateChanged = hireVal !== initialHireInputValue;
            const hireError = formContainer.querySelector<HTMLElement>("#err-edit-hire-date")!;
            hireError.classList.add("wf-hidden");
            const globalErr = formContainer.querySelector<HTMLElement>("#edit-global-error")!;

            const val = validateEmployeeFormInput(
              {
                employeeCode: emp.employeeCode,
                name: nameInput.value,
                employmentType: empType,
                rank: rankVal,
                status: statusVal,
                hireDate: hireDateChanged ? hireVal : undefined,
                retireDate: retireVal,
                retirementHireDate: hireVal
              },
              this.todayStr,
              true
            );

            if (!val.valid) {
              if (val.errors.hireDate) {
                hireError.textContent = val.errors.hireDate;
                hireError.classList.remove("wf-hidden");
              }
              if (val.errors.name) {
                const el = formContainer.querySelector<HTMLElement>("#err-edit-name")!;
                el.textContent = val.errors.name;
                el.classList.remove("wf-hidden");
              }
              if (val.errors.retireDate) {
                const el = formContainer.querySelector<HTMLElement>("#err-edit-retire-date")!;
                el.textContent = val.errors.retireDate;
                el.classList.remove("wf-hidden");
              }
              return;
            }

            const payload: EmployeeUpsertInput = {
              id: emp.id,
              employeeCode: emp.employeeCode,
              name: nameInput.value.trim(),
              employmentType: empType,
              rank: isEmployeeRank(rankVal) ? rankVal : undefined,
              status: statusVal,
              retireDate: statusVal === "retired" ? retireVal : undefined,
              contact: contactVal || undefined,
              email: emailInput.value.trim(),
              hireDate: hireDateChanged ? hireVal : undefined
            };

            const dialogToken = this.dialog.captureToken();
            this.dialog.setProcessing(true, "저장 중...", dialogToken);
            try {
              const res = await this.onSave(payload);
            if (!this.dialog.isCurrent(dialogToken)) return;
              if (res.ok) {
                this.dialog.close();
                this.onSuccess();
                if(res.employee?.retirementChange)showRetirementResult(this.dialog,res.employee.retirementChange);
              } else {
                globalErr.textContent = res.message || "저장에 실패했습니다.";
                globalErr.classList.remove("wf-hidden");
              }
            } catch (err) {
              globalErr.textContent = err instanceof Error ? err.message : "저장 중 오류가 발생했습니다.";
              globalErr.classList.remove("wf-hidden");
            } finally {
              this.dialog.setProcessing(false, undefined, dialogToken);
            }
          }
        }
      ]
    });
  }

  /** 인력 소프트 삭제 확인 모달 (R11, UI01-D02 DOM 안전 렌더링) */
  public openDeleteModal(emp: EmployeeRecord, triggerBtn?: HTMLElement | null): void {
    const onDelete = this.onDelete;
    if (!onDelete) return;
    const box = document.createElement("div");
    box.className = "wf-flex-col wf-gap-12";

    const banner = document.createElement("div");
    banner.className = "workforce-warning-banner";

    const icon = document.createElement("span");
    icon.className = "material-symbols-outlined wf-icon-18";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "warning";

    const textDiv = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = "주의: ";
    textDiv.appendChild(strong);
    textDiv.appendChild(
      document.createTextNode(
        `인력 '${emp.name}(${emp.employeeCode || "-"})' 정보를 삭제합니다. 소프트 삭제 처리되며, 기존 승인된 근무 실적 및 시급 이력 데이터는 보존됩니다. 삭제를 진행하시겠습니까?`
      )
    );

    banner.appendChild(icon);
    banner.appendChild(textDiv);
    box.appendChild(banner);

    const errEl = document.createElement("div");
    errEl.className = "workforce-form-error wf-hidden";
    errEl.id = "delete-global-error";
    box.appendChild(errEl);

    this.dialog.open({
      id: "modal-delete-confirm",
      title: "인력 삭제 확인",
      width: "440px",
      content: box,
      triggerElement: triggerBtn,
      buttons: [
        {
          id: "btn-cancel-delete",
          label: "취소",
          variant: "secondary",
          onClick: () => this.dialog.close()
        },
        {
          id: "btn-confirm-delete",
          label: "삭제",
          variant: "danger",
          onClick: async () => {
            const dialogToken = this.dialog.captureToken();
            this.dialog.setProcessing(true, "삭제 처리 중...", dialogToken);
            try {
              const res = await onDelete(emp.id);
            if (!this.dialog.isCurrent(dialogToken)) return;
              if (res.ok) {
                this.dialog.close();
                this.onSuccess();
              } else {
                errEl.textContent = res.message || "삭제에 실패했습니다.";
                errEl.classList.remove("wf-hidden");
              }
            } catch (err) {
              errEl.textContent = err instanceof Error ? err.message : "삭제 중 오류가 발생했습니다.";
              errEl.classList.remove("wf-hidden");
            } finally {
              this.dialog.setProcessing(false, undefined, dialogToken);
            }
          }
        }
      ]
    });
  }

  private escape(str: string): string {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }
}
import { createEmployeeHireDateGuidance } from "./employee-hire-date-review";
