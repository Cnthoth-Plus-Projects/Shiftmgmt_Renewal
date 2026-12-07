import { isLegacyUnknownCode, type LegacyEmployeeNumberFile, type LegacyIdentitySummary } from "../../shared/domain/legacy-identity";
import { createButton, el, formatErrorMessage, operationsIcon, sharedDialog, showPromptConfirm } from "./operations-ui";

/** 실제 사번이 확인된 과거 인력만 별도 모달에서 한 번 연결한다. */
export class OperationsLegacyIdentities {
  private generation = 0;
  private destroyed = false;
  private busy = false;
  private identities: LegacyIdentitySummary[] = [];
  private selectedId = "";
  private filterQuery = "";
  private modalToken: number | null = null;
  private drafts = new Map<string, { code: string; reason: string }>();
  private errors = new Map<string, string>();
  private employeeNumberFile: LegacyEmployeeNumberFile | null = null;
  private employeeNumberFileError = "";
  constructor(private container: HTMLElement, private onSessionExpired?: () => void) {}
  public isBusy(): boolean { return this.busy; }
  public destroy(): void {
    this.destroyed = true; this.generation++;
    this.filterQuery = "";
    this.employeeNumberFile = null;
    this.closeModal(); this.drafts.clear(); this.errors.clear();
  }
  private closeModal(): void {
    const token = this.modalToken; this.modalToken = null;
    if (token !== null && sharedDialog.isCurrent(token)) sharedDialog.close();
  }
  public async refresh(openPending = false): Promise<void> {
    if (this.destroyed || this.busy) return;
    const generation = ++this.generation;
    const activeElement = document.activeElement;
    this.container.replaceChildren(el("p", "card-desc", "과거 인력의 사번 연결 내역을 불러오는 중입니다."));
    try {
      const bridge = window.appBridge;
      if (!bridge) throw Error("연결을 확인한 뒤 다시 시도해 주세요.");
      const response = await bridge.listLegacyIdentities();
      if (this.destroyed || generation !== this.generation) return;
      if (!response.ok) {
        if (response.errorCode === "AUTH_SESSION_REQUIRED") { this.closeModal(); this.onSessionExpired?.(); return; }
        throw Error(formatErrorMessage(response, "과거 인력 명부를 불러오지 못했습니다."));
      }
      this.identities = response.data ?? []; this.renderSummary();
      if (openPending && (document.activeElement === document.body || document.activeElement === activeElement)) {
        const pending = this.identities.find(identity => identity.canResolve);
        if (pending) {
          this.selectedId = pending.id;
          this.openModal();
        } else {
          this.container.querySelector<HTMLButtonElement>("#btn-open-legacy-identities")?.focus();
        }
      }
    } catch (error) {
      if (this.destroyed || generation !== this.generation) return;
      this.container.replaceChildren(el("p", "alert-danger", error instanceof Error ? error.message : "과거 명부 조회에 실패했습니다."), createButton("다시 불러오기", "secondary", () => this.refresh()));
    }
  }
  private formatContextPart(values: string[] | undefined, fallback: string, unit: string): string {
    if (!values || values.length === 0) return fallback;
    if (values.length <= 2) return values.join(", ");
    return `${values.slice(0, 2).join(", ")} 외 ${values.length - 2}${unit}`;
  }
  private renderSummary(): void {
    const unresolved = this.identities.filter(identity => identity.canResolve);
    const pending = unresolved.length;
    const pendingEntries = unresolved.reduce((sum, identity) => sum + identity.entryCount, 0);
    const totalEntries = this.identities.reduce((sum, identity) => sum + identity.entryCount, 0);
    this.container.classList.add("legacy-identity-alert");
    this.container.classList.toggle("has-pending", pending > 0);
    const copy = el("div", "legacy-alert-copy"), heading = el("div", "legacy-alert-heading");
    heading.append(operationsIcon(pending ? "info" : "verified"), el("h5", "card-subtitle", pending ? "자동 부여한 임시 사번" : "과거 임시 사번 연결"));
    copy.append(heading);
    if (!this.identities.length) {
      copy.append(el("p", "card-desc", "현재 연결할 과거 임시 사번 기록이 없습니다. 과거 백업을 복원하면 대상 항목이 표시됩니다."));
      this.container.replaceChildren(copy); return;
    }
    copy.append(el(
      "p",
      "card-desc",
      pending
        ? `과거 실적 ${pendingEntries.toLocaleString("ko-KR")}건을 임시 사번으로 조회할 수 있습니다. 새 승인이나 수당 처리가 필요한 항목은 실제 사번을 확인해 주세요.`
        : `모든 과거 임시 사번(${this.identities.length.toLocaleString("ko-KR")}건 · 실적 ${totalEntries.toLocaleString("ko-KR")}건)의 연결을 완료했습니다. 연결 내역은 별도 창에서 확인할 수 있습니다.`
    ));
    const button = createButton(pending ? "임시 사번 확인·수정" : "사번 변경 내역 보기", "secondary", () => { if (!this.busy) this.openModal(); });
    button.id = "btn-open-legacy-identities"; button.prepend(operationsIcon("open_in_new"));
    this.container.replaceChildren(copy, button);
  }
  private openModal(focusFileButton = false): void {
    if (this.destroyed || !this.identities.length) return;
    const pending = this.identities.filter(identity => identity.canResolve).length;
    const selected = this.identities.find(identity => identity.id === this.selectedId) ?? this.identities.find(identity => identity.canResolve) ?? this.identities[0];
    this.selectedId = selected.id;
    const content = el("div", "legacy-identity-workspace"), guidance = el("div", "legacy-identity-guidance");
    guidance.append(operationsIcon("info"), el("p", "", "임시 사번은 사번이 비어 있던 과거 기록을 보관할 때 넣은 번호입니다. 인사팀이나 기존 담당자가 보관하는 명부에서 실제 사번을 직접 확인해 주세요. 연결 전에도 과거 실적과 승인 금액은 유지됩니다."));
    content.append(guidance);
    if (pending > 0) {
      const help = el("details", "legacy-identity-help restore-file-help");
      help.append(el("summary", "", "사번을 찾고 연결하는 방법"));
      const steps = el("ol");
      steps.append(
        el("li", "", "인사팀이나 기존 담당자에게 이름과 실제 사번이 적힌 Excel 명부를 받아 찾기 쉬운 폴더에 저장합니다."),
        el("li", "", "확인할 이름을 고르고 ‘사번 명부 파일 선택’을 누릅니다. 명부에서 찾은 이름과 근무지를 화면의 근무지·근무일 및 예전 근무표와 대조하세요."),
        el("li", "", "같은 직원이 맞으면 ‘이 사번 입력’을 누릅니다. 다른 자료에서 확인한 번호는 ‘실제 사번’ 칸에 직접 입력할 수 있습니다. ‘연결 사유’에는 확인에 사용한 자료를 적습니다."),
        el("li", "", "‘사번 수정 저장’을 누릅니다. 이름과 번호를 한 번 더 보고 맞으면 확인 칸에 연결 두 글자를 입력한 뒤 ‘한 번 연결’을 누르세요. 일치하지 않으면 ‘취소’를 누릅니다."),
        el("li", "", "‘사번 연결 완료’가 보이면 저장된 상태입니다. ‘다음 미확인 항목’을 누르거나 ‘닫기’를 누릅니다. 확인하지 않은 항목은 목록에 남아 나중에 이어서 처리할 수 있습니다.")
      );
      help.appendChild(steps);
      content.appendChild(help);
    }
    const columns = el("div", "legacy-identity-columns"), list = el("div", "legacy-identity-list");
    list.setAttribute("aria-label", "과거 임시 사번 선택");
    list.style.maxHeight = "440px";
    list.style.overflowY = "auto";
    list.style.paddingRight = "4px";
    list.append(el("h3", "legacy-list-title", `미해결 ${pending.toLocaleString("ko-KR")}건 / 전체 ${this.identities.length.toLocaleString("ko-KR")}건`));
    const searchInput = el("input", "form-control legacy-identity-input") as HTMLInputElement;
    searchInput.id = "legacy-identity-filter";
    searchInput.type = "search";
    searchInput.placeholder = "이름·근무일·근무지·사번 검색";
    searchInput.value = this.filterQuery;
    searchInput.disabled = this.busy;
    list.append(searchInput);
    const optionButtons: Array<{ button: HTMLButtonElement; searchText: string }> = [];
    for (const identity of this.identities) {
      const button = el("button", "legacy-identity-option") as HTMLButtonElement;
      button.type = "button";
      button.dataset.legacySelect = identity.id;
      if (identity.workDates?.length) button.dataset.workDates = identity.workDates.join(",");
      if (identity.siteNames?.length) button.dataset.siteNames = identity.siteNames.join(",");
      button.setAttribute("aria-pressed", String(identity.id === selected.id));
      button.disabled = this.busy;
      const top = el("span", "legacy-option-heading"); top.append(el("strong", "", identity.name), this.statusBadge(identity));
      const dateSummary = this.formatContextPart(identity.workDates, "근무일 미확인", "일");
      const siteSummary = this.formatContextPart(identity.siteNames, "근무지 미확인", "곳");
      button.append(
        top,
        el("small", "", `${dateSummary} · ${siteSummary} · 실적 ${identity.entryCount.toLocaleString("ko-KR")}건 · 승인 ${identity.approvedCount.toLocaleString("ko-KR")}건`)
      );
      button.addEventListener("click", () => { if (!this.busy) { this.selectedId = identity.id; this.openModal(); } });
      const searchText = [identity.name, identity.initialCode, identity.employeeCode, ...(identity.workDates ?? []), ...(identity.siteNames ?? [])].join(" ").toLowerCase();
      optionButtons.push({ button, searchText });
      list.append(button);
    }
    const applyFilter = () => {
      const q = this.filterQuery.trim().toLowerCase();
      for (const item of optionButtons) {
        item.button.hidden = Boolean(q && !item.searchText.includes(q));
      }
    };
    applyFilter();
    searchInput.addEventListener("input", () => {
      this.filterQuery = searchInput.value;
      applyFilter();
    });
    const detail = el("section", "legacy-identity-detail"); detail.dataset.legacyIdentity = selected.id;
    const heading = el("div", "legacy-detail-heading"); heading.append(el("h3", "", selected.name), this.statusBadge(selected));
    const detailDates = selected.workDates?.length ? selected.workDates.join(", ") : "기록 없음";
    const detailSites = selected.siteNames?.length ? selected.siteNames.join(", ") : "기록 없음";
    const codes = el("dl", "legacy-employee-codes");
    codes.append(
      el("dt", "", isLegacyUnknownCode(selected.initialCode) ? "처음 부여된 임시 사번" : "처음 기록된 사번"),
      el("dd", "legacy-initial-code", selected.initialCode)
    );
    if (selected.initialCode !== selected.employeeCode) {
      codes.append(el("dt", "", "현재 사번"), el("dd", "legacy-saved-code", selected.employeeCode));
    }
    detail.append(heading, codes, el("p", "legacy-work-context", `근무일: ${detailDates} · 근무지: ${detailSites}`));
    const metrics = el("div", "legacy-identity-metrics");
    for (const [label, count] of [["보존된 과거 실적", selected.entryCount], ["본인 승인 기록", selected.approvedCount]] as const) {
      const metric = el("div", "legacy-identity-metric"); metric.append(el("span", "", label), el("strong", "", `${count.toLocaleString("ko-KR")}건`)); metrics.append(metric);
    }
    detail.append(metrics);
    if (selected.canResolve) {
      const draft = this.drafts.get(selected.id) ?? { code: "", reason: "" }; this.drafts.set(selected.id, draft);
      const code = el("input", "form-control legacy-identity-input"); code.id = `legacy-code-${selected.id}`;
      code.placeholder = "인력 관리에 등록된 실제 사번"; code.value = draft.code; code.autocomplete = "off"; code.disabled = this.busy;
      const reason = el("textarea", "form-control legacy-identity-input"); reason.id = `legacy-reason-${selected.id}`;
      reason.maxLength = 500; reason.rows = 3; reason.placeholder = "사번을 확인한 근거 또는 연결 사유를 입력하세요"; reason.value = draft.reason; reason.disabled = this.busy;
      for (const [label, input] of [["실제 사번", code], ["연결 사유", reason]] as const) {
        const group = el("div", "legacy-identity-field"), labelEl = el("label", "", label); labelEl.htmlFor = input.id;
        group.append(labelEl, input); detail.append(group);
      }
      detail.append(this.renderEmployeeNumberFile(selected, code));
      code.addEventListener("input", () => { draft.code = code.value; }); reason.addEventListener("input", () => { draft.reason = reason.value; });
      const warning = el("div", "legacy-identity-caution");
      warning.append(operationsIcon("shield"), el("p", "", "‘인력 관리’에 같은 이름과 실제 사번이 등록되어 있어야 합니다. 없는 직원이면 이 창을 닫고 ‘인력 관리’에서 먼저 등록한 뒤 돌아오세요. 연결은 한 번만 가능하며 근무 내용과 승인 금액은 보존됩니다.")); detail.append(warning);
    } else {
      const done = el("div", "legacy-resolution-result"); done.append(operationsIcon("check_circle"), el("strong", "", "사번 연결 완료"));
      if (selected.resolution) done.append(el("p", "", `${selected.resolution.resolvedAt.slice(0, 10)} · 담당 ${selected.resolution.actorName}`), el("p", "", `연결 사유: ${selected.resolution.reason}`));
      else done.append(el("p", "", "기존 직원 명부의 사번으로 연결됐습니다."));
      detail.append(done);
    }
    const next = this.identities.slice(this.identities.indexOf(selected) + 1).find(identity => identity.canResolve)
      ?? this.identities.find(identity => identity.canResolve && identity.id !== selected.id);
    if (next) {
      const nextButton = createButton("다음 미확인 항목", "secondary", () => {
        this.selectedId = next.id;
        this.filterQuery = "";
        this.openModal();
      });
      nextButton.disabled = this.busy;
      detail.append(nextButton);
    }
    const error = el("p", "legacy-identity-error", this.errors.get(selected.id) ?? ""); error.id = "legacy-identity-error"; error.setAttribute("role", "alert");
    detail.append(error); columns.append(list, detail); content.append(columns);
    sharedDialog.open({
      id: "operations-legacy-identities-modal", title: "임시 사번 확인·수정", width: "960px", content,
      triggerElement: this.container.querySelector<HTMLElement>("#btn-open-legacy-identities"),
      initialFocusSelector: selected.canResolve ? (focusFileButton ? "#btn-select-legacy-employee-number-file" : `#legacy-code-${selected.id}`) : "#btn-close-legacy-identities",
      buttons: [
        { id: "btn-close-legacy-identities", label: "닫기", onClick: () => this.closeModal(), disabled: this.busy },
        { id: "btn-resolve-legacy-identity", label: selected.canResolve ? "사번 수정 저장" : "수정 완료", variant: "primary", disabled: this.busy || !selected.canResolve, onClick: () => this.confirm(selected) }
      ], onClose: () => { this.modalToken = null; }
    });
    this.modalToken = sharedDialog.captureToken();
    if (this.busy) sharedDialog.setProcessing(true, "사번을 연결하고 있습니다. 잠시 기다려 주세요.", this.modalToken);
  }
  private renderEmployeeNumberFile(identity: LegacyIdentitySummary, code: HTMLInputElement): HTMLElement {
    const section = el("section", "legacy-employee-number-file");
    const button = createButton("사번 명부 파일 선택", "secondary", () => this.selectEmployeeNumberFile());
    button.id = "btn-select-legacy-employee-number-file";
    button.disabled = this.busy;
    section.append(
      el("h4", "", "별도 명부에서 실제 사번 찾기"),
      el("p", "", "이름과 사번이 적힌 Excel 파일(.xlsx 또는 .xlsm)을 선택하세요. 파일을 읽어도 사번은 연결되지 않습니다."),
      button,
    );
    if (this.employeeNumberFileError) {
      const error = el("p", "legacy-identity-error", this.employeeNumberFileError);
      error.setAttribute("role", "alert");
      section.append(error);
    }
    const file = this.employeeNumberFile;
    if (!file) return section;

    const name = identity.name.trim().normalize("NFC");
    const matches = file.rows.filter(row => row.employeeName.normalize("NFC") === name);
    const status = el("p", "", `${file.fileName} · ‘${identity.name}’ ${matches.length.toLocaleString("ko-KR")}행`);
    status.setAttribute("role", "status");
    section.append(status);
    if (!matches.length) {
      section.append(el("p", "", "명부에서 같은 이름을 찾지 못했습니다. 다른 명부를 선택하거나 다른 인사 자료에서 확인한 실제 사번을 아래 칸에 직접 입력하세요."));
      return section;
    }
    if (matches.length > 1) {
      section.append(el("p", "", "이름이 같은 행이 여러 개 있습니다. 명부의 시트·행과 근무지를 원본 자료에서 확인한 뒤 해당 직원의 사번을 고르세요."));
    }
    const list = el("ul", "legacy-employee-number-matches");
    for (const match of matches) {
      const item = el("li");
      const origin = `${match.worksheet} 시트 ${match.rowNumber}행${match.siteName ? ` · ${match.siteName}` : ""}`;
      const useCode = createButton("이 사번 입력", "secondary", () => {
        code.value = match.employeeCode;
        code.dispatchEvent(new Event("input"));
        code.focus();
      });
      useCode.setAttribute("aria-label", `이 사번 입력 · ${match.employeeCode} · ${origin}`);
      useCode.disabled = this.busy;
      item.append(el("span", "", `${match.employeeCode} · ${origin}`), useCode);
      list.append(item);
    }
    section.append(list);
    return section;
  }
  private async selectEmployeeNumberFile(): Promise<void> {
    const token = this.modalToken, bridge = window.appBridge;
    if (this.destroyed || this.busy || token === null || !bridge) return;
    this.busy = true;
    sharedDialog.setProcessing(true, "사번 명부 파일을 선택해 주세요.", token);
    let shouldRender = false;
    try {
      const response = await bridge.selectLegacyEmployeeNumberFile();
      if (this.destroyed || !sharedDialog.isCurrent(token)) return;
      if (!response.ok && response.errorCode === "AUTH_SESSION_REQUIRED") {
        sharedDialog.setProcessing(false, undefined, token);
        this.closeModal();
        this.onSessionExpired?.();
        return;
      }
      if (!response.ok) throw new Error(formatErrorMessage(response, "사번 명부를 읽지 못했습니다."));
      if (!response.data) return;
      this.employeeNumberFile = response.data;
      this.employeeNumberFileError = "";
      shouldRender = true;
    } catch (error) {
      this.employeeNumberFileError = error instanceof Error ? error.message : "사번 명부를 읽지 못했습니다.";
      shouldRender = true;
    } finally {
      this.busy = false;
      if (!this.destroyed && sharedDialog.isCurrent(token)) {
        sharedDialog.setProcessing(false, undefined, token);
        if (shouldRender) this.openModal(true);
      }
    }
  }
  private statusBadge(identity: LegacyIdentitySummary): HTMLElement {
    return el("span", `legacy-identity-status ${identity.canResolve ? "is-pending" : "is-resolved"}`, identity.canResolve ? "확인 필요" : "연결 완료");
  }
  private confirm(identity: LegacyIdentitySummary): void {
    if (this.destroyed || this.busy || !identity.canResolve) return;
    const draft = this.drafts.get(identity.id), employeeCode = draft?.code.trim(), reason = draft?.reason.trim();
    if (!employeeCode || !reason) {
      this.errors.set(identity.id, "실제 사번과 연결 사유를 모두 입력해 주세요.");
      const message = document.getElementById("legacy-identity-error"); if (message) message.textContent = this.errors.get(identity.id)!; return;
    }
    this.errors.delete(identity.id); const generation = this.generation; this.busy = true;
    showPromptConfirm({
      title: "과거 인력의 사번 연결", requiredText: "연결", confirmLabel: "한 번 연결",
      message: `${identity.name}의 과거 기록을 실제 사번 ${employeeCode}로 연결합니다.`,
      warningText: "같은 이름으로 등록된 인력인지 확인하세요. 완료 후 다시 연결할 수 없으며, 완료한 뒤 JSON 백업을 새로 저장하세요.",
      onCancel: () => { this.busy = false; this.modalToken = null; queueMicrotask(() => { if (!this.destroyed && generation === this.generation) this.openModal(); }); },
      onConfirm: () => this.resolve(identity, employeeCode, reason, generation)
    });
    this.modalToken = sharedDialog.captureToken();
  }
  private async resolve(identity: LegacyIdentitySummary, employeeCode: string, reason: string, generation: number): Promise<void> {
    if (this.destroyed || generation !== this.generation) { this.busy = false; return; }
    this.openModal(); const token = this.modalToken;
    try {
      const response = await window.appBridge!.resolveLegacyIdentity({ identityId: identity.id, employeeCode, reason, confirmationText: "연결" });
      if (this.destroyed || generation !== this.generation) return;
      if (!response.ok) {
        if (response.errorCode === "AUTH_SESSION_REQUIRED") { this.closeModal(); this.onSessionExpired?.(); return; }
        this.errors.set(identity.id, formatErrorMessage(response, "연결에 실패했습니다. 입력한 실제 사번을 확인해 주세요."));
      } else { this.identities = response.data; this.drafts.delete(identity.id); this.errors.delete(identity.id); this.renderSummary(); }
    } catch (error) {
      if (!this.destroyed && generation === this.generation) this.errors.set(identity.id, error instanceof Error ? error.message : "연결에 실패했습니다. 다시 시도해 주세요.");
    } finally {
      this.busy = false;
      if (!this.destroyed && generation === this.generation && token !== null && sharedDialog.isCurrent(token)) this.openModal();
    }
  }
}
