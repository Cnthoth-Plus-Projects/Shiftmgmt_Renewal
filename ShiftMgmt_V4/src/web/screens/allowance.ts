import { PayoutDialog } from "./allowance-payout";
import { payday, regularPayday, payoutGroups, payoutDiscrepancy } from "../../shared/domain/allowance-payout";
import type { AuthSession } from "../../shared/domain/model";
import { canPerformAction } from "../../shared/domain/authorization";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import type {
  AllowanceApprovalRecord,
  AllowanceProposalApprovalRecord,
} from "../../shared/domain/allowance-workflow";
import { allowanceDocumentFolderSettings, type AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import type { BrowserAppBridge } from "../bridge/app-bridge";
import {
  type AllowanceFilterState,
  type AllowanceTabId,
  calculateAllowanceKpi,
  compareAllowanceRows,
  computeAllowanceDataFingerprint,
  matchAllowanceRow,
} from "./allowance-model";
import {
  escapeHtml,
  renderAllowanceKpiBar,
  renderAllowanceToolbar,
} from "./allowance-view";
import { AllowanceTable } from "./allowance-table";
import { AllowanceDetailPanel } from "./allowance-detail";
import { AllowanceActionManager } from "./allowance-actions";
import { AllowanceProposalManager } from "./allowance-proposal";
import { AllowanceHistoryView } from "./allowance-history";

import { guideButton, guideDetails, guidePanel, guideSteps, type OpenWorkflow, type WorkflowTarget } from "./workflow-guide";
import { getSeoulMonthContext } from "./home-model";
import { MonthCloseDialog } from "./month-close";

export interface AllowanceScreenOptions {
  documentMonth?: string;
  proposalId?: string;
  fileNotice?: string;
  reprintFormat?: import("../../shared/domain/allowance-document").AllowanceDocumentExportFormat;
  guide?: Extract<WorkflowTarget, {menu: "allowance-calc"}>;
  onOpenWorkflow?: OpenWorkflow;
  container: HTMLElement;
  session: AuthSession;
  onSessionExpired?: () => void;
  initialTab?: AllowanceTabId;
  onTabChange?: (tab: AllowanceTabId) => void;
}

export class AllowanceScreen {
  private payout = new PayoutDialog();
  private monthClose = new MonthCloseDialog();
  private documentMonth?: string;
  private container: HTMLElement;
  private session: AuthSession;
  private onSessionExpired?: () => void;
  private onTabChange?: AllowanceScreenOptions["onTabChange"];
  private sessionExpiredHandled = false;

  private bridge: BrowserAppBridge;
  private actionManager: AllowanceActionManager;
  private proposalManager: AllowanceProposalManager;
  private historyView: AllowanceHistoryView;

  private table: AllowanceTable | null = null;
  private detailPanel: AllowanceDetailPanel | null = null;

  private isDestroyed = false;
  private generationId = 0;
  private poll: ReturnType<typeof setInterval> | null = null;
  private loadingPromise: Promise<void> | null = null;
  private hasInitialRender = false;
  private initialMonthResolved = false;
  private lastFingerprint = "";

  private activeTab: AllowanceTabId = "results";
  private filter: AllowanceFilterState = {
    scheduleMonth: "",
    workMonth: "",
    siteName: "all",
    statusFilter: "all",
    status: "all",
    workType: "all",
    payoutType: "all",
    searchQuery: "",
    density: "normal",
  };

  private allRows: AllowanceCalculationResultRecord[] = [];
  private historyRows: AllowanceCalculationResultRecord[] = [];
  private approvalHistory: AllowanceApprovalRecord[] = [];
  private proposalHistory: AllowanceProposalApprovalRecord[] = [];
  private exportHistory: AllowanceDocumentExportRecord[] = [];

  private loadError?: string;
  private secondaryErrorMessage?: string;
  private openWorkflow?: OpenWorkflow;
  private fromHome = false;
  private selectedRowId: string | null = null;
  private checkedRowIds: Set<string> = new Set();
  private availableSites: string[] = [];
  private availableMonths: string[] = [];

  constructor(options: AllowanceScreenOptions) {
    this.container = options.container;
    this.session = options.session;
    this.onSessionExpired = options.onSessionExpired;
    this.onTabChange = options.onTabChange;
    this.openWorkflow = options.onOpenWorkflow;
    this.historyView = new AllowanceHistoryView(
      this.session.role === "admin" && this.openWorkflow
        ? kind => this.openWorkflow?.({ menu: "operations", setting: allowanceDocumentFolderSettings[kind] })
        : undefined
    );
    this.fromHome = Boolean(options.guide?.fromHome);
    this.documentMonth = options.documentMonth;
    this.historyView.focusProposalId = options.proposalId;
    this.historyView.fileNotice = options.fileNotice;
    this.historyView.reprintFormat = options.reprintFormat;
    if (options.guide) {
      this.filter.siteName = options.guide.siteName ?? "all";
      this.filter.searchQuery = options.guide.employeeCode ?? "";
      this.filter.workMonth = this.filter.scheduleMonth = options.guide.month;
      this.filter.status = this.filter.statusFilter = options.guide.status;
      this.initialMonthResolved = true;
    }
    if (options.initialTab) {
      this.activeTab = options.initialTab;
    }

    const rawBridge = (window as unknown as { appBridge: BrowserAppBridge }).appBridge;
    this.bridge = new Proxy(rawBridge, {
      get: (target: BrowserAppBridge, prop: string | symbol) => {
        const member = Reflect.get(target, prop);
        if (typeof member !== "function") return member;
        return async (...args: unknown[]) => {
          if (this.isDestroyed) {
            return { ok: false, errorCode: "SCREEN_CLOSED", message: "화면이 닫혔습니다." };
          }
          const result = (await Reflect.apply(member, target, args)) as {
            ok?: boolean;
            errorCode?: string;
          };
          if (
            !this.isDestroyed &&
            !this.sessionExpiredHandled &&
            result?.ok === false &&
            result.errorCode === "AUTH_SESSION_REQUIRED"
          ) {
            this.sessionExpiredHandled = true;
            this.destroy();
            this.onSessionExpired?.();
          }
          return result;
        };
      },
    });

    this.actionManager = new AllowanceActionManager(this.bridge);
    this.proposalManager = new AllowanceProposalManager(this.bridge,canPerformAction(this.session.role,"allowance-approval"));
    this.historyView.onReprint = (record,format) => void this.reprintProposal(record,format);
    this.historyView.setOnNavigateCalculation(calcId => this.handleNavigateToCalculation(calcId));
  }

  public isBusy(): boolean {
    return this.payout.busy || this.actionManager.getBusy() || this.proposalManager.getBusy();
  }

  private closeOwnedDialogs(): void {
    if (!this.payout.busy) this.payout.close();
    this.historyView.deactivate();
    if (!this.actionManager.getBusy()) {
      this.actionManager.closeAll();
    }
    if (!this.proposalManager.getBusy()) {
      this.proposalManager.closeAll();
    }
  }

  private isUserInteractingWithInput(): boolean {
    const active = document.activeElement;
    if (!active || !this.container.contains(active)) return false;
    const tag = active.tagName;
    return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
  }

  public render(): void {
    if (this.isDestroyed) return;

    this.container.innerHTML = `
      <div class="allowance-screen" id="allowance-screen-root" aria-busy="false">
        <div id="allowance-kpi-container"></div>
        <div id="allowance-toolbar-container"></div>
        <div id="allowance-workflow-guide"></div>
        <div id="allowance-body-container"></div>
      </div>
    `;

    if (this.fromHome) this.container.querySelector("#allowance-kpi-container")?.before(guideButton("홈의 할 일로 돌아가기", () => this.openWorkflow?.({menu: "home"})));
    const canReview = canPerformAction(this.session.role, "allowance-approval");

    this.table = new AllowanceTable({
      onSelectRow: (rowId: string) => this.handleSelectRow(rowId),
      onToggleRow: (rowId: string, checked: boolean) => this.handleToggleRow(rowId, checked),
      onToggleAll: (checked: boolean) => this.handleToggleAll(checked),
      onPageChange: () => this.handleTablePageChange(),
    });

    this.detailPanel = new AllowanceDetailPanel({
      canReview,
      onApprove: (row: AllowanceCalculationResultRecord) => void this.handleApproveSingle(row),
      onReject: (row: AllowanceCalculationResultRecord) => void this.handleRejectSingle(row),
      onSetEarlyPayout: (row: AllowanceCalculationResultRecord) =>
        void this.handleSetEarlyPayout(row),
      onExportDocuments: (row: AllowanceCalculationResultRecord) =>
        void this.handleExportSingle(row),
    });

    // 5초 자동 조회 (입력·모달·공용팝업·처리 중이 아닐 때만 수행)
    this.poll = setInterval(() => {
      if (
        !this.isDestroyed &&
        !this.loadingPromise &&
        !this.isBusy() &&
        !this.actionManager.isOpen() &&
        !this.proposalManager.isOpen() &&
        !document.querySelector(".workforce-modal-overlay") &&
        !document.querySelector(".ui-control-popup") &&
        !this.isUserInteractingWithInput()
      ) {
        void this.loadData(false);
      }
    }, 5000);

    void this.loadData(true);
  }

  public async loadData(forceRefresh = false): Promise<void> {
    if (this.isDestroyed) return;
    if (this.loadingPromise) {
      await this.loadingPromise;
      return;
    }

    this.loadingPromise = this.fetchDataInternal(forceRefresh);
    try {
      await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  private async fetchDataInternal(forceRefresh: boolean): Promise<void> {
    const currentGen = ++this.generationId;
    const rootEl = this.container.querySelector<HTMLElement>("#allowance-screen-root");
    if (rootEl && forceRefresh) rootEl.setAttribute("aria-busy", "true");

    try {
      // 5개 API 병렬 조회 (UI06-D07, S16, N08: 각 오류를 개별 보존, ok:false를 []로 은폐 금지)
      const [resResults, resHistory, resApprovals, resProposals, resExports] =
        await Promise.all([
          this.bridge.listCalculationResults(),
          this.bridge.listCalculationHistory(),
          this.bridge.listAllowanceApprovalHistory(),
          this.bridge.listAllowanceProposalApprovals(),
          this.bridge.listAllowanceDocumentExports(),
        ]);

      if (this.isDestroyed || currentGen !== this.generationId) return;

      const secondaryErrors: string[] = [];

      if (!resResults.ok) {
        this.loadError = resResults.message || "수당 계산 결과를 불러오지 못했습니다.";
      } else {
        this.loadError = undefined;
        this.allRows = resResults.data || [];
      }

      if (!resHistory.ok) {
        secondaryErrors.push(`계산 이력: ${resHistory.message || "조회 실패"}`);
      } else {
        this.historyRows = resHistory.data || [];
      }

      if (!resApprovals.ok) {
        secondaryErrors.push(`검토 이력: ${resApprovals.message || "조회 실패"}`);
      } else {
        this.approvalHistory = resApprovals.data || [];
      }

      if (!resProposals.ok) {
        secondaryErrors.push(`품의 이력: ${resProposals.message || "조회 실패"}`);
      } else {
        this.proposalHistory = resProposals.data || [];
      }

      if (!resExports.ok) {
        secondaryErrors.push(`출력 이력: ${resExports.message || "조회 실패"}`);
      } else {
        this.exportHistory = resExports.data || [];
      }

      this.secondaryErrorMessage =
        secondaryErrors.length > 0 ? secondaryErrors.join(" / ") : undefined;

      const freshIds = new Set(this.allRows.map(r => r.id));

      this.historyView.updateData({
        currentResultIds: freshIds,
        calculations: {
          data: resHistory.ok ? resHistory.data || [] : undefined,
          error: !resHistory.ok ? resHistory.message || "계산 이력 조회 실패" : undefined,
        },
        reviews: {
          data: resApprovals.ok ? resApprovals.data || [] : undefined,
          error: !resApprovals.ok ? resApprovals.message || "검토 이력 조회 실패" : undefined,
        },
        proposals: {
          data: resProposals.ok ? resProposals.data || [] : undefined,
          error: !resProposals.ok ? resProposals.message || "품의 이력 조회 실패" : undefined,
        },
        exports: {
          data: resExports.ok ? resExports.data || [] : undefined,
          error: !resExports.ok ? resExports.message || "출력 이력 조회 실패" : undefined,
        },
      });

      if (resResults.ok) {
        // 재조회 시 유효 ID 교집합 유지 (R05)
        for (const checkedId of Array.from(this.checkedRowIds)) {
          if (!freshIds.has(checkedId)) {
            this.checkedRowIds.delete(checkedId);
          }
        }

        // 근무월 및 근무지 옵션 갱신 (오류 시 월 자동추정을 성공처럼 덮어쓰지 않음 — §6.1 item 1)
        this.collectAvailableOptions();

        if (!this.initialMonthResolved && this.availableMonths.length > 0) {
          this.filter.workMonth = this.availableMonths[0];
          this.filter.scheduleMonth = this.availableMonths[0];
          this.initialMonthResolved = true;
        }
      }

      const errorsKey = `${this.loadError || ""}::${this.secondaryErrorMessage || ""}`;
      const fingerprint = computeAllowanceDataFingerprint({
        results: this.allRows,
        historyCount: this.historyRows.length,
        reviewCount: this.approvalHistory.length,
        proposalCount: this.proposalHistory.length,
        exportCount: this.exportHistory.length,
        errorsKey,
      });

      if (!forceRefresh && this.hasInitialRender && fingerprint === this.lastFingerprint) {
        return;
      }

      this.lastFingerprint = fingerprint;
      this.hasInitialRender = true;
      this.updateScreen();
    } catch (err: unknown) {
      if (this.isDestroyed || currentGen !== this.generationId) return;
      this.loadError = err instanceof Error ? err.message : "데이터 조회 중 예외가 발생했습니다.";
      this.lastFingerprint = "";
      this.updateScreen();
    } finally {
      if (!this.isDestroyed && rootEl) {
        rootEl.setAttribute("aria-busy", "false");
      }
    }
  }

  private collectAvailableOptions(): void {
    const monthsSet = new Set<string>();
    const sitesSet = new Set<string>();

    for (const r of this.allRows) {
      if (r.workDate) monthsSet.add(r.workDate.slice(0, 7));
      if (r.siteName) sitesSet.add(r.siteName);
    }
    for (const h of this.approvalHistory) {
      if (h.workMonth) monthsSet.add(h.workMonth);
      if (h.siteName) sitesSet.add(h.siteName);
    }

    this.availableMonths = Array.from(monthsSet).sort().reverse();
    this.availableSites = Array.from(sitesSet).sort((a, b) =>
      a.localeCompare(b, "ko", { numeric: true })
    );

    if (this.availableMonths.length === 0) {
      const now = new Date();
      const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      this.availableMonths = [currentMonth];
    }
  }

  private updateScreen(): void {
    if (this.isDestroyed) return;

    const kpiContainer = this.container.querySelector<HTMLElement>("#allowance-kpi-container");
    const toolbarContainer = this.container.querySelector<HTMLElement>(
      "#allowance-toolbar-container"
    );
    const bodyContainer = this.container.querySelector<HTMLElement>("#allowance-body-container");

    if (!toolbarContainer || !bodyContainer) return;

    const canReview = canPerformAction(this.session.role, "allowance-approval");

    const filtered = this.loadError
      ? []
      : this.allRows
          .filter(r => matchAllowanceRow(r, this.filter))
          .sort(compareAllowanceRows);

    if (kpiContainer) {
      const kpi = calculateAllowanceKpi(filtered, this.checkedRowIds);
      renderAllowanceKpiBar(kpiContainer, kpi);
    }

    renderAllowanceToolbar(toolbarContainer, {
      filter: this.filter,
      availableMonths: [...new Set([this.filter.workMonth, ...this.availableMonths].filter((month): month is string => Boolean(month)))].sort().reverse(),
      availableSites: this.availableSites,
      activeTab: this.activeTab,
      hasError: !!this.loadError,
      errorMessage: this.loadError,
      secondaryErrorMessage: this.secondaryErrorMessage,
      canReview,
      checkedCount: this.checkedRowIds.size,
      onFilterChange: (newFilter: Partial<AllowanceFilterState>) => {
        if (this.isBusy()) return;
        this.closeOwnedDialogs();
        this.filter = { ...this.filter, ...newFilter };
        if (newFilter.workMonth !== undefined) {
          this.filter.scheduleMonth = newFilter.workMonth;
        } else if (newFilter.scheduleMonth !== undefined) {
          this.filter.workMonth = newFilter.scheduleMonth;
        }
        this.checkedRowIds.clear();
        this.table?.resetPage();
        this.updateScreen();
      },
      onTabChange: (tabId: AllowanceTabId) => {
        if (this.isBusy()) return;
        this.closeOwnedDialogs();
        this.activeTab = tabId;
        this.onTabChange?.(tabId);
        this.updateScreen();
      },
      onRefresh: () => void this.loadData(true),
      onCheckMonth: () => {
        if (this.isBusy() || !this.openWorkflow) return;
        const month = this.activeTab === "exports" || this.activeTab === "proposals"
          ? this.documentMonth ?? this.filter.workMonth : this.filter.workMonth;
        this.monthClose.open(month, this.openWorkflow, this.onSessionExpired,this.session.role);
      },
      onOpenPayout: () => void this.openPayout(),
      retirementCount: new Set(this.allRows.filter(r => r.status === "approved" && r.retirementDue &&
        !r.earlyPayoutDate && !r.supplemental).map(r => r.employeeCode)).size,
      onOpenProposalModal: () => void this.handleOpenProposalModal(),
      onBatchApprove: () => void this.handleBatchApprove(),
      onBatchReject: () => void this.handleBatchReject(),
      onBatchExport: () => void this.handleBatchExport(),
    });

    const guideMount = this.container.querySelector<HTMLElement>("#allowance-workflow-guide")!;
    guideMount.replaceChildren();
    if (this.activeTab === "results" || this.activeTab === "overview") {
      this.historyView.deactivate();
      // Keep the measured page height stable while selecting rows.
      if (this.hasInitialRender && !this.loadError) this.renderResultsGuide(guideMount, filtered);
      this.renderResultsTab(bodyContainer, filtered);
    } else if (this.activeTab === "calculations") {
      this.historyView.renderCalculationsTab(bodyContainer);
    } else if (this.activeTab === "reviews" || this.activeTab === "history") {
      this.historyView.renderReviewsTab(bodyContainer);
    } else if (this.activeTab === "exports" || this.activeTab === "proposals") {
      this.historyView.renderExportsTab(bodyContainer, this.documentMonth);
      if (this.documentMonth) {
        guidePanel(guideMount, this.documentMonth + " 품의 및 출력 이력만 표시합니다.",
          guideButton("전체 이력 보기", () => { this.documentMonth = undefined; this.updateScreen(); }));
      } else if (this.hasInitialRender && !this.loadError && !this.secondaryErrorMessage) {
        this.renderFirstProposalGuide(guideMount, canReview);
      }
    }
  }

  private renderFirstProposalGuide(container: HTMLElement, canReview: boolean): void {
    const month = getSeoulMonthContext().yearMonth;
    if (this.proposalHistory.some(record => record.workMonth === month) || this.exportHistory.some(record => record.workMonth === month)) return;
    const titleText = this.proposalHistory.length || this.exportHistory.length ? "이번 달 수당 품의 준비" : "첫 수당 품의 준비";
    const [year, monthNumber] = month.split("-");
    const rows = this.allRows.filter(row => row.workDate.slice(0, 7) === month);
    const approved = rows.filter(row => row.status === "approved").length;
    const pending = rows.filter(row => row.status === "pending").length;
    const step = approved ? 2 : rows.length ? 1 : 0;
    const section = document.createElement("section");
    section.className = "proposal-start-guide";
    section.setAttribute("aria-labelledby", "proposal-start-title");
    section.innerHTML = `
      <header><h2 id="proposal-start-title">${titleText}</h2><span>${year}년 ${Number(monthNumber)}월</span></header>`;
    const details = guideDetails("품의서 작성 순서");
    details.append(guideSteps(["실적 접수", "수당 검토", "품의서 작성"], step, "수당 품의 순서"));
    let title: string, description: string, button: HTMLButtonElement;
    if (approved) {
      title = `품의서에 담을 수당이 ${approved}건 있습니다`;
      description = canReview ? "직원을 선택한 뒤 미리보기에서 근무월과 지급액을 확인하세요." : "대상자와 지급액을 확인할 수 있습니다. 결재는 승인 담당자에게 요청하세요.";
      button = guideButton(canReview ? "품의할 수당 선택하기" : "품의할 수당 보기", () => this.showMonthResults(month, "approved"));
    } else if (pending) {
      title = `검토를 기다리는 수당이 ${pending}건 있습니다`;
      description = canReview ? "목록에서 직원별 금액을 확인하고 검토 승인하면 품의서를 만들 수 있습니다." : "직원별 금액을 확인한 뒤 승인 담당자에게 수당 검토를 요청하세요.";
      button = guideButton(canReview ? "수당 금액 검토하기" : "검토 대기 수당 보기", () => this.showMonthResults(month, "pending"));
    } else if (rows.length) {
      title = "이번 달에 새로 품의할 수당이 없습니다";
      description = "수당 목록에서 각 항목의 처리 상태와 금액을 확인하세요.";
      button = guideButton("이번 달 수당 내역 보기", () => this.showMonthResults(month, "all"));
    } else {
      title = "이번 달에 계산된 수당이 없습니다";
      description = "첫 실적 엑셀을 넣는 방법을 따라 하세요. 이미 접수한 실적이 있으면 같은 달 목록에서 확인할 수 있습니다.";
      button = this.openWorkflow
        ? guideButton("실적 접수·확인하기", () => this.openWorkflow?.({menu: "performance-intake", month, fromProposal: true}))
        : guideButton("이번 달 수당 내역 보기", () => this.showMonthResults(month, "all"));
    }
    const action = document.createElement("div");
    action.className = "proposal-next-action";
    const heading = document.createElement("h3");
    heading.textContent = title;
    const note = document.createElement("p");
    button.className = "btn-primary";
    note.textContent = `품의서는 직원에게 지급할 수당을 정리해 결재받는 문서입니다. ${description}`;
    details.append(note);
    action.append(heading, button);
    section.append(action, details);
    container.append(section);
  }

  private showMonthResults(month: string, status: "all" | "approved" | "pending"): void {
    if (this.isBusy()) return;
    this.closeOwnedDialogs();
    Object.assign(this.filter, {workMonth: month, scheduleMonth: month, status, statusFilter: status, siteName: "all", searchQuery: "", workType: "all", payoutType: "all"});
    this.initialMonthResolved = true;
    this.checkedRowIds.clear();
    this.selectedRowId = null;
    this.table?.resetPage();
    this.activeTab = "results";
    this.onTabChange?.("results");
    this.updateScreen();
    this.container.querySelector<HTMLElement>("#sel-allowance-month")?.focus();
  }

  private renderResultsGuide(container: HTMLElement, filtered: AllowanceCalculationResultRecord[]): void {
    const month = this.filter.workMonth || this.filter.scheduleMonth || getSeoulMonthContext().yearMonth;
    const monthRows = this.allRows.filter(row => row.workDate?.slice(0, 7) === month);
    const mount = container;
    const selectedMonths = [...new Set(this.allRows.filter(row => this.checkedRowIds.has(row.id)).map(row => row.workDate.slice(0, 7)))];
    const search = this.filter.searchQuery || this.filter.siteName !== "all" || this.filter.workType !== "all" || this.filter.payoutType !== "all";
    if (selectedMonths.length > 1) {
      guidePanel(mount, "근무월이 다른 수당은 지급일이 같을 때 함께 품의할 수 있습니다. 지급일 조정에서 날짜를 확인하세요.",
        guideButton("지급일 조정", () => void this.openPayout()),
        ...selectedMonths.sort().map(m => guideButton(`${m}만 골라 다시 선택`, () => this.showMonthResults(m, "approved"))));
    } else if (!filtered.length) {
      if (search) {
        guidePanel(mount, "선택한 검색 조건에 맞는 수당이 없습니다.", guideButton("같은 달 검색 조건 지우기", () => this.showMonthResults(month, "all")));
      } else if (monthRows.length && this.filter.status === "approved") {
        const pending = monthRows.some(row => row.status === "pending");
        guidePanel(mount, `${month}에 새로 품의할 검토 승인 건이 없습니다.`,
          guideButton(pending ? "검토할 수당 보기" : "이 달 수당 전체 보기", () => this.showMonthResults(month, pending ? "pending" : "all")));
      } else if (monthRows.length) {
        guidePanel(mount, "현재 상태에 해당하는 수당이 없습니다.", guideButton("이 달 수당 전체 보기", () => this.showMonthResults(month, "all")));
      } else if (this.openWorkflow) {
        guidePanel(mount, `${month}에 계산된 수당이 없습니다. 같은 달 실적을 열어 파일 접수와 승인 상태를 확인하세요.`,
          guideButton("해당 월 실적 보기", () => this.openWorkflow?.({menu: "performance-intake", month, fromAllowance: true})));
      }
    } else if (this.filter.status === "approved") {
      const canReview = canPerformAction(this.session.role, "allowance-approval");
      guidePanel(mount, canReview ? "품의할 수당의 왼쪽 선택 칸을 누르고 ‘품의서 미리보기’를 여세요. 월·인원·금액을 확인한 뒤에만 결재하세요." : "품의 대상의 근무월·금액을 확인할 수 있습니다. 결재가 필요하면 승인 담당자나 관리자에게 요청해 주세요.");
    } else if (monthRows.some(row => row.status === "approved")) {
      guidePanel(mount, `${month}에 검토 승인을 마친 수당이 있습니다.`,
        guideButton("이 달 품의 대상 보기", () => this.showMonthResults(month, "approved")));
    }
  }

  private renderResultsTab(
    container: HTMLElement,
    filtered: AllowanceCalculationResultRecord[]
  ): void {
    // S16: 주조회 실패 시 정상 0건 빈 표로 위장하지 않고 명확한 오류 및 재시도 카드 표시
    if (this.loadError) {
      container.innerHTML = `
        <div class="allowance-history-wrapper" id="allowance-results-error-state">
          <div class="allowance-alert error alert-spaced" role="alert">
            <div><strong>수당 산출 내역을 불러오지 못했습니다.</strong> (정상 0건이 아닌 조회 오류 상태입니다.)</div>
            <div class="mt-4">${escapeHtml(this.loadError)}</div>
            <div class="mt-8">
              <button type="button" class="allowance-btn primary" id="btn-retry-primary-load">다시 조회</button>
            </div>
          </div>
        </div>
      `;
      container
        .querySelector<HTMLButtonElement>("#btn-retry-primary-load")
        ?.addEventListener("click", () => void this.loadData(true));
      return;
    }

    const grid = container.querySelector<HTMLElement>(".allowance-content-grid");
    if (!grid) {
      container.innerHTML = `
        <div class="allowance-content-grid">
          <div class="allowance-left-col" id="allowance-table-container"></div>
          <div class="allowance-right-col" id="allowance-detail-container"></div>
        </div>
      `;
    }

    const tableContainer = container.querySelector<HTMLElement>("#allowance-table-container");
    const detailContainer = container.querySelector<HTMLElement>("#allowance-detail-container");

    if (!tableContainer || !detailContainer || !this.table || !this.detailPanel) return;

    if (this.selectedRowId && !filtered.some(r => r.id === this.selectedRowId)) {
      this.selectedRowId = null;
    }
    if (!this.selectedRowId && filtered.length > 0) {
      this.selectedRowId = filtered[0].id;
    }

    this.table.render(tableContainer, {
      rows: filtered,
      selectedId: this.selectedRowId,
      checkedIds: this.checkedRowIds,
      density: this.filter.density,
    });

    // 페이지 범위 밖 선택 앵커를 현재 가시행과 일치시킴 (§6.1 item 3)
    const tableSelectedId = this.table.getSelectedId();
    if (tableSelectedId && tableSelectedId !== this.selectedRowId) {
      this.selectedRowId = tableSelectedId;
    }

    const selectedRecord = this.allRows.find(r => r.id === this.selectedRowId) || null;
    this.detailPanel.render(detailContainer, selectedRecord);
  }

  private handleNavigateToCalculation(calcId: string): void {
    if (this.isDestroyed || this.isBusy()) return;
    const target = this.allRows.find(r => r.id === calcId);
    if (!target) {
      void this.actionManager.promptNotice(
        "현재 산출 목록 없음",
        "선택한 항목은 과거 대체 버전이거나 최신 수당 산출 목록에 존재하지 않습니다."
      );
      return;
    }

    const targetMonth = target.workDate ? target.workDate.slice(0, 7) : "";
    if (!matchAllowanceRow(target, this.filter)) {
      this.filter = {
        ...this.filter,
        workMonth: targetMonth,
        scheduleMonth: targetMonth,
        siteName: "all",
        status: "all",
        statusFilter: "all",
        workType: "all",
        payoutType: "all",
        searchQuery: "",
      };
    }

    this.closeOwnedDialogs();
    this.activeTab = "results";
    this.selectedRowId = calcId;
    this.updateScreen();
    this.table?.focusRowById(calcId);
    this.handleSelectRow(calcId);
  }

  private handleSelectRow(rowId: string): void {
    if (this.isDestroyed || this.isBusy()) return;
    if (rowId !== this.selectedRowId && !this.isBusy()) {
      this.closeOwnedDialogs();
    }
    this.selectedRowId = rowId;
    const detailContainer = this.container.querySelector<HTMLElement>(
      "#allowance-detail-container"
    );
    if (detailContainer && this.detailPanel) {
      const selectedRecord = this.allRows.find(r => r.id === rowId) || null;
      this.detailPanel.render(detailContainer, selectedRecord);
    }
  }

  private handleToggleRow(rowId: string, checked: boolean): void {
    if (this.isDestroyed || this.isBusy()) return;
    if (this.isDestroyed) return;
    if (checked) {
      this.checkedRowIds.add(rowId);
    } else {
      this.checkedRowIds.delete(rowId);
    }
    this.updateScreen();
  }

  /** D04: 헤더 체크 시 현재 페이지의 가시 행만 토글하고 타 페이지 체크 상태는 보존 */
  private handleToggleAll(checked: boolean): void {
    if (this.isDestroyed || this.isBusy() || !this.table) return;
    const visibleIds = this.table.getVisibleRowIds();

    if (checked) {
      for (const id of visibleIds) {
        this.checkedRowIds.add(id);
      }
    } else {
      for (const id of visibleIds) {
        this.checkedRowIds.delete(id);
      }
    }

    this.table.toggleAllVisibleCheckboxes(checked);
    this.updateScreen();
  }

  private handleTablePageChange(): void {
    if (!this.table) return;
    const nextSel = this.table.getSelectedId() || this.table.getFirstVisibleRowId();
    if (nextSel) {
      this.handleSelectRow(nextSel);
    }
  }

  private async handleApproveSingle(row: AllowanceCalculationResultRecord): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    if (!canPerformAction(this.session.role, "allowance-approval")) {
      await this.actionManager.promptNotice(
        "권한 부족",
        "수당 검토 승인은 승인자(reviewer) 또는 관리자(admin)만 수행할 수 있습니다."
      );
      return;
    }
    await this.actionManager.promptApprove([row], async () => {
      await this.loadData(true);
    });
  }

  private async handleRejectSingle(row: AllowanceCalculationResultRecord): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    if (!canPerformAction(this.session.role, "allowance-approval")) {
      await this.actionManager.promptNotice(
        "권한 부족",
        "수당 검토 반려는 승인자(reviewer) 또는 관리자(admin)만 수행할 수 있습니다."
      );
      return;
    }
    await this.actionManager.promptReject([row], async () => {
      await this.loadData(true);
    });
  }

  private async handleSetEarlyPayout(row: AllowanceCalculationResultRecord): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    await this.actionManager.promptEarlyPayout(row, async () => {
      await this.loadData(true);
    });
  }

  private async handleExportSingle(row: AllowanceCalculationResultRecord): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    await this.actionManager.promptExportDocuments([row], async exported => {
      this.historyView.recordExportWarnings(exported.id, exported.rankMissingEmployeeNames);
      await this.loadData(true);
    });
  }

  private async validateBatchSelection(options: {
    emptyTitle: string;
    emptyMsg: string;
    actionName: string;
    requireReviewRole?: boolean;
    blockLocked?: boolean;
    allowSamePayday?: boolean;
  }): Promise<AllowanceCalculationResultRecord[] | null> {
    if (options.requireReviewRole && !canPerformAction(this.session.role, "allowance-approval")) {
      await this.actionManager.promptNotice(
        "권한 부족",
        `${options.actionName}은 승인자(reviewer) 또는 관리자(admin)만 수행할 수 있습니다.`
      );
      return null;
    }
    if (this.checkedRowIds.size === 0) {
      await this.actionManager.promptNotice(options.emptyTitle, options.emptyMsg);
      return null;
    }
    const targets = this.allRows.filter(r => this.checkedRowIds.has(r.id));
    if (targets.length !== this.checkedRowIds.size) {
      await this.actionManager.promptNotice(
        "최신 목록 재확인 필요",
        "선택한 항목 중 최신 산출 목록에서 제외된 건이 있습니다. 새로고침 후 다시 선택해 주십시오."
      );
      return null;
    }
    if (options.blockLocked) {
      const locked = targets.filter(r => r.status === "proposal-approved");
      if (locked.length > 0) {
        await this.actionManager.promptNotice(
          "품의 마감 항목 포함",
          `선택된 항목 중 이미 품의 완료(마감)된 건이 ${locked.length}건 포함되어 있어 처리할 수 없습니다.`
        );
        return null;
      }
    }
    const months = Array.from(new Set(targets.map(r => r.workDate.slice(0, 7))));
    if (months.length > 1 && !(options.allowSamePayday && targets.every(row => payday(row) === payday(targets[0])))) {
      await this.actionManager.promptNotice(
        "근무월 불일치",
        `서로 다른 근무월(${months.join(", ")})이 함께 선택되었습니다. ${options.allowSamePayday ? "지급일 조정에서 같은 날 지급할 건을 선택하세요." : "같은 근무월만 선택하세요."}`
      );
      return null;
    }
    return targets;
  }

  /** 선택 항목 묶음 승인 (D04, R08, §6.1 item 6, N03, N04) */
  private async handleBatchApprove(): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    const targets = await this.validateBatchSelection({
      emptyTitle: "선택 항목 없음",
      emptyMsg: "승인할 수당 산출 항목을 먼저 체크해 주십시오.",
      actionName: "수당 검토 승인",
      requireReviewRole: true,
      blockLocked: true,
    });
    if (!targets) return;

    const changeable = targets.filter(r => r.status !== "approved");
    if (changeable.length === 0) {
      await this.actionManager.promptNotice(
        "변경 대상 없음",
        "선택된 모든 항목이 이미 '검토 승인' 상태입니다."
      );
      return;
    }

    await this.actionManager.promptApprove(
      changeable,
      async () => {
        this.checkedRowIds.clear();
        await this.loadData(true);
      },
      targets.length - changeable.length
    );
  }

  /** 선택 항목 묶음 반려 (D04, R08, §6.1 item 6, N03, N04) */
  private async handleBatchReject(): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    const targets = await this.validateBatchSelection({
      emptyTitle: "선택 항목 없음",
      emptyMsg: "반려할 수당 산출 항목을 먼저 체크해 주십시오.",
      actionName: "수당 검토 반려",
      requireReviewRole: true,
      blockLocked: true,
    });
    if (!targets) return;

    const changeable = targets.filter(r => r.status !== "rejected");
    if (changeable.length === 0) {
      await this.actionManager.promptNotice(
        "변경 대상 없음",
        "선택된 모든 항목이 이미 '반려' 상태입니다."
      );
      return;
    }

    await this.actionManager.promptReject(
      changeable,
      async () => {
        this.checkedRowIds.clear();
        await this.loadData(true);
      },
      targets.length - changeable.length
    );
  }

  /** 선택 항목 묶음 문서 출력 (R13, S14, N03, N04) */
  private async handleBatchExport(): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    const targets = await this.validateBatchSelection({
      emptyTitle: "선택 항목 없음",
      emptyMsg: "문서를 출력할 수당 산출 항목을 먼저 체크해 주십시오.",
      actionName: "수당 문서 출력", allowSamePayday: true,
    });
    if (!targets) return;

    const invalid = targets.filter(
      r => r.status !== "approved" && r.status !== "proposal-approved"
    );
    if (invalid.length > 0) {
      await this.actionManager.promptNotice(
        "문서 출력 불가 항목 포함",
        `선택된 ${targets.length}건 중 '검토 승인' 또는 '품의 완료' 상태가 아닌 항목이 ${invalid.length}건 포함되어 있습니다. 승인된 항목만 선택해 주십시오.`
      );
      return;
    }

    await this.actionManager.promptExportDocuments(targets, async exported => {
      this.historyView.recordExportWarnings(exported.id, exported.rankMissingEmployeeNames);
      await this.loadData(true);
    });
  }

  /** 품의서 미리보기 및 결재 (D04, R10, R11, N02, N03, N04) */
  private async handleOpenProposalModal(): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    if (this.loadError || this.secondaryErrorMessage) {
      await this.actionManager.promptNotice(
        "조회 오류 상태",
        `목록 또는 이력 조회 오류가 해결되지 않아 품의 절차를 진행할 수 없습니다: ${this.loadError || this.secondaryErrorMessage}`
      );
      return;
    }

    const nonApprovedEarlyCheck = () => {
      const rows = this.allRows.filter(r => this.checkedRowIds.has(r.id));
      return rows.filter(r => r.status !== "approved");
    };
    if (this.checkedRowIds.size > 0 && nonApprovedEarlyCheck().length > 0) {
      const checkedRows = this.allRows.filter(r => this.checkedRowIds.has(r.id));
      const nonApproved = nonApprovedEarlyCheck();
      await this.actionManager.promptNotice(
        "품의 불가 항목 포함",
        `선택된 ${checkedRows.length}건 중 '검토 승인' 상태가 아닌 항목(대기·반려·마감)이 ${nonApproved.length}건 포함되어 있습니다. 검토 승인 항목만 다시 선택해 주십시오.`
      );
      return;
    }

    const checkedRows = await this.validateBatchSelection({
      emptyTitle: "품의 대상 없음",
      emptyMsg: "품의를 진행할 수당 산출 내역을 먼저 체크해 주십시오.",
      actionName: "품의 미리보기", allowSamePayday: true,
    });
    if (!checkedRows) return;

    await this.previewPayout(checkedRows);
  }

  private async reprintProposal(record: AllowanceProposalApprovalRecord, format: AllowanceProposalApprovalRecord["outputFormat"]): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    const selected = new Map(record.previewSnapshot?.rows?.map(row => [row.calculationId, row]));
    const targets = this.allRows.filter(row => selected.has(row.id));
    if (!targets.length || targets.length !== record.calculationCount || payoutDiscrepancy(record,targets) ||
        record.calculationIds.some(id => !selected.has(id)) || targets.some(row => {
          const original = selected.get(row.id)!;
          return row.status !== "proposal-approved" || original.earlyPayoutDate !== row.earlyPayoutDate ||
            original.workDate !== row.workDate || original.employeeCode !== row.employeeCode ||
            original.totalAllowanceAmount !== row.snapshot.totalAllowanceAmount;
        })) {
      await this.actionManager.promptNotice("재출력 전 확인", "결재 당시와 현재 내역이 다릅니다. 문서 상세에서 원본 파일을 확인하세요.");
      return;
    }
    await this.actionManager.promptExportDocuments(targets, async exported => {
      this.historyView.recordExportWarnings(exported.id, exported.rankMissingEmployeeNames);
      await this.loadData(true);
    }, format);
  }

  private async openPayout(initialDate?: string): Promise<void> {
    if (this.isDestroyed || this.isBusy()) return;
    await this.loadData(true);
    if (this.isDestroyed || this.isBusy()) return;
    if (this.loadError || this.secondaryErrorMessage) {
      await this.actionManager.promptNotice("지급일 확인 불가", this.loadError || this.secondaryErrorMessage || "새로고침해 주세요.");
      return;
    }
    const month = this.documentMonth || this.filter.workMonth || getSeoulMonthContext().yearMonth;
    const groups = payoutGroups(this.allRows);
    const candidate = groups.find(g => g.suggested && g.month === month) ?? groups.find(g => g.suggested);
    const scheduled = this.allRows.find(r => r.status === "approved" && r.earlyPayoutDate && r.workDate.startsWith(month));
    this.payout.open({
      initialDate: initialDate || (candidate ? candidate.month + "-25" : scheduled?.earlyPayoutDate || regularPayday(month)),
      rows: this.allRows, bridge: this.bridge,
      reload: async () => {
        await this.loadData(true);
        if (this.loadError || this.secondaryErrorMessage) throw new Error("지급 내역 조회 실패");
        return this.allRows;
      },
      preview: (selected, date) => void this.previewPayout(selected, date)
    });
  }

  private async previewPayout(checkedRows: AllowanceCalculationResultRecord[], date?: string): Promise<void> {
    const retiring = checkedRows.find(r => r.retirementDue && !r.earlyPayoutDate && !r.supplemental);
    await this.proposalManager.show({
      workMonth: checkedRows[0].workDate.slice(0, 7),
      payoutDate: date,
      onAdjust: () => void this.openPayout(retiring ? retiring.workDate.slice(0, 7) + "-25" : date || payday(checkedRows[0])),
      initialTargets: checkedRows,
      latestAllRowsProvider: () => this.allRows,
      canReview: canPerformAction(this.session.role, "allowance-approval"),
      onProposalApproved: async approval => {
        this.checkedRowIds.clear();
        await this.loadData(true);
        if (this.isDestroyed) return;
        this.activeTab = "exports";
        this.updateScreen();
        const output = this.exportHistory.find(record=>record.id === approval.exportRecordId);
        if (output) this.actionManager.showPrintResult(output,true);
        else await this.actionManager.promptNotice("결재 완료 · 문서 확인 필요",
          "결재가 완료됐지만 출력 이력을 불러오지 못했습니다. 다시 결재하지 마세요. 품의·문서 출력에서 새로고침하고 문서 상세를 확인하세요.");
      },
    });
  }

  public destroy(): void {
    this.payout.close();
    this.monthClose.close();
    if (this.isDestroyed) return;
    this.isDestroyed = true;

    if (this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }

    this.actionManager.destroy();
    this.proposalManager.destroy();
    this.historyView.destroy();
    this.table?.destroy();
    this.table = null;
    this.detailPanel = null;
    this.container.innerHTML = "";
  }
}
