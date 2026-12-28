import type { BridgeResult, SchedulePreparationContext } from "../../shared/bridge/contracts";
import type { AuthSession, EmployeeRecord, MonthlyScheduleRecord, ShiftPatternRecord, SiteRecord } from "../../shared/domain/model";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import { executeCreateSchedule, executeExportExcel, executePublishSchedule, type ActionSnapshot, type ScheduleActionsContext } from "./schedule-actions";
import { ScheduleCalendar } from "./schedule-calendar";
import { ScheduleHistory } from "./schedule-history";
import { ScheduleSimulation } from "./schedule-simulation";
import { noChanges, prepareSimulation, type SimPlan } from "../../shared/domain/schedule-simulation";
import { isPangyoNoc } from "../../shared/domain/noc-roster";
import { buildRosterFromStoredSchedule, filterScheduleHistory, generateSchedulePreview, isValidYearMonth, joinSchedulePlanExports, labelSchedulePreview, prepareRosterEmployees, type ScheduleHistoryRow, type SchedulePreviewResult } from "./schedule-model";
import { ScheduleView, type ScheduleToolbarState } from "./schedule-view";
import { getSeoulMonthContext } from "./home-model";

import { guideButton, guidePanel, requestHelp, type OpenWorkflow, type ScheduleTarget } from "./workflow-guide";

export interface ScheduleScreenOptions {
  target?: ScheduleTarget;
  onOpenWorkflow?: OpenWorkflow;
  container: HTMLElement;
  session: AuthSession | null;
  onSessionExpired?: () => void;
  initialTab?: "calendar" | "history";
  onNavigate?: (menuId: string) => void;
  onTabChange?: (tab: "calendar" | "history") => void;
}

export class ScheduleScreen {
  private container: HTMLElement;
  private session: AuthSession | null;
  private onSessionExpired?: () => void;
  private onTabChange?: ScheduleScreenOptions["onTabChange"];
  private currentTab: "calendar" | "history";
  private focusFirstGuide: boolean;
  private isDestroyed = false;
  private sessionEnded = false;
  private generationId = 0;
  private busy = false;
  private loading = false;
  private initialDataLoaded = false;
  private loadError: string | null = null;
  private operationSequence = 0;
  private activeOperation: number | null = null;
  private sites: SiteRecord[] = [];
  private shiftPatterns: ShiftPatternRecord[] = [];
  private employees: EmployeeRecord[] = [];
  private storedSchedules: MonthlyScheduleRecord[] = [];
  private exportsList: SchedulePlanExportRecord[] = [];
  private prepContext: SchedulePreparationContext | null = null;
  private target?: ScheduleTarget;
  private openWorkflow?: OpenWorkflow;
  private selectedSiteId = "";
  private selectedYear: number;
  private selectedMonth: number;
  private selectedScheduleId = "new";
  private currentExportRecord: SchedulePlanExportRecord | null = null;
  private calendarPreviewData: SchedulePreviewResult | null = null;
  private selectedRowKey: string | null = null;
  private historyRows: ScheduleHistoryRow[] = [];
  private filteredHistoryRows: ScheduleHistoryRow[] = [];
  private selectedExportId: string | null = null;
  private historyFilter = { siteId: "all", scheduleMonth: "all", status: "all" as "all" | "published" | "draft", keyword: "" };
  private view!: ScheduleView;
  private calendar!: ScheduleCalendar;
  private history!: ScheduleHistory;
  private simulation?:ScheduleSimulation;
  private beforeUnloadHandler = (e: BeforeUnloadEvent) => {
    if (this.busy) { e.preventDefault(); e.returnValue = "처리 중입니다. 완료될 때까지 이 화면을 유지해 주세요."; }
  };

  constructor(options: ScheduleScreenOptions) {
    this.container = options.container; this.session = options.session;
    this.onSessionExpired = options.onSessionExpired; this.currentTab = options.initialTab || "calendar";
    this.onTabChange = options.onTabChange;
    this.target = options.target;
    this.focusFirstGuide = Boolean(options.target?.fromHome && !options.target.scheduleId);
    this.openWorkflow = options.onOpenWorkflow;
    if (options.target && isValidYearMonth(options.target.month)) {
      [this.selectedYear, this.selectedMonth] = options.target.month.split("-").map(Number);
      this.selectedSiteId = options.target.siteId;
      this.selectedScheduleId = options.target.scheduleId || "new";
    } else {
      const { year, month } = getSeoulMonthContext();
      this.selectedYear = year;
      this.selectedMonth = month;
    }
  }
  public isBusy(): boolean { return this.busy; }
  public isDirty(): boolean { return this.busy; }
  public destroy(): void {
    this.simulation?.dispose();
    this.isDestroyed = true; this.generationId++; this.activeOperation = null; this.busy = false;
    window.removeEventListener("beforeunload", this.beforeUnloadHandler);
    this.calendar?.destroy(); this.history?.destroy(); this.container.innerHTML = "";
  }
  public render(): HTMLElement {
    if (this.isDestroyed) return this.container;
    this.container.innerHTML = `<div class="schedule-screen" id="schedule-screen">
      <div id="schedule-kpi-container" class="schedule-kpi-strip"></div>
      <div id="schedule-toolbar-container" class="schedule-toolbar"></div>
      <div id="schedule-message" class="schedule-status-message" hidden></div>
      <div class="schedule-layout-body"><div id="schedule-table-pane" class="schedule-table-pane"></div><div id="schedule-detail-pane" class="schedule-detail-pane"></div></div></div>`;
    this.view = new ScheduleView(this.container, {
      onTabChange: tab => this.switchTab(tab), onSiteChange: id => this.changeSite(id),
      onYearChange: year => this.changeYear(year), onMonthChange: month => this.changeMonth(month),
      onScheduleChange: id => this.changeSchedule(id), onPreviewClick: () => this.loadData(),
      onCreateScheduleClick: () => this.handleCreateSchedule(), onExportExcelClick: () => this.handleExportExcel(), onPublishClick: () => this.handlePublishSchedule(),
      onHistoryFilterChange: filters => this.changeHistoryFilter(filters),
    });
    this.calendar = new ScheduleCalendar(this.container, { onSelectEmployee: key => { this.selectedRowKey = key; },onMoveMonth: delta=>this.moveCalendarMonth(delta) });
    this.history = new ScheduleHistory(this.container, {
      schedules: () => this.storedSchedules,
      onOpenReceipt: this.openWorkflow ? (row, receipt) => this.openWorkflow?.({
        menu: "performance-intake", month: row.scheduleMonth, siteName: row.siteName,
        fromSchedule: receipt && {fileId:receipt.fileId, fileName:receipt.fileName, scope:receipt.scope}
      }) : undefined,
      onSelectHistoryRow: id => { this.selectedExportId = id; },
      onNavigateToStoredSchedule: (id, site, month) => { void this.navigateToStoredSchedule(id, site, month); },
    });
    if (this.target?.fromHome && this.openWorkflow) {
      const header = this.container.querySelector("#schedule-kpi-container")!;
      const back = guideButton("홈의 할 일로 돌아가기", () => this.openWorkflow?.({menu: "home", scheduleSelection: {siteId: this.selectedSiteId, month: this.getTargetMonthStr()}}));
      back.classList.add("schedule-home-return");
      header.before(back);
    }
    this.updateView(); return this.container;
  }
  private current(generation: number): boolean { return !this.isDestroyed && !this.sessionEnded && this.generationId === generation; }
  private expireSession(): void {
    if (this.isDestroyed || this.sessionEnded) return;
    this.sessionEnded = true; this.session = null; this.currentExportRecord = null;
    this.destroy(); this.onSessionExpired?.();
  }
  private readResult<T>(result: BridgeResult<T>, label: string): T {
    if (!result.ok) {
      if (["AUTH_SESSION_REQUIRED", "SESSION_EXPIRED", "AUTH_SESSION_EXPIRED"].includes(result.errorCode)) this.expireSession();
      const message = /[가-힣]/.test(result.message || "") ? result.message : "자료와 폴더 설정을 확인하고 다시 조회해 주세요.";
      throw new Error(`${label}: ${message}`);
    }
    return result.data;
  }
  private readArray<T>(result: BridgeResult<T[]>, label: string): T[] {
    const data = this.readResult(result, label);
    if (!Array.isArray(data)) throw new Error(`${label}: 조회 결과가 올바르지 않습니다. 다시 조회해 주세요.`);
    return data;
  }
  private failure(message: string): SchedulePreviewResult {
    return { pattern: null, items: [], rows: [], dates: [], issues: [message], fatalIssues: [message], warnings: [], warningStats: { total: 0, consecutiveNight: 0, minRest: 0, weeklyHoliday: 0, weeklyMax: 0 } };
  }
  public async loadData(): Promise<void> {
    if (this.isDestroyed || this.busy) return;
    const generation = ++this.generationId, bridge = window.appBridge;
    this.loading = true; this.loadError = null; this.currentExportRecord = null; this.calendarPreviewData = null; this.updateView();
    try {
      if (!bridge) throw new Error("연결을 확인하고 다시 조회해 주세요.");
      const [sites, patterns, people, schedules, exports] = await Promise.all([bridge.listSites(), bridge.listShiftPatterns(), bridge.listEmployees(), bridge.listMonthlySchedules(), this.currentTab === "history" ? bridge.listSchedulePlanExports(undefined,"summary") : bridge.listSchedulePlanExports()]);
      if (!this.current(generation)) return;
      // Validate every required response before replacing any successful data.
      for (const result of [sites, patterns, people, schedules, exports]) {
        if (!result.ok && ["AUTH_SESSION_REQUIRED", "SESSION_EXPIRED", "AUTH_SESSION_EXPIRED"].includes(result.errorCode)) this.readResult(result, "세션 확인");
      }
      const nextSites = this.readArray(sites, "근무지 조회"), nextPatterns = this.readArray(patterns, "패턴 조회"), nextPeople = this.readArray(people, "인력 조회"), nextSchedules = this.readArray(schedules, "저장본 조회"), nextExports = this.readArray(exports, "이력 조회");
      this.sites = nextSites; this.shiftPatterns = nextPatterns; this.employees = nextPeople;
      this.storedSchedules = nextSchedules; this.exportsList = nextExports; this.initialDataLoaded = true;
      if (this.selectedSiteId && !this.sites.some(s => s.id === this.selectedSiteId) && this.target?.siteId === this.selectedSiteId) {
        throw new Error("선택한 근무지를 찾을 수 없습니다. 근무지 목록에서 다시 선택해 주세요.");
      }
      if (!this.sites.some(s => s.id === this.selectedSiteId)) this.selectedSiteId = this.sites.find(s => s.status === "active")?.id || this.sites[0]?.id || "";
      if (this.selectedScheduleId !== "new" && !this.storedSchedules.some(s => s.id === this.selectedScheduleId && s.siteId === this.selectedSiteId && s.scheduleMonth === this.getTargetMonthStr())) {
        if (this.selectedScheduleId === this.target?.scheduleId) throw new Error("홈에서 선택한 저장본을 찾을 수 없습니다. 홈의 할 일로 돌아가 목록을 다시 확인해 주세요.");
        this.selectedScheduleId = "new";
      }
      this.updateHistoryList(); await this.loadScheduleData();
    } catch (error) {
      if (this.current(generation)) { this.loadError = error instanceof Error ? error.message : "자료 조회에 실패했습니다. 다시 조회해 주세요."; this.calendarPreviewData = this.failure(this.loadError); }
    } finally {
      if (this.current(generation)) { this.loading = false; this.updateView(); }
    }
  }
  private async loadScheduleData(): Promise<void> {
    if (this.isDestroyed) return;
    const generation = ++this.generationId, bridge = window.appBridge, month = this.getTargetMonthStr(), site = this.selectedSiteId;
    this.loading = true; this.loadError = null; this.calendarPreviewData = null; this.updateView();
    try {
      if (!isValidYearMonth(month)) throw new Error("연월을 확인해 주세요. 연도는1900~9999, 월은1~12로 입력해 주세요.");
      if (!bridge) throw new Error("연결을 확인하고 다시 조회해 주세요.");
      if (!site) { this.calendarPreviewData = null; return; }
      const response = await bridge.getSchedulePreparationContext(this.selectedYear);
      if (!this.current(generation)) return;
      const context = this.readResult(response, "공휴일·경고 기준 조회");
      if (!context || context.year !== this.selectedYear || !Array.isArray(context.publicHolidayDates) || !context.warningSettings) throw new Error("선택 연도의 준비 자료를 확인하지 못했습니다. 다시 조회해 주세요.");
      this.prepContext = context;
      if (this.selectedScheduleId !== "new") {
        const saved = this.storedSchedules.find(s => s.id === this.selectedScheduleId && s.siteId === site && s.scheduleMonth === month);
        if (!saved) throw new Error("선택한 저장본이 없습니다. 목록을 새로고침해 주세요.");
        this.calendarPreviewData = labelSchedulePreview(buildRosterFromStoredSchedule(saved, context.warningSettings, context.publicHolidayDates), this.shiftPatterns.find(p => p.id === saved.patternId) || null);
      } else {
        const roster = await prepareRosterEmployees(this.employees, month, site, async id => {
          if (!this.current(generation)) throw new Error("조회 대상이 변경되었습니다.");
          const assignments = await bridge.listEmployeeAssignments(id);
          if (!this.current(generation)) throw new Error("조회 대상이 변경되었습니다.");
          return this.readArray(assignments, "배정 이력 조회");
        });
        if (!this.current(generation)) return;
        this.calendarPreviewData = roster.fatalIssues.length ? this.failure(roster.fatalIssues.join("\n")) : generateSchedulePreview(this.shiftPatterns.filter(p => p.siteId === site), roster.rosterEmployees, month, context.rotationHolidayDates ?? context.publicHolidayDates, context.warningSettings, this.sites.find(s=>s.id===site)?.name);
        this.calendarPreviewData = labelSchedulePreview(this.calendarPreviewData, this.calendarPreviewData.pattern);
      }
    } catch (error) {
      if (this.current(generation)) { this.loadError = error instanceof Error ? error.message : "조회에 실패했습니다. 다시 조회해 주세요."; this.prepContext = null; this.calendarPreviewData = this.failure(this.loadError); }
    } finally {
      if (this.current(generation)) { this.loading = false; this.updateView(); }
    }
  }
  private updateView(): void {
    if (this.isDestroyed || !this.view) return;
    this.container.querySelector("#schedule-screen")?.classList.toggle("is-calendar-view",this.currentTab==="calendar");
    const month = this.getTargetMonthStr(), site = this.sites.find(s => s.id === this.selectedSiteId);
    const usable = !this.busy && !this.loading && !this.loadError;
    const canWrite = usable && !!this.session && (this.session.role === "admin" || this.session.role === "planner");
    const saved = this.storedSchedules.find(s => s.id === this.selectedScheduleId && s.siteId === this.selectedSiteId && s.scheduleMonth === month);
    const state: ScheduleToolbarState = {
      currentTab: this.currentTab, selectedSiteId: this.selectedSiteId, selectedYear: this.selectedYear, selectedMonth: this.selectedMonth, selectedScheduleId: this.selectedScheduleId,
      isBusy: this.busy || this.loading, canWrite, hasValidPreview: usable && !!this.calendarPreviewData?.pattern && !!this.calendarPreviewData.items.length && !this.calendarPreviewData.fatalIssues.length,
      hasStoredSchedule: usable && !!saved, hasExportIdForCurrentTarget: usable && !!saved && this.currentExportRecord?.scheduleId === saved.id && this.currentExportRecord.scheduleMonth === month, historyFilter: this.historyFilter,
    };
    this.view.renderKpi(state, this.calendarPreviewData, this.filteredHistoryRows, site?.name || "", month);
    if (this.session) this.view.renderToolbar(state, this.sites, this.storedSchedules.filter(s => s.siteId === this.selectedSiteId && s.scheduleMonth === month), this.session, [...new Set(this.historyRows.map(h => h.scheduleMonth))].sort().reverse());
    if (this.currentTab === "calendar" && this.target?.fromHome && !this.target.scheduleId && this.target.siteId === site?.id &&
        this.target.month === month && site && usable && (state.hasValidPreview || state.hasStoredSchedule)) {
      const toolbar = this.container.querySelector<HTMLElement>("#schedule-toolbar-container")!;
      const note = document.createElement("section");
      note.className = "schedule-preview-next";
      note.setAttribute("aria-labelledby", "schedule-guide-next-title");
      const text = document.createElement("div");
      const heading = document.createElement("h3");
      heading.id = "schedule-guide-next-title";
      const hint = document.createElement("p");
      hint.id = "schedule-guide-next-hint";
      if (saved) {
        heading.textContent = "이 근무표가 저장되었습니다";
        hint.textContent = canWrite
          ? `${site.name} · ${month} 저장본입니다. 다시 출력하려면 ‘엑셀 생성’을 누르세요.`
          : `${site.name} · ${month} 저장본입니다. 엑셀 파일이 필요하면 계획 담당자에게 요청하세요.`;
      } else {
        heading.textContent = "달력에서 직원 이름과 근무일을 확인하세요";
        hint.textContent = canWrite
          ? `${site.name} · ${month} 미리보기입니다. 내용이 맞으면 ‘근무표 생성’을 누르고 ‘저장하고 Excel 만들기’를 누르세요.`
          : `${site.name} · ${month} 미리보기입니다. 저장이 필요하면 계획 담당자나 관리자에게 요청하세요.`;
      }
      text.append(heading, hint);
      note.append(text);
      if (!saved && canWrite) {
        const create = toolbar.querySelector<HTMLButtonElement>("#btn-schedule-create")!;
        create.className = "btn-primary";
        create.setAttribute("aria-describedby", hint.id);
        note.append(create);
      }
      toolbar.append(note);
    }
    if (this.currentTab === "calendar" && site && usable && !saved && this.prepContext?.year === this.selectedYear &&
        !this.prepContext.publicHolidayDates.length) {
      const admin = this.session?.role === "admin" && this.openWorkflow;
      const year = this.selectedYear;
      const target = {siteId:site.id, month, fromHome:this.target?.fromHome};
      const warning = guidePanel(this.container.querySelector("#schedule-toolbar-container")!,
        year + "년 공휴일이 비어 있어 평일 공휴일의 근무와 수당이 달라질 수 있습니다. " +
        (admin ? "목록을 확인하고 적용한 뒤 돌아오세요." : "관리자에게 해당 연도의 공휴일 등록을 요청하세요."),
        ...(admin ? [guideButton("공휴일 불러오기", () => admin({menu:"operations", holiday:{year,returnTo:target}}))] : []));
      warning.id = "schedule-holiday-reminder";
      warning.classList.add("holiday-reminder");
      warning.setAttribute("role","status");
    }
    const simulation=this.container.querySelector<HTMLButtonElement>("#btn-schedule-simulate");
    if(simulation&&site&&canWrite&&this.currentTab==="calendar"){
      const preview=this.calendarPreviewData;
      const pattern=preview?.pattern??this.shiftPatterns.find(p=>p.id===saved?.patternId);
      simulation.disabled=!pattern||!preview?.items.length||!!preview.fatalIssues.length||!this.prepContext;
      simulation.onclick=()=>{
        if(!pattern||!preview||!this.prepContext||simulation.disabled)return;
        const actions=this.getActionsContext();
        actions.previewData={...preview,pattern};
        this.simulation?.dispose();
        const baseline:SimPlan=prepareSimulation({items:preview.items,changes:saved?.simulation??noChanges()},pattern,new Set(this.prepContext.publicHolidayDates));
        this.simulation=new ScheduleSimulation({
          site,month,baseline,pattern,people:this.employees,dates:preview.dates,
          context:this.prepContext,sourceId:saved?.id??"new",
          current:()=>actions.isCurrent(actions.snapshot),
          apply:(plan,onRefused)=>executeCreateSchedule(actions,plan,onRefused)
        });
        void this.simulation.open();
      };
    }
    const message = this.container.querySelector<HTMLElement>("#schedule-message");
    if (message) {
      message.replaceChildren(); message.hidden = !this.loading && !this.loadError;
      message.setAttribute("role", this.loadError ? "alert" : "status");
      message.append(document.createTextNode(this.loading ? "자료를 불러오는 중입니다…" : this.loadError || ""));
      if (this.loadError) { const retry = document.createElement("button"); retry.id = "btn-schedule-retry"; retry.type = "button"; retry.textContent = "다시 조회"; retry.addEventListener("click", () => { void this.loadData(); }); message.append(retry); }
    }
    this.container.querySelector("#schedule-table-pane")?.setAttribute("aria-busy", String(this.loading));
    if (this.currentTab === "calendar") {
      this.calendar.setData(this.calendarPreviewData, this.selectedRowKey, this.prepContext?.warningSettings.weeklyMaxMinutes ?? 3120, this.prepContext?.publicHolidayDates || [],this.busy||this.loading);
      const empty = this.container.querySelector(".schedule-empty-container");
      const issue = this.calendarPreviewData?.preparationIssue;
      if (usable && empty && issue && site && this.openWorkflow) {
        const target = {siteId: site.id, month, fromHome: this.target?.fromHome};
        const noc = issue === "pattern" && isPangyoNoc(site.name) && !!this.calendarPreviewData?.pattern;
        const task = noc ? "판교NOC 조 편성" : issue === "pattern" ? "근무패턴 설정" : "직원 배정";
        const instructions = noc ? this.calendarPreviewData!.fatalIssues.slice(0, 2).join(" ") : issue === "pattern"
          ? "근무패턴은 조별로 일하는 시간과 쉬는 날의 순서입니다. 아래 버튼을 눌러 근무시간과 적용 시작일을 확인한 뒤 저장하세요."
          : "이 근무월에 배정된 직원이 없습니다. 아래 버튼을 눌러 배정 시작일과 직원을 고르고, 근무할 조를 선택해 저장하세요.";
        empty.replaceChildren();
        let panel: HTMLElement;
        if (canWrite) {
          const fix = guideButton(noc ? "판교NOC 조 편성하기" : `이 근무지의 ${task} 열기`,
            () => this.openWorkflow?.({menu: "sites", target, issue: noc ? "noc" : issue}));
          fix.className = "btn-primary";
          panel = guidePanel(empty, instructions, fix);
        } else {
          panel = requestHelp(empty, `${site.name}의 ${month} 근무표를 준비하고 있습니다. 계획 담당자나 관리자께서 ${task}을 확인한 뒤 알려 주세요.`);
        }
        const heading = document.createElement("h3");
        heading.textContent = noc ? "판교NOC 기본조와 주말조를 확인하세요" : issue === "pattern" ? "근무패턴을 먼저 설정하세요" : "직원을 근무 조에 배정하세요";
        if (!canWrite) heading.textContent = `담당자에게 ${task}을 요청하세요`;
        const scope = document.createElement("p");
        scope.className = "schedule-guide-scope";
        scope.textContent = `${site.name} · ${month}`;
        panel.classList.add("schedule-preparation-guide");
        panel.prepend(scope, heading);
      }
    }
    else this.history.setData(this.filteredHistoryRows, this.selectedExportId);

    if (this.focusFirstGuide && usable && this.calendarPreviewData && this.currentTab === "calendar") {
      this.focusFirstGuide = false;
      const heading = this.container.querySelector<HTMLElement>(".schedule-preparation-guide h3, .schedule-preview-next h3");
      if (heading && (document.activeElement === this.container || document.activeElement === document.body)) {
        heading.tabIndex = -1;
        heading.focus();
      }
    }
  }
  private moveCalendarMonth(delta:number):void {
    if(this.busy||this.loading||this.isDestroyed||this.sessionEnded)return;
    const date=new Date(this.selectedYear,this.selectedMonth-1+delta,1,12),year=date.getFullYear();if(year<1900||year>9999)return;
    this.selectedYear=year;this.selectedMonth=date.getMonth()+1;this.selectedScheduleId="new";this.currentExportRecord=null;void this.loadScheduleData();
  }
  private switchTab(tab: "calendar" | "history"): void {
    if (this.busy || this.currentTab === tab) return;
    this.currentTab = tab;
    this.onTabChange?.(tab);
    if (!this.initialDataLoaded) { this.updateView(); if (!this.loading) void this.loadData(); return; }
    this.generationId++; this.loading = false;
    if (tab === "calendar") void this.loadScheduleData(); else void this.loadData();
  }
  private async changeSite(id: string): Promise<void> { if (this.busy || this.selectedSiteId === id) return; this.selectedSiteId = id; await this.newTarget(); }
  private async changeYear(year: number): Promise<void> { if (this.busy || this.selectedYear === year) return; this.selectedYear = year; await this.newTarget(); }
  private async changeMonth(month: number): Promise<void> { if (this.busy || this.selectedMonth === month) return; this.selectedMonth = month; await this.newTarget(); }
  private async changeSchedule(id: string): Promise<void> { if (this.busy || this.selectedScheduleId === id) return; this.selectedScheduleId = id; this.currentExportRecord = null; this.selectedRowKey = null; await this.loadScheduleData(); }
  private async newTarget(): Promise<void> { this.selectedScheduleId = "new"; this.currentExportRecord = null; this.selectedRowKey = null; await this.loadScheduleData(); }
  private changeHistoryFilter(filters: typeof this.historyFilter): void { if (this.busy) return; this.historyFilter = filters; this.updateHistoryList(); this.history.setData(this.filteredHistoryRows, this.selectedExportId); this.view.renderKpi({ currentTab: "history" } as ScheduleToolbarState, null, this.filteredHistoryRows, "", this.getTargetMonthStr()); }
  private async navigateToStoredSchedule(id: string, site: string, month: string): Promise<void> {
    if (this.busy) return;
    this.currentTab = "calendar"; this.selectedSiteId = site;
    [this.selectedYear, this.selectedMonth] = month.split("-").map(Number);
    this.selectedScheduleId = id; this.currentExportRecord = null; this.selectedRowKey = null; await this.loadScheduleData();
  }
  private actorKey(): string { return this.session ? `${this.session.userId}|${this.session.role}|${this.session.expiresAt}` : ""; }
  private createActionSnapshot(): ActionSnapshot { return { generationId: this.generationId, siteId: this.selectedSiteId, targetMonth: this.getTargetMonthStr(), selectedScheduleId: this.selectedScheduleId, actorKey: this.actorKey(), exportId: this.currentExportRecord?.id || null }; }
  private isActionCurrent(s: ActionSnapshot): boolean { return this.current(s.generationId) && !!this.session && this.actorKey() === s.actorKey && this.selectedSiteId === s.siteId && this.getTargetMonthStr() === s.targetMonth && this.selectedScheduleId === s.selectedScheduleId && (this.currentExportRecord?.id || null) === s.exportId; }
  private getActionsContext(): ScheduleActionsContext {
    const snapshot = this.createActionSnapshot(), current = () => this.isActionCurrent(snapshot);
    const bridge = window.appBridge;
    return {
      snapshot, isCurrent: s => this.isActionCurrent(s), isAlive: () => !this.isDestroyed && !!this.session && this.actorKey() === snapshot.actorKey,
      beginAction: () => {
        if (!current() || this.busy || this.loading || this.loadError || !this.session || !["admin", "planner"].includes(this.session.role)) return null;
        const lease = ++this.operationSequence; this.activeOperation = lease; this.busy = true;
        window.addEventListener("beforeunload", this.beforeUnloadHandler); this.updateView(); return lease;
      },
      endAction: lease => {
        if (this.isDestroyed || this.activeOperation !== lease) return;
        this.activeOperation = null; this.busy = false; window.removeEventListener("beforeunload", this.beforeUnloadHandler); this.updateView();
      },
      readResult: <T>(result: BridgeResult<T>, label: string) => this.readResult(result, label),
      resolveCheck: key => {
        if (!current()) return;
        const target={siteId:snapshot.siteId, month:snapshot.targetMonth, scheduleId:snapshot.selectedScheduleId};
        if (key==="holiday") this.openWorkflow?.({menu:"operations",holiday:{year:this.selectedYear,returnTo:target}});
        else if (key==="folder") this.openWorkflow?.({menu:"operations",setting:"scheduleExportDir"});
        else if (key==="team" || key==="assignment" || key==="employment") this.openWorkflow?.({menu:"sites",target,issue:"assignments"});
        else {
          this.currentTab="calendar"; this.updateView();
          const simulate = this.container.querySelector<HTMLButtonElement>("#btn-schedule-simulate");
          if (key==="hours" && simulate && !simulate.disabled) simulate.click();
          else this.container.querySelector<HTMLElement>("#schedule-screen")?.scrollIntoView({block:"start"});
        }
      },
      refreshContext: async (exportId=snapshot.exportId??undefined) => {
        if (!bridge || !current()) return null;
        const response = await bridge.getSchedulePreparationContext(Number(snapshot.targetMonth.slice(0, 4)),exportId);
        if (!current()) return null;
        const context = this.readResult(response, "게시 폴더 조회");
        if (!context || context.year !== Number(snapshot.targetMonth.slice(0, 4)) || !context.publishDirectory) throw new Error("게시 폴더를 확인하지 못했습니다. 설정을 확인하고 다시 조회해 주세요.");
        return context;
      },
      missingHolidayYear: this.prepContext?.publicHolidayDates.length === 0 ? this.prepContext.year : undefined,
      site: this.sites.find(s => s.id === this.selectedSiteId) || null, targetMonth: snapshot.targetMonth, session: this.session,
      previewData: this.calendarPreviewData, selectedScheduleId: this.selectedScheduleId, storedSchedules: this.storedSchedules, currentExportRecord: this.currentExportRecord,
      onScheduleCreated: async (record,simulation) => {
        if (!bridge || !current()) return null;
        const response = await bridge.listMonthlySchedules();
        if (!current()) return null;
        const all = this.readArray(response, "저장 후 확인. 다시 저장하지 말고 목록을 새로고침해 주세요"), saved = all.find(s => s.id === record.id);
        const expected = simulation?.items??this.calendarPreviewData?.items??[];
        if(simulation&&JSON.stringify(saved?.simulation)!==JSON.stringify(simulation.changes))throw new Error("저장한 변경 내역이 다릅니다. 다시 저장하지 말고 이력을 확인하세요.");
        const signature = (it: Pick<MonthlyScheduleRecord["items"][number], "employeeCode" | "teamLabel" | "workDate" | "dutyCode" | "startTime" | "endTime" | "breakMinutes" | "sortOrder">) => JSON.stringify([it.employeeCode, it.teamLabel || "", it.workDate, it.dutyCode, it.startTime || "", it.endTime || "", it.breakMinutes, it.sortOrder ?? 0]);
        if (!saved || saved.siteId !== snapshot.siteId || saved.scheduleMonth !== snapshot.targetMonth || saved.patternId !== record.patternId || JSON.stringify(saved.items.map(signature).sort()) !== JSON.stringify(expected.map(signature).sort())) throw new Error("저장 후 조회 내용이 다릅니다. 다시 저장하지 말고 목록을 새로고침해 확인해 주세요.");
        this.storedSchedules = all; this.selectedScheduleId = saved.id; this.currentExportRecord = null; this.generationId++;
        this.calendarPreviewData = labelSchedulePreview(buildRosterFromStoredSchedule(saved, this.prepContext!.warningSettings, this.prepContext!.publicHolidayDates), this.shiftPatterns.find(p => p.id === saved.patternId) || null);
        this.updateHistoryList(); this.updateView(); return this.getActionsContext();
      },
      onExportCompleted: async record => {
        if (!bridge || !current()) return false;
        const response = await bridge.listSchedulePlanExports();
        if (!current()) return false;
        const all = this.readArray(response, "생성 이력 조회"), found = all.find(e => e.id === record.id);
        if (!found || found.scheduleId !== snapshot.selectedScheduleId || found.scheduleMonth !== snapshot.targetMonth || found.outputPath !== record.outputPath) throw new Error("생성 이력과 파일 대상을 확인하지 못했습니다. 새로고침해 확인해 주세요.");
        this.currentExportRecord = found; this.exportsList = all; this.updateHistoryList(); this.updateView(); return true;
      },
      onPublishCompleted: async record => {
        if (!bridge || !current()) return false;
        const response = await bridge.listSchedulePlanExports();
        if (!current()) return false;
        const all = this.readArray(response, "게시 이력 조회"), found = all.find(e => e.id === record.id);
        if (!found || found.scheduleId !== snapshot.selectedScheduleId || found.publishStatus !== "published" || found.publishedPath !== record.publishedPath) throw new Error("게시 이력과 실제 경로를 확인하지 못했습니다. 다시 게시하지 말고 새로고침해 확인해 주세요.");
        this.exportsList = all; this.currentExportRecord = found; this.updateHistoryList(); this.updateView(); return true;
      },
    };
  }
  private async handleCreateSchedule(): Promise<void> { await executeCreateSchedule(this.getActionsContext()); }
  private async handleExportExcel(): Promise<void> { await executeExportExcel(this.getActionsContext()); }
  private async handlePublishSchedule(): Promise<void> { await executePublishSchedule(this.getActionsContext()); }
  private updateHistoryList(): void { this.historyRows = joinSchedulePlanExports(this.exportsList, this.storedSchedules, this.sites); this.filteredHistoryRows = filterScheduleHistory(this.historyRows, this.historyFilter); }
  private getTargetMonthStr(): string { return `${this.selectedYear}-${String(this.selectedMonth).padStart(2, "0")}`; }
}
