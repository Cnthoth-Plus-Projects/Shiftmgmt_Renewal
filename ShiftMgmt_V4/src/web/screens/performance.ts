import type { AuthSession } from "../../shared/domain/model";
import type { PerformanceSyncStatus } from "../../shared/bridge/contracts";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import { canPerformAction } from "../../shared/domain/authorization";
import type {
  ApprovedPerformanceCopy,
  PerformanceApprovalArchiveSummary,
  PerformanceApprovalRecord,
  PerformanceFileSyncStateSnapshot,
  PerformanceOverviewRow,
  PerformanceQueueItem,
  PerformanceReapprovalFileSummary,
  PerformanceStartupRecoveryStatusSnapshot
} from "../../shared/domain/performance-file";
import type { BrowserAppBridge } from "../bridge/app-bridge";
import { PerformanceActionManager } from "./performance-actions";
import { PerformanceComparisonModal } from "./performance-comparison";
import type { DistributionComparison } from "../../shared/domain/performance-distribution";
import { DistributionDialog, distributionCount } from "./performance-distribution";
import { PerformanceDetailPanel } from "./performance-detail";
import { WorkforceDialog } from "./workforce-dialog";
import { openAssignmentPeriod } from "./assignment-period-dialog";
import { PerformanceGuide } from "./performance-guide";
import { PerformanceHistoryModal } from "./performance-history";
import {
  PerformanceIntakeModal,
  type PerformanceWatchStatusInfo
} from "./performance-intake";
import {
  calculatePerformanceKpi,
  comparePerformanceRows,
  findRereadPerformanceRow,
  matchPerformanceRow,
  type PerformanceFilterState,
  type PerformanceDutyContext
} from "./performance-model";
import { PerformanceTable } from "./performance-table";
import {
  renderPerformanceKpiBar,
  renderPerformanceStateBox,
  renderPerformanceToolbar
} from "./performance-view";

import { guideButton, guidePanel, type OpenWorkflow, type WorkflowTarget } from "./workflow-guide";

export interface PerformanceScreenOptions {
  guide?: Extract<WorkflowTarget, {menu: "performance-intake"}>;
  onOpenWorkflow?: OpenWorkflow;
  container: HTMLElement;
  session: AuthSession;
  onSessionExpired?: () => void;
  onQueryStatus?: (state: PerformanceSyncStatus) => void;
}

export class PerformanceScreen {
  private container: HTMLElement;
  private session: AuthSession;
  private onSessionExpired?: () => void;
  private guide: PerformanceScreenOptions["guide"];
  private openWorkflow?: OpenWorkflow;
  private proposalEntryPending: boolean;
  private approvedMonth = "";
  private selectionMessage = "";
  private dataReady = false;
  private unmatchedCorrection = false;

  private onQueryStatus?: PerformanceScreenOptions["onQueryStatus"];
  private bridge: BrowserAppBridge;
  private actionManager: PerformanceActionManager;
  private comparisonModal = new PerformanceComparisonModal();
  private distributionDialog = new DistributionDialog();
  private distributions: DistributionComparison[] = [];
  private historyModal = new PerformanceHistoryModal();
  private intakeModal = new PerformanceIntakeModal();
  private writingGuide = new PerformanceGuide();
  private assignmentDialog = new WorkforceDialog();

  private table: PerformanceTable | null = null;
  private detailPanel: PerformanceDetailPanel | null = null;

  private isDestroyed = false;
  private generationId = 0;
  private isInitialRendered = false;

  // 상태 (D02: approvalScope 기본값 pending)
  private filter: PerformanceFilterState = {
    workDate: "",
    scheduleMonth: "",
    siteName: "all",
    section: "all",
    approvalScope: "pending",
    statusFilter: "all",
    searchQuery: "",
    density: "normal"
  };

  private draftFilter = { ...this.filter };
  private lastQueryTime = "";
  private allRows: PerformanceOverviewRow[] = [];
  private filteredRows: PerformanceOverviewRow[] = [];
  private availableSites: string[] = [];

  private selectedRowId: string | null = null;
  private collapsedSites: Set<string> = new Set();

  private syncState: PerformanceFileSyncStateSnapshot | null = null;
  private recoveryStatus: PerformanceStartupRecoveryStatusSnapshot | null = null;
  private pendingFiles: PerformanceQueueItem[] = [];
  private approvedCopies: ApprovedPerformanceCopy[] = [];
  private approvalArchiveSummary?: PerformanceApprovalArchiveSummary;
  private reapprovalFiles: PerformanceReapprovalFileSummary[] = [];
  private approvalHistory: PerformanceApprovalRecord[] = [];
  private calculationsMap: Map<string, AllowanceCalculationResultRecord> = new Map();
  private watchStatus: PerformanceWatchStatusInfo | null = null;
  private fileRows: PerformanceOverviewRow[] = [];
  private dutyContext: PerformanceDutyContext = { sites: [], patterns: [], schedules: [] };
  private loading: Promise<void> | null = null;
  private queuedResetPage = false;
  private queued = false;
  private queuedForce = false;
  private dutyRevision: string | null = null;

  constructor(options: PerformanceScreenOptions) {
    this.container = options.container;
    this.session = options.session;
    this.onSessionExpired = options.onSessionExpired;
    this.guide = options.guide;
    this.proposalEntryPending = Boolean(this.guide?.fromProposal);
    this.openWorkflow = options.onOpenWorkflow;
    if (this.guide) this.filter.scheduleMonth = this.guide.month;
    if (this.guide?.approvedSource || this.guide?.fromSchedule?.scope==="approved") this.filter.approvalScope="approved";
    if (this.guide?.siteName) this.filter.siteName = this.guide.siteName;
    if (this.guide?.employeeCode) this.filter.searchQuery = this.guide.employeeCode;
    if (this.guide?.status) this.filter.statusFilter = this.guide.status;
    this.draftFilter = { ...this.filter };
    this.onQueryStatus = options.onQueryStatus;
    const source = window.appBridge as BrowserAppBridge;
    this.bridge = new Proxy(source, { get: (target, key) => {
      const member = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        if (this.isDestroyed) return {ok:false,errorCode:"SCREEN_CLOSED",message:"화면이 닫혔습니다."};
        const result = await Reflect.apply(member, target, args) as {ok?:boolean;errorCode?:string};
        if (!this.isDestroyed && result?.ok === false && result.errorCode === "AUTH_SESSION_REQUIRED") {
          this.destroy(); this.onSessionExpired?.();
        }
        return result;
      };
    }});
    this.actionManager = new PerformanceActionManager(this.bridge);
  }

  public render(): void {
    if (this.isDestroyed) return;
    this.container.innerHTML = `
      <div class="performance-screen" id="perf-screen-root" aria-busy="false">
        <div class="perf-kpi-bar" id="perf-kpi-container"></div>
        <div class="perf-toolbar" id="perf-toolbar-container"></div>
        <div id="perf-workflow-guide" aria-live="polite"></div>
        <div class="perf-content-grid" id="perf-content-grid">
          <div class="perf-table-card" id="perf-table-container"></div>
          <div class="perf-detail-card" id="perf-detail-container"></div>
        </div>
      </div>
    `;

    const tableEl = this.container.querySelector<HTMLElement>("#perf-table-container")!;
    const detailEl = this.container.querySelector<HTMLElement>("#perf-detail-container")!;
    const kpiEl = this.container.querySelector<HTMLElement>("#perf-kpi-container")!;
    const toolbarEl = this.container.querySelector<HTMLElement>("#perf-toolbar-container")!;

    renderPerformanceKpiBar(kpiEl, null);
    renderPerformanceStateBox(tableEl, "unqueried");
    this.renderToolbar(toolbarEl);

    this.table = new PerformanceTable(tableEl, {
      onSelectRow: row => this.handleRowSelect(row),
      onToggleSiteCollapse: siteName => this.handleToggleCollapse(siteName),
      onPageChange: () => this.handlePageChange()
    });

    this.detailPanel = new PerformanceDetailPanel(detailEl, {
      onWorkConfirmed:entry=>{
        // Refresh both sides of the pair in the current result only. No background search.
        for (const row of new Set([...this.allRows,...this.fileRows])) {
          for (const check of row.workChecks ?? []) {
            if (check.reviewKey!==entry.key) continue;
            check.confirmed=entry.cancelled ? undefined : entry;
            row.entry.alerts=row.entry.alerts.filter(a=>a.severity!=="warning" || a.message!==check.guide);
            if (entry.cancelled) row.entry.alerts.push({severity:"warning",message:check.guide});
          }
        }
        this.applyFilterAndRender(true);
        this.container.querySelector<HTMLElement>("#perf-work-checks summary")?.focus();
      },
      onCorrectionChanged: (fileId,pending)=>{
        for (const row of this.fileRows) if (row.fileId===fileId) {row.correctionPending=pending;row.correctionRevised=false;}
        this.applyFilterAndRender(true);
      },
      onOpenGuide: row => this.writingGuide.open(row.entry.section === "legal-holiday" ? "holiday" : row.entry.section),
      onEditAssignment: canPerformAction(this.session.role, "employee-write") ? row => void this.editAssignment(row) : undefined,
      onApprove: row => this.handleApprove(row),
      onCompare: row => this.handleCompare(row),
      onHistory: row => this.handleHistory(row),
      onHideRow: row => this.handleHideRow(row),
      onOpenSourceFile: row => this.handleOpenSourceFile(row),
      onReadCorrectedFile: row => this.readCorrectedFile(row),
      onFinalizeFile: fileId => this.handleFinalizeFile(fileId),
      onReturnToPending: fileId => this.handleReturnToPending(fileId)
    });

    this.detailPanel.setData(null, null, false);
    if (this.guide?.approvedSource || this.guide?.fromSchedule) this.renderGuide();

    if (this.guide?.fromHome && this.openWorkflow) {
      kpiEl.before(guideButton("홈의 할 일로 돌아가기", () => this.openWorkflow?.({menu: "home"})));
    }
    if (this.guide?.fromProposal && this.openWorkflow) {
      kpiEl.before(guideButton("품의 준비로 돌아가기", () => this.openWorkflow?.({menu: "proposal-export"})));
    }
    this.isInitialRendered = true;
    if (this.guide?.fromAllowance && this.openWorkflow) {
      const month = this.guide.month;
      kpiEl.before(guideButton("같은 달 수당 목록으로 돌아가기", () => this.openWorkflow?.({menu: "allowance-calc", month, status: "all"})));
    }
  }

  private async submitQuery(): Promise<void> {
    const changed = JSON.stringify(this.filter) !== JSON.stringify(this.draftFilter);
    if (this.loading && !changed) return;
    if (changed) {
      this.approvedMonth = "";
      this.unmatchedCorrection = false;
      this.selectionMessage = "";
    }
    if (this.guide?.fromSchedule && (this.draftFilter.scheduleMonth !== this.guide.month ||
      this.draftFilter.siteName !== this.guide.siteName || this.draftFilter.approvalScope !== this.guide.fromSchedule.scope)) {
      this.guide = { ...this.guide, fromSchedule: undefined };
    }
    this.filter = { ...this.draftFilter };
    await this.loadData(false, changed);
  }

  private async loadData(forceReparse = false, resetPage = false): Promise<void> {
    if (this.isDestroyed) return;
    this.container.querySelector(".performance-screen")?.setAttribute("aria-busy", "true");
    if (this.loading) {
      this.generationId++;
      this.queued = true;
      this.queuedForce ||= forceReparse;
      this.queuedResetPage ||= resetPage;
      return this.loading;
    }
    this.loading = (async () => {
      let force = forceReparse;
      let reset = resetPage;
      do {
        this.queued = false;
        this.queuedForce = false;
        this.queuedResetPage = false;
        await this.readData(force, reset);
        force = this.queuedForce;
        reset = this.queuedResetPage;
      } while (this.queued && !this.isDestroyed);
    })();
    try { await this.loading; } finally {
      this.loading = null;
      if (!this.isDestroyed) this.container.querySelector(".performance-screen")?.setAttribute("aria-busy", "false");
    }
  }

  private async readData(forceReparse: boolean, resetPage: boolean): Promise<void> {
    if (this.isDestroyed) return;
    this.distributionDialog.close();
    const currentGen = ++this.generationId;

    const tableCard = this.container.querySelector<HTMLElement>("#perf-table-container");
    if (tableCard && !this.dataReady) {
      renderPerformanceStateBox(tableCard, "loading");
    }

    try {
      // 1. Overview 실적 조회 (D02: approvalScope 전달)
      const overviewRes = await this.bridge.listPerformanceOverview({
        scheduleMonth: this.filter.scheduleMonth || undefined,
        section: this.filter.section,
        approvalScope: this.filter.approvalScope,
        forceReparse
      });

      if (this.isDestroyed || currentGen !== this.generationId) return;

      if (!overviewRes.ok) throw new Error(overviewRes.message);

      const snapshot = overviewRes.data;

      // Admin-only paths are not requested for other roles.
      const [calcRes, syncRes, recoveryRes, pendingRes, historyRes, fileRes] = await Promise.all([
        this.bridge.listCalculationResults(), this.bridge.getPerformanceSyncState({ includeRefresh: true }),
        this.bridge.getPerformanceStartupRecoveryStatus(),
        this.bridge.listPerformanceFiles({
          scheduleMonth: this.filter.scheduleMonth || undefined,
          status: this.filter.approvalScope,
          // A month-specific overview has already synchronized its archive.
          refreshArchive: !this.filter.scheduleMonth
        }),
        this.bridge.listApprovalHistory({ includeSnapshots: false }),
        this.filter.section === "all" ? Promise.resolve(overviewRes) : this.bridge.listPerformanceOverview({scheduleMonth:this.filter.scheduleMonth || undefined,approvalScope:this.filter.approvalScope,section:"all"})
      ]);
      if (this.isDestroyed || currentGen !== this.generationId) return;
      for (const [label, result] of [["수당",calcRes],["읽기 진행",syncRes],["복구",recoveryRes],["파일",pendingRes],["승인 이력",historyRes],["파일 잠금",fileRes]] as const) {
        if (result && !result.ok) throw new Error(`${label} 조회에 실패했습니다. 다시 조회해 주세요.`);
      }
      if (!calcRes.ok || !syncRes.ok || !recoveryRes.ok || !pendingRes.ok || !historyRes.ok || !fileRes.ok) return;
      const refresh = syncRes.data.refresh;
      if (!refresh) throw new Error("실적 접수 상태를 확인하지 못했습니다. 다시 조회해 주세요.");
      if (this.dutyRevision !== refresh.dutyRevision || forceReparse) {
        const duty = await this.readDutyContext();
        if (this.isDestroyed || currentGen !== this.generationId) return;
        this.dutyContext = duty;
        this.dutyRevision = refresh.dutyRevision;
      }
      this.reapprovalFiles = snapshot.reapprovalFiles || [];
      this.onQueryStatus?.(syncRes.data);
      this.calculationsMap.clear();
      for (const calc of calcRes.data) this.calculationsMap.set(`${calc.fileId}_${calc.entryId}`,calc);
      this.syncState = syncRes.data; this.recoveryStatus = recoveryRes.data;
      this.pendingFiles = pendingRes.data; this.approvalHistory = historyRes.data;
      this.approvedCopies = snapshot.approvedCopies ?? [];
      this.approvalArchiveSummary = snapshot.approvalArchiveSummary;
      this.distributions = snapshot.distributionComparisons ?? [];
      this.fileRows = fileRes.data.groups.flatMap(g=>g.rows);
      this.watchStatus = refresh.watch ? {isWatching:refresh.watch.isRunning,watchFolder:refresh.watch.pendingDir,message:refresh.watch.lastErrorMessage} : {isWatching:null,message:"감시 상태는 관리자만 조회할 수 있습니다"};
      this.watchStatus.issues = snapshot.syncIssues.map(i=>`${i.fileName}: ${i.message}`);

      // 3. 행 추출 및 정렬
      const extractedRows: PerformanceOverviewRow[] = [];
      const sitesSet = new Set<string>();
      for (const file of this.distributions) sitesSet.add(file.site);

      for (const group of snapshot.groups) {
        if (group.siteName) sitesSet.add(group.siteName);
        for (const row of group.rows) {
          extractedRows.push(row);
          if (row.entry.siteName) sitesSet.add(row.entry.siteName);
        }
      }

      extractedRows.sort(comparePerformanceRows);
      this.allRows = extractedRows;
      this.availableSites = Array.from(sitesSet).sort((a, b) =>
        a.localeCompare(b, "ko", { numeric: true })
      );

      // D08: 월 감지 및 일치
      if (!this.filter.scheduleMonth && extractedRows.length > 0) {
        const detected = extractedRows[0].entry.workDate?.slice(0, 7);
        if (detected) {
          this.filter.scheduleMonth = detected;
          if (!this.draftFilter.scheduleMonth) this.draftFilter.scheduleMonth = detected;
        }
      }

      this.lastQueryTime = new Date().toLocaleTimeString("ko-KR");
      this.dataReady = true;
      this.applyFilterAndRender(!resetPage);
      if (this.proposalEntryPending) {
        this.proposalEntryPending = false;
        const month = this.guide?.month;
        const hasApproved = this.approvalHistory.some(row => row.decision === "approved" && row.workDate.slice(0, 7) === month);
        if (!this.filteredRows.length && !hasApproved) {
          this.container.querySelector<HTMLElement>("#btn-perf-intake-status")?.focus();
          this.openIntake(this.hasIntakeIssue() || this.filesInScope().length > 0);
        }
      }
    } catch (err: unknown) {
      if (this.isDestroyed || currentGen !== this.generationId) return;
      const message = err instanceof Error && /[가-힣]/.test(err.message) ? err.message : "연결 상태를 확인한 뒤 다시 조회해 주세요.";
      this.clearResults("error", message);
    }
  }

  private clearResults(state: "unqueried" | "error", message: string): void {
    this.distributionDialog.close();
    this.distributions = [];
    this.generationId++;
    this.queued = false;
    this.dataReady = false;
    this.approvedCopies = [];
    this.approvalArchiveSummary = undefined;
    this.allRows = [];
    this.filteredRows = [];
    this.selectedRowId = null;
    this.table?.destroy();
    this.detailPanel?.setData(null, null, false);
    const kpi = this.container.querySelector<HTMLElement>("#perf-kpi-container");
    if (kpi) renderPerformanceKpiBar(kpi, null);
    const table = this.container.querySelector<HTMLElement>("#perf-table-container");
    if (table) renderPerformanceStateBox(table, state, message, () => void this.submitQuery());
    this.renderGuide();
    this.updateToolbar();
  }

  private async readDutyContext(): Promise<PerformanceDutyContext> {
    const [sites, patterns, schedules] = await Promise.all([
      this.bridge.listSites(), this.bridge.listShiftPatterns(), this.bridge.listMonthlySchedules()
    ]);
    if (!sites.ok) throw new Error("근무지 조회에 실패했습니다. 다시 조회해 주세요.");
    if (!patterns.ok) throw new Error("근무 유형 조회에 실패했습니다. 다시 조회해 주세요.");
    if (!schedules.ok) throw new Error("근무표 조회에 실패했습니다. 다시 조회해 주세요.");
    return { sites: sites.data, patterns: patterns.data, schedules: schedules.data };
  }

  private async editAssignment(row: PerformanceOverviewRow) {
    if (!row.assignmentIssue || !row.assignmentEmployeeId) return;
    const button = this.container.querySelector<HTMLButtonElement>("#btn-edit-assignment");
    const status = this.container.querySelector<HTMLElement>("#assignment-result");
    if (!button || !status || button.disabled) return;
    button.disabled = true;
    status.textContent = "배정 이력을 확인하고 있습니다.";
    const generation = this.generationId;
    try {
      const result = await this.bridge.listEmployeeAssignments(row.assignmentEmployeeId);
      if (this.isDestroyed || generation !== this.generationId || this.selectedRowId !== row.rowId || !button.isConnected) return;
      if (!result.ok) { status.textContent = result.message; return; }
      const key = (text?:string) => text?.replace(/\s+/g, "").toLowerCase();
      const assignments = result.data.filter(a => a.employeeId === row.assignmentEmployeeId &&
        key(a.siteName) === key(row.entry.siteName) && !a.employmentPeriodCancelled && !a.retirementExcluded);
      if (!assignments.length) {
        status.textContent = "이 근무지의 배정 이력이 없습니다. 인력 관리에서 사번을 검색하고 ‘배정’으로 실제 근무지와 조를 먼저 등록하세요.";
        return;
      }
      status.textContent = "";
      openAssignmentPeriod({
        dialog:this.assignmentDialog, assignments, history:result.data, workDate:row.entry.workDate,
        save: input => this.bridge.saveEmployeeAssignment(input),
        onSaved: async () => {
          if (this.isDestroyed) return;
          await this.loadData(false);
          if (this.isDestroyed || !this.dataReady || this.selectedRowId !== row.rowId) return;
          const updated = this.filteredRows.find(item => item.rowId === row.rowId);
          const body = this.container.querySelector(".perf-detail-body");
          if (updated && body && !updated.assignmentIssue) {
            const notice = document.createElement("div");
            notice.className = "workforce-info-banner";
            notice.setAttribute("role", "status");
            notice.textContent = `${row.entry.employeeName}님의 배정 기간을 수정했습니다. ${row.entry.workDate} 근무 내역을 다시 조회했습니다.`;
            body.prepend(notice);
          }
        }
      });
    } catch {
      status.textContent = "배정 이력을 가져오지 못했습니다. 다시 조회하세요.";
    } finally { button.disabled = false; }
  }

  public destroy(): void {
    this.isDestroyed = true;
    this.generationId++;
    this.actionManager.destroy(); // D04: 액션 매니저 및 열려있는 모달/대기 완전 정리
    this.table?.destroy();
    this.table = null;
    this.detailPanel?.destroy();
    this.detailPanel = null;
    this.distributionDialog.close();
    this.comparisonModal.close();
    this.historyModal.close();
    this.intakeModal.close();
    this.writingGuide.close();
    this.assignmentDialog.close();
    this.container.innerHTML = "";
  }

  private updateToolbar(): void {
    const toolbar = this.container.querySelector<HTMLElement>("#perf-toolbar-container");
    if (toolbar) this.renderToolbar(toolbar);
  }

  private renderToolbar(toolbarEl: HTMLElement): void {
    const changed = JSON.stringify(this.filter) !== JSON.stringify(this.draftFilter);
    const label = changed ? "변경한 조건은 조회를 누르면 적용됩니다."
      : this.dataReady ? `마지막 조회 ${this.lastQueryTime}` : "수동 조회";
    const sites = this.draftFilter.siteName !== "all" && !this.availableSites.includes(this.draftFilter.siteName)
      ? [...this.availableSites, this.draftFilter.siteName] : this.availableSites;
    renderPerformanceToolbar(toolbarEl, this.draftFilter, sites, label, {
      onFilterChange: changed => {
        if (changed.workDate) changed.scheduleMonth = changed.workDate.slice(0, 7);
        if (changed.scheduleMonth !== undefined && (changed.workDate ?? this.draftFilter.workDate)?.slice(0, 7) !== changed.scheduleMonth) {
          changed.workDate = "";
        }
        Object.assign(this.draftFilter, changed);
        if (changed.density && this.filter.density !== changed.density) {
          this.filter.density = changed.density;
          this.applyFilterAndRender(true);
        }
        this.updateToolbar();
      },
      onQuery: () => { void this.submitQuery(); },
      onOpenGuide: () => this.writingGuide.open(),
      onOpenIntakeModal: () => this.openIntake(this.hasIntakeIssue() || this.filesInScope().length > 0),
    });
    const intake = toolbarEl.querySelector<HTMLButtonElement>("#btn-perf-intake-status");
    const reports = this.distributionsInScope();
    let compare = toolbarEl.querySelector<HTMLButtonElement>("#btn-perf-distribution");
    if (intake && this.dataReady && reports.length) {
      // The toolbar reuses its controls across searches to keep focus and Korean text composition.
      if (!compare) {
        compare = document.createElement("button");
        compare.type = "button";
        compare.id = "btn-perf-distribution";
        compare.className = "perf-btn-secondary";
        compare.setAttribute("aria-haspopup", "dialog");
        compare.title = "조회한 근무지와 월의 회신 파일 전체를 배포 근무표와 비교합니다.";
        compare.addEventListener("click", () => {
          const current = this.fileRows.find(row => row.rowId === this.selectedRowId);
          this.showDistribution(current?.fileId);
        });
        intake.before(compare);
      }
      const count = reports.reduce((total, file) => total + distributionCount(file), 0);
      const notice = reports.some(file => file.notice || !file.rows.length);
      compare.textContent = "배포본 비교" + (count ? " · " + count + "건" : notice ? " · 확인 필요" : " · 일치");
    } else {
      compare?.remove();
    }
    if (intake) {
      intake.disabled = !this.dataReady;
      const count = this.dataReady ? this.watchStatus?.issues?.length ?? 0 : 0;
      intake.classList.toggle("perf-needs-review", count > 0);
      intake.querySelector("span:last-child")!.textContent = count ? `접수 현황 · 확인 ${count}건` : "접수 현황";
      intake.title = this.dataReady ? "폴더 감시 및 대기 파일 상태 확인" : "조회를 누른 뒤 접수 현황을 확인할 수 있습니다.";
    }
  }

  private distributionsInScope() {
    return this.distributions.filter(file =>
      (!this.filter.scheduleMonth || this.filter.scheduleMonth === file.month) &&
      (this.filter.siteName === "all" || !this.filter.siteName || this.filter.siteName === file.site));
  }

  private showDistribution(fileId?: string): void {
    const reports = this.distributionsInScope();
    if (this.isDestroyed || !this.dataReady || this.loading) return;
    this.distributionDialog.show(reports, fileId, {
      openWorkbook: id => { void this.actionManager.openSourceFile(id); },
      intake: () => this.openIntake(true),
      reread: id => { void this.rereadDistribution(id); }
    });
  }

  private async rereadDistribution(id: string) {
    const generation = this.generationId + 1;
    await this.loadData(true);
    if (this.isDestroyed || !this.dataReady || this.generationId !== generation) return;
    if (this.distributionsInScope().some(file => file.fileId === id)) this.showDistribution(id);
    else this.openIntake(true);
  }

  private filesInScope(): PerformanceQueueItem[] {
    const month = this.filter.scheduleMonth;
    return this.pendingFiles.filter(file => !month || !file.scheduleMonth || file.scheduleMonth === month);
  }

  private hasIntakeIssue(): boolean {
    return Boolean(this.watchStatus?.issues?.length || this.recoveryStatus?.issues?.length || this.syncState?.issueCount || this.syncState?.status === "error" || this.watchStatus?.isWatching === false);
  }

  private openIntake(showStatus = false): void {
    if (!this.dataReady) {
      this.container.querySelector<HTMLButtonElement>("#btn-perf-query")?.focus();
      return;
    }
    this.intakeModal.show(this.syncState, this.recoveryStatus, this.filesInScope(), this.watchStatus, {
      onRetryRecovery: async () => {
        const gen = this.generationId;
        const result = await this.bridge.retryPerformanceStartupRecovery();
        if (this.isDestroyed || gen !== this.generationId) return;
        if (!result.ok) { await this.actionManager.promptNotice("복구 실패", result.message); return; }
        this.clearResults("unqueried", "복구를 마쳤습니다. 접수 결과를 조회해 주세요.");
      },
      onSelectFile: file => { void this.selectFile(file); },
      onReadFiles: () => { void this.readIntakeFiles(); },
      onOpenGuide: topic => this.writingGuide.open(topic),
    }, showStatus);
  }

  private async readIntakeFiles(): Promise<void> {
    this.selectionMessage = "";
    const queryGeneration = this.generationId + 1;
    await this.loadData(true);
    if (this.isDestroyed || !this.dataReady || this.generationId !== queryGeneration) return;
    const count = this.filteredRows.length;
    const issue = this.hasIntakeIssue();
    if (this.approvedCopies.length && this.filter.approvalScope === "pending") {
      this.renderGuide();
      this.container.querySelector<HTMLElement>("#perf-workflow-guide button")?.focus();
      return;
    }
    this.selectionMessage = count
      ? `파일을 다시 읽었습니다. 현재 목록에 실적 ${count}건이 있습니다. 행을 눌러 이름·근무일·시간을 확인하세요.${issue ? " 접수 현황에 확인할 사항도 있습니다." : ""}`
      : issue ? "파일을 읽는 중 확인할 사항이 있습니다. 접수 현황을 열어 파일 이름과 사유를 확인하세요."
      : this.filesInScope().length ? "파일을 확인했습니다. 현재 목록에 표시할 실적이 없습니다. 접수 현황에서 파일의 근무월과 행 수를 확인하세요."
      : "현재 목록에서 실적을 찾지 못했습니다. 파일을 넣은 폴더와 엑셀의 근무월을 확인한 뒤 다시 읽어 주세요.";
    this.renderGuide();
    this.container.querySelector<HTMLElement>("#perf-workflow-guide button")?.focus();
  }

  private applyFilterAndRender(preservePage = false): void {
    if (!this.isInitialRendered || this.isDestroyed || !this.dataReady) return;

    const previousSelection = this.selectedRowId;
    const oldDetail = this.container.querySelector<HTMLElement>(".perf-detail-body");
    const detailTop = oldDetail?.scrollTop ?? 0;
    const oldViewport = this.container.querySelector<HTMLElement>(".perf-table-viewport");
    const tableLeft = oldViewport?.scrollLeft ?? 0;
    const tableTop = oldViewport?.scrollTop ?? 0;
    const previousViewportWidth = oldViewport?.offsetWidth ?? 0;
    // 필터링 적용 (D08: scheduleMonth 필터링 포함)
    const exact=this.guide?.approvedSource && this.filter.approvalScope==="approved" &&
      this.filter.searchQuery===this.guide.employeeCode ? this.guide.employeeCode.trim().toUpperCase() : "";
    const receipt = this.guide?.fromSchedule;
    this.filteredRows = this.allRows.filter(row => (!receipt || row.fileId === receipt.fileId) && matchPerformanceRow(row, this.filter) &&
      (!exact || row.entry.employeeCode.trim().toUpperCase()===exact));
    this.container.querySelector("#perf-screen-root")?.classList.toggle("perf-source-match",!!exact && this.filteredRows.length>0);

    // KPI 갱신 (전체 조회 행 기준 통계)
    const kpi = calculatePerformanceKpi(this.filteredRows);
    const kpiEl = this.container.querySelector<HTMLElement>("#perf-kpi-container");
    if (kpiEl) {
      renderPerformanceKpiBar(kpiEl, kpi);
    }

    // 툴바 갱신
    const toolbarEl = this.container.querySelector<HTMLElement>("#perf-toolbar-container");
    if (toolbarEl) {
      this.renderToolbar(toolbarEl);
    }

    // 선택 행 보정
    let selected = this.filteredRows.find(r => r.rowId === this.selectedRowId);
    if (!this.unmatchedCorrection && !selected && this.filteredRows.length > 0) {
      selected = this.filteredRows[0];
      this.selectedRowId = selected.rowId;
    } else if (this.filteredRows.length === 0) {
      this.selectedRowId = null;
      selected = undefined;
    }

    // 테이블 갱신 (D08: preservePage가 true이면 현재 페이지 보존)
    const targetPage = preservePage ? this.table?.getCurrentPage() : 1;
    this.table?.setData(
      this.filteredRows,
      this.collapsedSites,
      this.selectedRowId,
      this.filter.density,
      targetPage ?? 1,
      this.dutyContext, preservePage && Boolean(previousSelection && selected?.rowId === previousSelection), this.unmatchedCorrection
    );

    // 상세 패널 갱신
    this.selectedRowId = this.table?.getSelectedRowId() || null;
    this.updateDetailPanel(this.filteredRows.find(row => row.rowId === this.selectedRowId) || null);
    this.renderGuide();
    if (preservePage) {
      const viewport = this.container.querySelector<HTMLElement>(".perf-table-viewport");
      const table = viewport?.querySelector("table");
      // Different rows temporarily narrow auto-sized columns while the page is measured.
      if (tableLeft > 0 && viewport && table) {
        table.style.minWidth = `${Math.ceil(Math.max(previousViewportWidth, viewport.offsetWidth) + tableLeft)}px`;
      }
      if (tableLeft || tableTop) this.table?.fitToHeight();
      viewport?.scrollTo(tableLeft, tableTop);
      if (previousSelection === this.selectedRowId) this.container.querySelector<HTMLElement>(".perf-detail-body")?.scrollTo(0, detailTop);
    }
  }

  private renderGuide(): void {
    const mount = this.container.querySelector("#perf-workflow-guide");
    if (!mount) return;
    mount.replaceChildren();
    const receipt = this.guide?.fromSchedule;
    if (receipt) {
      const text = !this.dataReady ? "‘조회’를 누르면 이 파일의 실적만 표시됩니다." :
        this.filteredRows.length ? "해당 파일의 실적 " + this.filteredRows.length + "건입니다." :
          "이 조건에 맞는 실적이 없습니다. 승인 상태나 접수 내역을 확인하세요.";
      guidePanel(mount, "배포 이력에서 선택한 회신 · " + receipt.fileName + " · " + text,
        guideButton("파일 선택 해제", () => {
          if (this.guide) this.guide = { ...this.guide, fromSchedule: undefined };
          if (this.dataReady) this.applyFilterAndRender(); else this.renderGuide();
        }));
      if (!this.dataReady) return;
    }
    if(this.guide?.approvedSource && !this.dataReady){
      guidePanel(mount,"승인 완료와 근무월·사번을 선택해 두었습니다. ‘조회’를 눌러 원본 실적을 확인하세요.");
      return;
    }
    if (this.dataReady && this.filter.approvalScope === "pending" && this.approvedCopies.length) {
      for (const copy of this.approvedCopies) {
        guidePanel(mount, `${copy.scheduleMonth} ${copy.siteName} · ‘${copy.fileName}’은 이미 승인한 회신입니다. 기존 승인과 수당이 그대로 유지됩니다.`,
          guideButton("기존 승인 결과 보기", () => {
            this.draftFilter = {...this.filter, scheduleMonth: copy.scheduleMonth, siteName: copy.siteName,
              approvalScope: "approved", section: "all", workDate: "", statusFilter: "all", searchQuery: ""};
            void this.submitQuery();
          }));
      }
      if (!this.hasIntakeIssue()) return;
    }
    if (this.selectionMessage && this.filteredRows.length) {
      guidePanel(mount, this.selectionMessage, guideButton("접수 현황 열기", () => this.openIntake(this.hasIntakeIssue() || this.filesInScope().length > 0)));
    }
    if (this.approvedMonth && this.openWorkflow) {
      const month = this.approvedMonth;
      guidePanel(mount, `${month} 실적을 승인했습니다. 수당 관리에서 대상자와 계산 금액을 확인하세요.`,
        guideButton("이 근무월의 수당 확인", () => this.openWorkflow?.({menu: "allowance-calc", month, status: "all"})));
    }
    if (!this.dataReady) return;
    this.renderApprovalArchiveGuide(mount);
    const issues = this.watchStatus?.issues;
    if (this.filter.approvalScope === "pending" && issues?.length && !this.selectionMessage) {
      const summary = issues.some(issue => issue.includes("대체근무자 투입 이력"))
        ? "평일 대체근무가 실적에서 빠졌습니다. 파일과 입력할 칸을 확인하세요."
        : "승인하기 전에 해당 파일과 사유를 확인하세요.";
      guidePanel(mount, `접수 확인 ${issues.length}건 · ${summary}`,
        guideButton("파일과 조치 방법 보기", () => this.openIntake(true)));
      if (!this.filteredRows.length && !this.filter.searchQuery && !this.filter.workDate &&
        this.filter.siteName === "all" && this.filter.section === "all" && this.filter.statusFilter === "all") return;
    }
    if (this.filteredRows.length) {
      if (this.guide?.fromProposal && !this.selectionMessage && !this.approvedMonth) {
        guidePanel(mount, "접수한 실적이 있습니다. 아래 목록에서 직원을 눌러 근무일과 시간을 확인하세요. 승인 담당자가 실적을 승인하면 수당을 검토할 수 있습니다.");
      }
      return;
    }
    const f = this.filter;
    const narrowed = Boolean(f.searchQuery || f.workDate || f.siteName !== "all" || f.statusFilter !== "all" || f.section !== "all");
    if (narrowed) {
      guidePanel(mount, this.selectionMessage || "선택한 검색 조건에 맞는 실적이 없습니다. 근무월과 승인 범위를 유지하고 다른 조건을 지울 수 있습니다.",
        guideButton("조건 지우고 다시 조회", () => {
          Object.assign(this.draftFilter, this.filter, {workDate: "", siteName: "all", section: "all", statusFilter: "all", searchQuery: ""});
          this.selectionMessage = "";
          void this.submitQuery();
        }));
      return;
    }
    const hasFilesInMonth = this.filesInScope().length > 0;
    const hasRecords = this.pendingFiles.length > 0 || this.approvalHistory.length > 0 || this.calculationsMap.size > 0;
    const hasFileIssue = this.hasIntakeIssue();
    const intakeLabel = this.selectionMessage ? "접수 현황 열기" : hasFileIssue || hasFilesInMonth ? "접수한 파일 상태 확인" : hasRecords ? "접수 파일과 폴더 확인" : "첫 실적 파일 넣는 방법";
    const intake = guideButton(intakeLabel, () => this.openIntake(hasFileIssue || hasFilesInMonth));
    const buttons = [intake];
    if (f.approvalScope === "approved") buttons.unshift(guideButton("같은 달 대기 실적 보기", () => {
      this.draftFilter = { ...f, approvalScope: "pending" };
      void this.submitQuery();
    }));
    if (f.approvalScope === "pending" && this.approvalHistory.some(record => record.decision === "approved" && (!f.scheduleMonth || record.workDate.startsWith(f.scheduleMonth)))) {
      buttons.push(guideButton("같은 달 승인 실적 보기", () => {
        this.draftFilter = { ...f, approvalScope: "approved" };
        void this.submitQuery();
      }));
    }
    const scope = f.approvalScope === "approved" ? "승인된" : "승인 대기 중인";
    const description = hasFileIssue ? "엑셀을 읽는 중 확인할 문제가 있습니다. 접수 현황에서 파일 이름과 사유를 확인해 주세요." : hasFilesInMonth ? "접수된 파일은 있지만 이 범위에 표시할 실적 행이 없습니다. 파일 상태와 읽기 오류를 확인해 주세요."
      : `${f.scheduleMonth || "선택한 범위"}에 ${scope} 실적이 없습니다. 실적 엑셀을 접수하거나 다른 근무월을 선택해 주세요.`;
    guidePanel(mount, this.selectionMessage || description, ...buttons);
  }

  private renderApprovalArchiveGuide(mount: Element): void {
    const summary = this.approvalArchiveSummary;
    const filter = this.filter;
    if (!summary || filter.approvalScope !== "approved" || summary.scheduleMonth !== filter.scheduleMonth ||
        summary.storedApprovalCount === summary.archivedApprovalCount) return;

    const formatCount = (count: number) => `${count.toLocaleString("ko-KR")}건`;
    const lines = [
      `${summary.scheduleMonth} 근무월 전체의 승인 이력은 ${formatCount(summary.storedApprovalCount)}입니다.`,
      `승인완료 보관본에 연결된 이력은 ${formatCount(summary.archivedApprovalCount)}입니다.`
    ];
    const buttons: HTMLButtonElement[] = [];
    if (summary.pendingFileApprovalCount) {
      lines.push(`승인대기 파일에 연결된 이력은 ${formatCount(summary.pendingFileApprovalCount)}입니다.`);
      buttons.push(guideButton("같은 달 승인대기 파일 보기", () => {
        this.draftFilter = {
          ...filter, approvalScope: "pending", section: "all", statusFilter: "all", siteName: "all", workDate: "", searchQuery: ""
        };
        void this.submitQuery();
      }));
    }
    if (summary.unlinkedApprovalIds.length) {
      lines.push(`파일 연결이 없는 승인 이력은 ${formatCount(summary.unlinkedApprovalIds.length)}입니다.`);
      const unlinkedIds = new Set(summary.unlinkedApprovalIds);
      const records = this.approvalHistory.filter(record => unlinkedIds.has(record.id));
      if (records.length) {
        buttons.push(guideButton("파일 연결 없는 승인 이력 보기", () => {
          this.historyModal.show(`${summary.scheduleMonth} · 파일 연결 없는 승인`, records);
        }));
      }
    }
    const otherCount = summary.storedApprovalCount - summary.archivedApprovalCount -
      summary.pendingFileApprovalCount - summary.unlinkedApprovalIds.length;
    if (otherCount > 0) lines.push(`다른 상태의 파일에 연결된 이력은 ${formatCount(otherCount)}입니다.`);
    guidePanel(mount, lines.join(" "), ...buttons);
  }

  private async readCorrectedFile(previous: PerformanceOverviewRow): Promise<void> {
    if (this.isDestroyed) return;
    const filters = JSON.stringify(this.filter);
    const before = this.fileRows;
    this.selectionMessage = "";
    await this.loadData(true);
    if (this.isDestroyed || !this.dataReady || JSON.stringify(this.filter) !== filters) return;
    const candidate = findRereadPerformanceRow(previous, before, this.fileRows);
    const row = candidate && this.filteredRows.find(item => item.rowId === candidate.rowId);
    this.selectionMessage = row ? `${row.sourceFileName}에서 ${row.entry.employeeName} · ${row.entry.workDate} 실적을 다시 읽었습니다. 시간과 금액을 확인하세요.`
      : `${previous.sourceFileName}에서 수정 전과 같은 실적을 확인하지 못했습니다. 접수 현황에서 원본 파일을 찾아 이름과 근무일을 확인하세요.`;
    this.unmatchedCorrection = !row;
    if (previous.overtimeConflicts?.length) {
      this.selectionMessage = !row
        ? `${previous.entry.employeeName} · ${previous.entry.workDate} 실적을 다시 읽었습니다. 목록에서 수정한 시간과 행을 직접 선택하세요. 중복 행만 지웠다면 기존 품의는 다시 승인하지 않아도 됩니다.`
        : row.overtimeConflicts?.length
        ? "아직 기존 품의와 대조할 시간이 있습니다. 실적 상세의 ‘조치하기’를 확인하세요."
        : row.isChangeLocked
        ? "기존 품의 행을 확인했습니다. 이 근무는 다시 승인하지 않아도 됩니다."
        : `${row.entry.employeeName} · ${row.entry.sourceRowNumber}행은 기존 품의와 겹치지 않습니다. 근무시간을 확인하세요.`;
    }
    if (row) this.showFileRow(row);
    else { this.selectedRowId = null; this.applyFilterAndRender(true); }
    this.renderGuide();
  }

  private showFileRow(row: PerformanceOverviewRow): void {
    this.unmatchedCorrection = false;
    this.collapsedSites.delete(row.entry.siteName || "미지정 근무지");
    this.selectedRowId = row.rowId;
    this.table?.setData(this.filteredRows, this.collapsedSites, row.rowId, this.filter.density, 1, this.dutyContext, true);
    this.updateDetailPanel(row);
  }

  private updateDetailPanel(row: PerformanceOverviewRow | null): void {
    if (!row) {
      this.detailPanel?.setData(null, null, false, false);
      return;
    }

    const calcKey = `${row.fileId}_${row.entryId}`;
    const calc = this.calculationsMap.get(calcKey) || null;
    const canAction = canPerformAction(this.session.role, "performance-approval");

    // D02: 현재 파일의 재승인 확정 가능 여부 확인
    const reapprovalFile = this.reapprovalFiles.find(f => f.fileId === row.fileId);
    const fileCanFinalize = reapprovalFile ? Boolean(reapprovalFile.canFinalize) : false;

    this.detailPanel?.setData(row, calc, canAction, fileCanFinalize, this.fileRows.some(r=>r.fileId===row.fileId && r.isChangeLocked), this.dutyContext);
  }

  private handleRowSelect(row: PerformanceOverviewRow): void {
    this.unmatchedCorrection = false;
    this.selectionMessage = "";
    this.renderGuide();
    if (this.isDestroyed) return;
    if (this.selectedRowId !== row.rowId) { this.actionManager.closeAll(); this.comparisonModal.close(); this.historyModal.close(); }
    this.selectedRowId = row.rowId;
    this.updateDetailPanel(row);
  }

  private handleToggleCollapse(siteName: string): void {
    if (this.isDestroyed) return;
    if (this.collapsedSites.has(siteName)) {
      this.collapsedSites.delete(siteName);
    } else {
      this.collapsedSites.add(siteName);
    }
    this.table?.setData(
      this.filteredRows,
      this.collapsedSites,
      this.selectedRowId,
      this.filter.density,
      this.table?.getCurrentPage()
    );
    this.handlePageChange();
  }

  private handlePageChange(): void {
    if (this.isDestroyed) return;
    const selId = this.table?.getSelectedRowId() || null;
    if (selId !== this.selectedRowId) {
      this.actionManager.closeAll(); this.comparisonModal.close(); this.historyModal.close();
      this.selectedRowId = selId;
      this.updateDetailPanel(this.filteredRows.find(row => row.rowId === selId) || null);
    }
  }

  private async handleApprove(row: PerformanceOverviewRow): Promise<void> {
    if (this.isDestroyed) return;
    await this.actionManager.promptApprove(row, async () => {
      if (this.isDestroyed) return;
      this.approvedMonth = row.entry.workDate.slice(0, 7);
      this.clearResults("unqueried", "실적을 승인했습니다.");
    });
  }

  private async handleCompare(row: PerformanceOverviewRow): Promise<void> {
    if (this.isDestroyed) return;
    const gen = this.generationId;
    const selected = this.selectedRowId;
    const res = await this.bridge.getPerformanceComparison({
      fileId: row.fileId,
      entryId: row.entryId
    });

    if (this.isDestroyed || gen !== this.generationId || selected !== this.selectedRowId) return;

    if (res.ok) {
      if (!res.data?.approvedRecord && this.distributionsInScope().some(file => file.fileId === row.fileId)) {
        this.showDistribution(row.fileId);
      } else if (res.data) {
        this.comparisonModal.show(res.data);
      } else {
        await this.actionManager.promptNotice(
          "비교 안내",
          "기존 승인본 실적이 없어 비교할 수 없습니다."
        );
      }
    } else {
      await this.actionManager.promptNotice(
        "차이 비교 오류",
        res.message || "차이 비교 데이터를 불러올 수 없습니다."
      );
    }
  }

  private handleHistory(row: PerformanceOverviewRow): void {
    if (this.isDestroyed) return;
    this.historyModal.show(
      `${row.entry.employeeName} (${row.entry.employeeCode})`,
      this.approvalHistory,
      row.logicalKey,
      { fileId: row.fileId, load: () => this.bridge.getPerformanceFileDetail({ fileId: row.fileId }), currentCalculation: this.calculationsMap.get(`${row.fileId}_${row.entryId}`) || null }
    );
  }

  private async handleHideRow(row: PerformanceOverviewRow): Promise<void> {
    if (this.isDestroyed) return;
    await this.actionManager.promptHideRow(row, async () => {
      if (this.isDestroyed) return;
      this.clearResults("unqueried", "선택한 실적의 표시 상태를 변경했습니다.");
    });
  }

  private async handleOpenSourceFile(row: PerformanceOverviewRow): Promise<void> {
    if (this.isDestroyed) return;
    await this.actionManager.openSourceFile(row.fileId);
  }

  private async selectFile(file: PerformanceQueueItem): Promise<void> {
    const gen=this.generationId;
    const res=await this.bridge.getPerformanceFileDetail({fileId:file.id});
    if(this.isDestroyed || gen!==this.generationId)return;
    if(!res.ok || !res.data) { await this.actionManager.promptNotice("원본 조회 실패",!res.ok?res.message:"파일을 찾을 수 없습니다. 다시 조회해 주세요.");return; }
    if(file.scheduleMonth)this.filter.scheduleMonth=file.scheduleMonth;
    if(file.siteName)this.filter.siteName=file.siteName;
    this.filter.section="all";this.filter.statusFilter="all";this.filter.searchQuery="";this.filter.workDate="";
    this.draftFilter = { ...this.filter };
    await this.loadData(false, true);
    if(this.isDestroyed)return;
    const row=this.filteredRows.find(r=>r.fileId===file.id);
    if (row) this.showFileRow(row);
    else if (this.distributionsInScope().some(report => report.fileId === file.id)) this.showDistribution(file.id);
    else await this.actionManager.promptNotice("실적 확인", res.data.errorMessage || "해석된 실적이 없습니다. 원본과 접수 오류를 확인해 주세요.");
  }

  private async handleFinalizeFile(fileId: string): Promise<void> {
    if (this.isDestroyed) return;
    if (!this.reapprovalFiles.find(f=>f.fileId===fileId)?.canFinalize) return;
    const file = this.pendingFiles.find(f => f.id === fileId);
    const fileName = file ? file.fileName : "실적 엑셀 파일";
    await this.actionManager.promptFinalizeReapproval(fileId, fileName, async () => {
      if (this.isDestroyed) return;
      this.clearResults("unqueried", "파일의 재승인을 확정했습니다.");
    });
  }

  private async handleReturnToPending(fileId: string): Promise<void> {
    if (this.isDestroyed || this.fileRows.some(r=>r.fileId===fileId && r.isChangeLocked)) return;
    const file = this.pendingFiles.find(f => f.id === fileId);
    const fileName = file ? file.fileName : "실적 엑셀 파일";
    await this.actionManager.promptReturnToPending(fileId, fileName, async () => {
      if (this.isDestroyed) return;
      this.clearResults("unqueried", "파일을 승인 대기로 되돌렸습니다.");
    });
  }
}
