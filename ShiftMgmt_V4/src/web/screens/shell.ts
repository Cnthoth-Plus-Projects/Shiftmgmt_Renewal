import { MonthCloseDialog } from "./month-close";
import type { CloseReturn } from "./workflow-guide";
// 앱 셸 (Shell, Header, Sidebar, Navigation, Content) 관리
import { PerformanceGuide } from "./performance-guide";
import type { PresetId } from "../../shared/domain/guide";
import type { AuthSession } from "../../shared/domain/model";
import { createThemeControl } from "../theme-controls";
import { StatusBar } from "./status-bar";
import { HomeScreen } from "./home";
import { AccessHistoryScreen } from "./access-history";
import { WorkforceScreen } from "./workforce";
import { OperationsScreen } from "./operations";
import { SitesScreen } from "./sites";
import { ScheduleScreen } from "./schedule";
import { PerformanceScreen } from "./performance";
import { AllowanceScreen } from "./allowance";
import { DashboardScreen } from "./dashboard";
import { WorkforceDialog } from "./workforce-dialog";
import { showConfirm, showNotice } from "./operations-ui";
import { SelfAccount } from "./self-account";
import { APP_LOGO_ALT_TEXT } from "../../shared/config/app-brand";

export interface ShellScreenOptions {
  container: HTMLElement;
  session: AuthSession;
  onSignOut: () => void;
  onSessionExpired?: () => void;
  initialLegacyReview?: boolean;
}

interface NavMenuItem {
  id: string;
  label: string;
  icon: string;
  group: "ready" | "ops" | "settle" | "admin";
  adminOnly?: boolean;
}

import { guideButton, type WorkflowTarget } from "./workflow-guide";
import type { RestoreCompletionNotice } from "../restore-feedback";

const MENU_ITEMS: NavMenuItem[] = [
  // 준비
  { id: "sites", label: "근무지 관리", icon: "domain", group: "ready" },
  { id: "workforce", label: "인력 관리", icon: "badge", group: "ready" },
  // 근무 운영
  { id: "schedule-create", label: "근무표 생성·배포", icon: "calendar_add_on", group: "ops" },
  { id: "schedule-status", label: "근무표 배포 이력", icon: "dashboard", group: "ops" },
  { id: "performance-intake", label: "실적 관리", icon: "upload_file", group: "ops" },
  // 정산
  { id: "allowance-calc", label: "수당 관리", icon: "calculate", group: "settle" },
  { id: "proposal-export", label: "품의·문서 출력", icon: "description", group: "settle" },
  { id: "dashboard", label: "대시보드", icon: "monitoring", group: "settle" },
  // 관리 (admin only)
  { id: "operations", label: "운영 관리", icon: "settings", group: "admin", adminOnly: true },
  { id: "user-mgmt", label: "사용자 관리", icon: "manage_accounts", group: "admin", adminOnly: true },
  { id: "access-history", label: "활동 이력", icon: "history", group: "admin", adminOnly: true },
];

const workspaceSections: Record<string, [summaryId: string, toolbarId: string, summaryLabel: string, toolsLabel: string]> = {
  sites: ["sites-kpis", "sites-toolbar-container", "근무지 현황", "근무지 검색·등록"],
  workforce: ["workforce-kpis", "workforce-list-container", "인력 현황", "직원 검색·등록"],
  "schedule-create": ["schedule-kpi-container", "schedule-toolbar-container", "근무표 요약", "근무표 선택·배포"],
  "schedule-status": ["schedule-kpi-container", "schedule-toolbar-container", "배포 요약", "배포 이력 조회 조건"],
  "performance-intake": ["perf-kpi-container", "perf-toolbar-container", "실적 건수", "실적 접수·조회 조건"],
  "allowance-calc": ["allowance-kpi-container", "allowance-toolbar-container", "수당 합계", "수당 조회·검토"],
  "proposal-export": ["allowance-kpi-container", "allowance-toolbar-container", "수당 합계", "품의·출력 조회 조건"],
  dashboard: ["dashboard-kpis", "dashboard-filters", "대시보드 요약", "집계 조건·요약"],
  "access-history": ["access-history-summary", "access-history-filters", "이력 조회 안내", "활동 이력 조회 조건"],
};

export class ShellScreen {
  private destroyThemeControl?: () => void;
  private container: HTMLElement;
  private session: AuthSession;
  private readonly exitDialog = new WorkforceDialog();
  private onSignOut: () => void;
  private onSessionExpired?: () => void;
  private readonly narrowViewport = window.matchMedia("(max-width: 600px)");
  private readonly sidebarCollapsed = {narrow: true, wide: false};
  private get isSidebarCollapsed(): boolean {
    return this.sidebarCollapsed[this.narrowViewport.matches ? "narrow" : "wide"];
  }
  private syncSidebarSize = (): void => {
    this.container.querySelector("#app-sidebar")?.classList.toggle("collapsed", this.isSidebarCollapsed);
    this.container.querySelector(".btn-sidebar-toggle")?.setAttribute("aria-expanded", String(!this.isSidebarCollapsed));
  };
  private currentTitle = "홈";
  private guide = new PerformanceGuide();
  private workspaceToggle?: HTMLButtonElement;
  private readonly smallWorkspace = window.matchMedia("(max-width: 1100px)");
  private readonly shortWorkspace = window.matchMedia("(max-height: 900px), (max-width: 1100px)");
  private readonly workspaceChoices = new Map<string, boolean>();
  private syncWorkspaceSize = (): void => {
    const main = this.container.querySelector<HTMLElement>("#main-content");
    if (main) this.syncWorkspaceControls(main);
  };

  private syncWorkspaceControls(main: HTMLElement, toggle = false): void {
    const button = this.workspaceToggle;
    if (!button) return;
    const id = MENU_ITEMS.find(item => item.label === this.currentTitle)?.id ?? "";
    const section = workspaceSections[id];
    button.hidden = !section;
    if (!section) {
      delete main.dataset.foldedWorkspace;
      return;
    }
    const [summaryId, toolbarId, summaryLabel, toolsLabel] = section;
    const small = this.smallWorkspace.matches;
    const mode = small ? "tools" : "summary";
    const key = id + (small ? "-narrow" : this.shortWorkspace.matches ? "-compact" : "-wide");
    let open = this.workspaceChoices.get(key) ?? (!small && (!this.shortWorkspace.matches || id === "dashboard"));
    if (toggle) {
      open = !open;
      this.workspaceChoices.set(key, open);
    }
    if (open) delete main.dataset.foldedWorkspace;
    else main.dataset.foldedWorkspace = mode;
    button.setAttribute("aria-controls", small ? summaryId + " " + toolbarId : summaryId);
    button.setAttribute("aria-expanded", String(open));
    button.textContent = (small ? toolsLabel : summaryLabel) + (open ? " 접기" : " 보기");
  }
  private workflow?: WorkflowTarget;
  private resumeClose = new MonthCloseDialog();
  private openWorkflow = (target: WorkflowTarget, resume?:CloseReturn): void => {
    if (target.menu === "operations" && this.session.role !== "admin") return;
    this.navigateWithDirtyCheck(() => {
      if (target.menu === "home") {
        this.currentTitle = "홈";
        const nav = this.container.querySelector<HTMLElement>(".nav-list");
        const home = nav?.querySelector<HTMLElement>('button[aria-label="홈"]');
        if (nav && home) this.updateActiveNav(nav, home);
      } else {
        this.syncActiveMenu(target.menu);
      }
      if (resume) {
        this.container.querySelector("#resume-month-close")?.remove();
        const back=guideButton(resume.tool?.tool==="payroll"?"급여 대조로 돌아가기":resume.tool?"전체 기간 점검으로 돌아가기":resume.month+" 마감으로 돌아가기",()=>this.navigateWithDirtyCheck(()=>{
          if (document.getElementById("month-close")) return;
          this.resumeClose.open(resume.month,this.openWorkflow,()=>{
            this.destroy(); (this.onSessionExpired || this.onSignOut)();
          },this.session.role,resume);
          back.remove();
        }));
        back.id="resume-month-close";
        back.className="header-workspace-tools";
        this.container.querySelector(".header-left")?.append(back);
      }
      this.workflow = target;
      this.noticeMessage = "";
      this.refreshMain();
      const main = this.container.querySelector<HTMLElement>("#main-content");
      main?.setAttribute("tabindex", "-1");
      main?.focus({preventScroll: true});
    });
  };
  private initialLegacyReview = false;
  private noticeMessage = "";
  private statusBar: StatusBar | null = null;
  private homeScreen: HomeScreen | null = null;
  private accessHistoryScreen: AccessHistoryScreen | null = null;
  private workforceScreen: WorkforceScreen | null = null;
  private operationsScreen: OperationsScreen | null = null;
  private sitesScreen: SitesScreen | null = null;
  private scheduleScreen: ScheduleScreen | null = null;
  private performanceScreen: PerformanceScreen | null = null;
  private allowanceScreen: AllowanceScreen | null = null;
  private dashboardScreen: DashboardScreen | null = null;
  private syncObserver: MutationObserver | null = null;
  private selfAccount: SelfAccount;

  constructor(options: ShellScreenOptions) {
    this.container = options.container;
    this.narrowViewport.addEventListener("change", this.syncSidebarSize);
    this.smallWorkspace.addEventListener("change", this.syncWorkspaceSize);
    this.shortWorkspace.addEventListener("change", this.syncWorkspaceSize);
    this.session = options.session;
    this.onSignOut = options.onSignOut;
    this.onSessionExpired = options.onSessionExpired;
    if (options.initialLegacyReview && this.session.role === "admin") {
      this.initialLegacyReview = true;
      this.currentTitle = "운영 관리";
    }
    this.selfAccount = new SelfAccount({
      getSession: () => this.session,
      onSessionChanged: session => { this.session = session; },
      onSessionExpired: () => { this.destroy(); (this.onSessionExpired || this.onSignOut)(); }
    });
  }

  public render(): void {
    this.destroyThemeControl?.();
    this.container.innerHTML = "";

    const shell = document.createElement("div");
    shell.className = "app-shell";

    // 1. 본문 바로가기 링크 (접근성)
    const skipLink = document.createElement("a");
    skipLink.href = "#main-content";
    skipLink.className = "skip-link";
    skipLink.textContent = "본문 바로가기";
    shell.appendChild(skipLink);

    // 2. 바디 (사이드바 + 메인 래퍼)
    const appBody = document.createElement("div");
    appBody.className = "app-body";

    // 사이드바
    const sidebar = this.createSidebar();
    appBody.appendChild(sidebar);

    // 메인 래퍼
    const mainWrapper = document.createElement("div");
    mainWrapper.className = "main-wrapper";

    // 헤더
    const header = this.createHeader(sidebar);
    mainWrapper.appendChild(header);

    // 메인 콘텐츠
    const mainContent = this.createMainContent();
    mainWrapper.appendChild(mainContent);

    appBody.appendChild(mainWrapper);
    shell.appendChild(appBody);

    // 3. 상태줄 컨테이너
    const statusContainer = document.createElement("div");
    shell.appendChild(statusContainer);

    this.container.appendChild(shell);

    // 상태줄 초기화
    this.statusBar = new StatusBar({
      container: statusContainer,
      session: this.session,
      manualOnly: () => this.performanceScreen !== null,
      onSessionExpired: () => {
        this.destroy();
        if (this.onSessionExpired) {
          this.onSessionExpired();
        } else {
          this.onSignOut();
        }
      },
    });
    void this.statusBar.render();
    this.observeSyncStatus(statusContainer);
  }

  public showRestoreCompletion(notice: RestoreCompletionNotice): void {
    this.container.querySelector("#shell-restore-completed")?.remove();
    const banner = document.createElement("div");
    banner.id = "shell-restore-completed";
    banner.className = "notice-banner";
    const description = document.createElement("span");
    description.setAttribute("role", "status");
    banner.append(description, guideButton("확인", () => banner.remove()));
    this.container.querySelector("#main-content")?.before(banner);

    const pendingCount = notice.pendingLegacyIdentityCount ?? 0;
    const reviewPath = this.session.role === "admin"
      ? "번호를 보거나 바꾸려면 ‘운영 관리 → 설정 → 백업·복원 → 임시 사번 확인·수정’을 여세요."
      : "번호를 확인하거나 바꿔야 하면 관리자에게 문의하세요.";
    const followUp = pendingCount > 0
      ? ` 사번이 비어 있던 과거 실적 ${pendingCount.toLocaleString("ko-KR")}건은 임시 사번으로 보관했습니다. ‘실적 관리’에서 근무월을 선택하고 ‘조회’를 누르세요. ${reviewPath}`
      : "";
    description.textContent = `데이터베이스 복원이 완료되었습니다. ${notice.tableCount}개 테이블을 복원했습니다.${followUp}`;
  }

  public destroy(): void {
    this.resumeClose.close();
    this.guide.close();
    this.exitDialog.close();
    this.narrowViewport.removeEventListener("change", this.syncSidebarSize);
    this.smallWorkspace.removeEventListener("change", this.syncWorkspaceSize);
    this.shortWorkspace.removeEventListener("change", this.syncWorkspaceSize);
    this.selfAccount.destroy();
    this.destroyThemeControl?.();
    this.destroyThemeControl = undefined;
    this.dashboardScreen?.destroy(); this.dashboardScreen = null;
    if (this.syncObserver) {
      this.syncObserver.disconnect();
      this.syncObserver = null;
    }
    if (this.homeScreen) {
      this.homeScreen.destroy();
      this.homeScreen = null;
    }
    if (this.accessHistoryScreen) {
      this.accessHistoryScreen.destroy();
      this.accessHistoryScreen = null;
    }

    if (this.workforceScreen) {
      this.workforceScreen.destroy();
      this.workforceScreen = null;
    }

    if (this.operationsScreen) {
      this.operationsScreen.destroy();
      this.operationsScreen = null;
    }
    if (this.sitesScreen) {
      this.sitesScreen.destroy();
      this.sitesScreen = null;
    }
    if (this.scheduleScreen) {
      this.scheduleScreen.destroy();
      this.scheduleScreen = null;
    }
    if (this.performanceScreen) {
      this.performanceScreen.destroy();
      this.performanceScreen = null;
    }
    if (this.allowanceScreen) {
      this.allowanceScreen.destroy();
      this.allowanceScreen = null;
    }
    if (this.statusBar) {
      this.statusBar.destroy();
      this.statusBar = null;
    }
    this.container.innerHTML = "";
  }

  private confirmExit(trigger: HTMLButtonElement): void {
    const content = document.createElement("div");
    const message = document.createElement("p");
    message.textContent = "저장한 근무표·실적·수당 등 업무 자료를 백업 파일로 한 번 더 보관할 수 있습니다. 백업하지 않아도 이미 저장한 자료는 PC에 남습니다. 백업 파일은 운영 관리에서 지정한 백업 폴더 안의 json 폴더에 저장합니다.";
    const dirty = () => this.sitesScreen?.isDirty() || this.operationsScreen?.isDirty();
    const status = document.createElement("p");
    status.setAttribute("role", "alert");
    status.textContent = dirty() ? "이 화면에 저장하지 않은 변경이 있습니다. 내용을 보관하려면 ‘취소’를 누르고 화면의 저장 버튼을 먼저 눌러 주세요." : "";
    content.append(message, status);
    let submitting = false;
    const finish = async (backup: boolean) => {
      if (submitting) return;
      if (this.dashboardScreen?.isBusy() || this.scheduleScreen?.isBusy() || this.sitesScreen?.isBusy() || this.allowanceScreen?.isBusy()) {
        status.textContent = "다른 작업을 처리하고 있습니다. 작업이 끝난 뒤 다시 눌러 주세요.";
        return;
      }
      if (backup && dirty()) {
        status.textContent = "아직 입력 중인 내용은 백업에 담을 수 없습니다. ‘취소’를 누르고 화면에서 저장한 뒤 다시 로그아웃해 주세요.";
        return;
      }
      submitting = true;
      this.exitDialog.setProcessing(true, backup ? "백업 파일을 저장하고 확인하고 있습니다…" : "로그아웃하고 있습니다…");
      try {
        const result = await window.appBridge?.signOut({ closeApplication: true, backup });
        if (!result?.ok) throw new Error(result?.message || "프로그램에 연결할 수 없습니다. 잠시 후 다시 눌러 주세요.");
        const waitingForLauncher = result.data?.launcherExitPending === true;
        if (!result.data?.applicationClosed && !waitingForLauncher) {
          this.exitDialog.close();
          this.onSignOut();
          return;
        }
        this.destroy();
        const card = document.createElement("main");
        card.className = "login-card card-center";
        const title = document.createElement("h1");
        title.textContent = "로그아웃했습니다";
        const detail = document.createElement("p");
        detail.textContent = (backup ? "백업 파일을 저장했습니다. " : "") + (waitingForLauncher
          ? "교대근무관리 실행기에서 ‘프로그램 종료’를 누르세요. 실행기가 보이지 않으면 작업 표시줄 알림 영역에서 실행 상태를 열 수 있습니다."
          : "이 창을 닫으세요. 다시 사용할 때는 바탕화면의 교대근무관리 시스템을 여세요.");
        card.append(title, detail);
        this.container.replaceChildren(card);
        if (!waitingForLauncher) window.close();
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : "종료하지 못했습니다. 다시 시도해 주세요.";
      } finally {
        submitting = false;
        this.exitDialog.setProcessing(false);
      }
    };
    this.exitDialog.open({
      id: "logout-backup-dialog", title: "종료하기 전에 백업할까요?", width: "520px",
      triggerElement: trigger, content, initialFocusSelector: "#exit-cancel",
      buttons: [
        { id: "exit-cancel", label: "취소", variant: "secondary", onClick: () => this.exitDialog.close() },
        { id: "exit-without-backup", label: "저장 안하고 닫기", variant: "secondary", onClick: () => finish(false) },
        { id: "exit-with-backup", label: "저장 후 닫기", variant: "primary", onClick: () => finish(true) }
      ]
    });
  }

  private navigateWithDirtyCheck(onNavigate: () => void): void {
    if (this.dashboardScreen?.isBusy()) { showNotice("작업 진행 중", "대시보드 파일을 저장하고 있습니다. 완료 후 이동해 주세요.", "warning"); return; }
    if (this.scheduleScreen && this.scheduleScreen.isBusy()) {
      showNotice(
        "작업 진행 중",
        "근무표 처리 작업이 진행 중입니다. 완료될 때까지 잠시만 기다려 주세요.",
      );
      return;
    }
    if (this.sitesScreen && this.sitesScreen.isBusy()) {
      showNotice(
        "작업 진행 중",
        "근무지 및 패턴 저장 작업이 진행 중입니다. 완료될 때까지 잠시만 기다려 주세요.",
        "warning"
      );
      return;
    }
    if (this.allowanceScreen && this.allowanceScreen.isBusy()) { showNotice("작업 진행 중", "수당 처리 작업이 진행 중입니다. 완료될 때까지 잠시만 기다려 주세요.", "warning"); return; }
    if (this.sitesScreen && this.sitesScreen.isDirty()) {
      showConfirm({
        title: "저장되지 않은 변경사항",
        message: "근무지 관리에 저장되지 않은 변경사항이 있습니다. 다른 화면으로 이동하시겠습니까?",
        subMessage: "이동하면 작성 중인 마법사 초안 내용이 모두 사라집니다.",
        confirmLabel: "이동하기 (변경사항 삭제)",
        cancelLabel: "계속 편집",
        variant: "danger",
        onConfirm: () => {
          if (this.sitesScreen) {
            this.sitesScreen.destroy();
            this.sitesScreen = null;
          }
          onNavigate();
        }
      });
      return;
    }

    if (this.operationsScreen && this.operationsScreen.isDirty()) {
      showConfirm({
        title: "저장되지 않은 변경사항",
        message: "운영 관리에 저장되지 않은 변경사항이 있습니다. 다른 화면으로 이동하시겠습니까?",
        subMessage: "이동하면 작성 중인 초안 내용이 모두 사라집니다.",
        confirmLabel: "이동하기 (변경사항 삭제)",
        cancelLabel: "계속 편집",
        variant: "danger",
        onConfirm: () => {
          if (this.operationsScreen) {
            this.operationsScreen.destroy();
            this.operationsScreen = null;
          }
          onNavigate();
        }
      });
      return;
    }
    onNavigate();
  }

  private observeSyncStatus(statusContainer: HTMLElement): void {
    const attachObserver = () => {
      const syncCell = statusContainer.querySelector("#sb-sync");
      if (!syncCell) return false;

      const updateCodeSpan = () => {
        const text = syncCell.textContent || "";
        let code = "";
        if (text.includes("완료")) {
          code = " completed";
        } else if (text.includes("진행 중")) {
          code = " scanning";
        } else if (text.includes("오류")) {
          code = " error";
        } else if (text.includes("처리 이력 없음")) {
          code = " idle";
        }

        const existing = syncCell.querySelector(".sb-status-code");
        if (existing) {
          if (existing.textContent !== code) {
            existing.textContent = code;
          }
        } else if (code) {
          const span = document.createElement("span");
          span.className = "sb-status-code home-sr-only";
          span.textContent = code;
          syncCell.appendChild(span);
        }
      };

      this.syncObserver = new MutationObserver(() => {
        this.syncObserver?.disconnect();
        try {
          updateCodeSpan();
        } finally {
          this.syncObserver?.observe(syncCell, { childList: true, subtree: true, characterData: true });
        }
      });

      this.syncObserver.observe(syncCell, { childList: true, subtree: true, characterData: true });
      updateCodeSpan();
      return true;
    };

    if (!attachObserver()) {
      const tempObserver = new MutationObserver(() => {
        if (attachObserver()) {
          tempObserver.disconnect();
        }
      });
      tempObserver.observe(statusContainer, { childList: true, subtree: true });
    }
  }

  private createSidebar(): HTMLElement {
    const sidebar = document.createElement("aside");
    sidebar.id = "app-sidebar";
    sidebar.className = `sidebar ${this.isSidebarCollapsed ? "collapsed" : ""}`;
    sidebar.setAttribute("aria-label", "사이드바 네비게이션");

    // 사이드바 상단 로고
    const sidebarHeader = document.createElement("div");
    sidebarHeader.className = "sidebar-header";
    const logoFrame = document.createElement("div");
    logoFrame.className = "sidebar-brand-image";
    const logo = document.createElement("img");
    logo.className = "sidebar-company-logo";
    logo.src = "/web/assets/brand-logo-transparent.png";
    logo.alt = APP_LOGO_ALT_TEXT;
    logo.width = 180;
    logo.height = 60;
    logoFrame.appendChild(logo);
    const brandCaption = document.createElement("span");
    brandCaption.className = "sidebar-logo-text";
    brandCaption.textContent = "교대근무관리 시스템";
    sidebarHeader.append(logoFrame, brandCaption);
    sidebar.appendChild(sidebarHeader);

    // 네비게이션 목록
    const nav = document.createElement("nav");
    nav.setAttribute("aria-label", "주 메뉴");

    const navList = document.createElement("ul");
    navList.className = "nav-list";

    // 홈 버튼
    const homeLi = document.createElement("li");
    const homeBtn = document.createElement("button");
    homeBtn.type = "button";
    homeBtn.className = "nav-item";
    if (this.currentTitle === "홈") this.updateActiveNav(navList, homeBtn);
    homeBtn.setAttribute("aria-label", "홈");
    homeBtn.title = "홈";
    homeBtn.innerHTML = `
      <span class="material-symbols-outlined" aria-hidden="true">home</span>
      <span class="nav-label">홈</span>
    `;
    homeBtn.addEventListener("click", () => {
      this.navigateWithDirtyCheck(() => {
        this.currentTitle = "홈";
        this.noticeMessage = "";
        this.updateActiveNav(navList, homeBtn);
        this.refreshMain();
      });
    });
    homeLi.appendChild(homeBtn);
    navList.appendChild(homeLi);

    // 그룹별 항목 렌더링
    const groups: Array<{ key: "ready" | "ops" | "settle" | "admin"; label: string; adminOnly?: boolean }> = [
      { key: "ready", label: "업무 준비" },
      { key: "ops", label: "근무 운영" },
      { key: "settle", label: "정산" },
      { key: "admin", label: "시스템", adminOnly: true },
    ];

    for (const grp of groups) {
      if (grp.adminOnly && this.session.role !== "admin") {
        continue; // 일반 사용자에게는 관리 그룹 미표시
      }

      // 그룹 헤더
      const grpHeaderLi = document.createElement("li");
      grpHeaderLi.className = "nav-group-header";
      grpHeaderLi.textContent = grp.label;
      navList.appendChild(grpHeaderLi);

      // 그룹 내 아이템
      const items = MENU_ITEMS.filter((item) => item.group === grp.key);
      for (const item of items) {
        if (item.adminOnly && this.session.role !== "admin") {
          continue;
        }

        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "nav-item";
        btn.setAttribute("aria-label", item.label);
        btn.title = item.label;
        btn.innerHTML = `
          <span class="material-symbols-outlined" aria-hidden="true">${item.icon}</span>
          <span class="nav-label">${item.label}</span>
        `;

        btn.dataset.id = item.id;
        btn.addEventListener("click", () => {
          this.navigateWithDirtyCheck(() => {
            this.noticeMessage = "";
            this.currentTitle = item.label;
            this.updateActiveNav(navList, btn);
            this.refreshMain();
          });
        });

        li.appendChild(btn);
        navList.appendChild(li);
        if (item.label === this.currentTitle) this.updateActiveNav(navList, btn);
      }
    }

    nav.appendChild(navList);
    sidebar.appendChild(nav);

    return sidebar;
  }

  private createHeader(sidebar: HTMLElement): HTMLElement {
    const header = document.createElement("header");
    header.className = "header-bar";

    const left = document.createElement("div");
    left.className = "header-left";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "btn-sidebar-toggle";
    toggleBtn.setAttribute("aria-label", "사이드바 접기/펼치기");
    toggleBtn.setAttribute("aria-controls", sidebar.id);
    toggleBtn.setAttribute("aria-expanded", String(!this.isSidebarCollapsed));
    toggleBtn.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">menu</span>`;
    toggleBtn.addEventListener("click", () => {
      this.sidebarCollapsed[this.narrowViewport.matches ? "narrow" : "wide"] = !this.isSidebarCollapsed;
      this.syncSidebarSize();
    });

    const divider = document.createElement("div");
    divider.className = "header-divider";

    const titleEl = document.createElement("h1");
    titleEl.className = "header-title";
    titleEl.id = "header-current-title";
    titleEl.textContent = this.currentTitle;
    const heading = document.createElement("div");
    heading.className = "header-heading";
    const appName = document.createElement("span");
    appName.className = "header-app-name";
    appName.textContent = "교대근무관리 시스템";
    heading.append(appName, titleEl);

    left.appendChild(toggleBtn);
    left.appendChild(divider);
    left.appendChild(heading);
    const workspaceToggle = document.createElement("button");
    workspaceToggle.type = "button";
    workspaceToggle.className = "header-workspace-tools";
    workspaceToggle.hidden = true;
    workspaceToggle.addEventListener("click", () => {
      const main = this.container.querySelector<HTMLElement>("#main-content");
      if (main) this.syncWorkspaceControls(main, true);
    });
    this.workspaceToggle = workspaceToggle;
    left.append(workspaceToggle);
    header.appendChild(left);

    const right = document.createElement("div");
    right.className = "header-user-actions";
    const help = document.createElement("button");
    help.type = "button";
    help.id = "gd-help";
    help.setAttribute("aria-haspopup", "dialog");
    help.setAttribute("aria-label", "현재 화면 도움말");
    help.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">help</span><span>도움말</span>';
    help.onclick = () => {
      let id = (MENU_ITEMS.find(item => item.label === this.currentTitle)?.id ?? "home") as PresetId;
      if (id === "operations") {
        if (this.container.querySelector("#settings-area-backup:not([hidden])")) id = "backup";
        if (this.container.querySelector("#settings-area-guides:not([hidden])")) id = "editing";
      }
      void this.guide.open("start", id);
    };
    right.appendChild(help);
    const theme = createThemeControl("shell");
    this.destroyThemeControl = theme.destroy;
    right.appendChild(theme.element);

    // 역할 칩
    const roleBadge = document.createElement("span");
    roleBadge.className = "role-badge";
    roleBadge.textContent = this.formatRole(this.session.role);

    // 계정 텍스트 (시안의 아바타 대신 텍스트)
    const userText = document.createElement("button");
    userText.type = "button";
    userText.id = "btn-self-account";
    userText.className = "user-name-text";
    userText.textContent = "내 계정 · " + (this.session.displayName || this.session.loginId);
    userText.setAttribute("aria-haspopup", "dialog");
    userText.addEventListener("click", () => this.selfAccount.open(userText));

    // 로그아웃 버튼
    const logoutBtn = document.createElement("button");
    logoutBtn.type = "button";
    logoutBtn.className = "btn-secondary btn-logout";
    logoutBtn.textContent = "로그아웃";
    logoutBtn.title = "백업 여부를 선택하고 로그아웃합니다";
    logoutBtn.addEventListener("click", () => this.confirmExit(logoutBtn));

    right.appendChild(roleBadge);
    right.appendChild(userText);
    right.appendChild(logoutBtn);
    header.appendChild(right);

    return header;
  }

  private createMainContent(): HTMLElement {
    const workflow = this.workflow;
    this.workflow = undefined;
    const main = document.createElement("main");
    main.className = "page-content";
    main.id = "main-content";
    this.syncWorkspaceControls(main);

    if (this.currentTitle === "홈") {
      this.homeScreen = new HomeScreen({
        scheduleSelection: workflow?.menu === "home" ? workflow.scheduleSelection : undefined,
        onOpenWorkflow: this.openWorkflow,
        container: main,
        session: this.session,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
      });
      this.homeScreen.render();
      return main;
    }

    if (this.currentTitle === "활동 이력") {
      this.accessHistoryScreen = new AccessHistoryScreen({
        container: main,
        session: this.session,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
      });
      this.accessHistoryScreen.render();
      return main;
    }

    if (this.currentTitle === "실적 관리") {
      this.performanceScreen = new PerformanceScreen({
        onQueryStatus: state => this.statusBar?.showPerformanceStatus(state),
        onOpenWorkflow: this.openWorkflow,
        guide: workflow?.menu === "performance-intake" ? workflow : undefined,
        container: main,
        session: this.session,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
      });
      this.performanceScreen.render();
      return main;
    }

    if (this.currentTitle === "근무표 생성·배포" || this.currentTitle === "근무표 배포 이력") {
      this.scheduleScreen = new ScheduleScreen({
        onOpenWorkflow: this.openWorkflow,
        target: workflow?.menu === "schedule-create" ? workflow.target : undefined,
        container: main,
        session: this.session,
        initialTab: this.currentTitle === "근무표 배포 이력" ? "history" : "calendar",
        onTabChange: tab => this.syncActiveMenu(tab === "history" ? "schedule-status" : "schedule-create"),
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
      });
      void this.scheduleScreen.render();
      void this.scheduleScreen.loadData();
      return main;
    }
    if (this.currentTitle === "근무지 관리") {
      this.sitesScreen = new SitesScreen({
        onOpenWorkflow: this.openWorkflow,
        guide: workflow?.menu === "sites" ? workflow : undefined,
        container: main,
        session: this.session,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
        onNavigateWorkforce: () => {
          this.currentTitle = "인력 관리";
          this.noticeMessage = "";
          const navList = this.container.querySelector<HTMLElement>(".nav-list");
          const workforceBtn = navList?.querySelector<HTMLButtonElement>('button[data-id="workforce"]');
          if (navList && workforceBtn) {
            this.updateActiveNav(navList, workforceBtn);
          }
          this.refreshMain();
        }
      });
      void this.sitesScreen.loadData();
      return main;
    }

    if (this.currentTitle === "인력 관리") {
      this.workforceScreen = new WorkforceScreen({
        container: main,
        session: this.session,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        },
        onNavigatePerformance: () => {
          this.currentTitle = "실적 관리";
          this.noticeMessage = "";
          const navList = this.container.querySelector<HTMLElement>(".nav-list");
          const perfBtn = navList?.querySelector<HTMLButtonElement>('button[data-id="performance-intake"]');
          if (navList && perfBtn) {
            this.updateActiveNav(navList, perfBtn);
          }
          this.refreshMain();
        },
      });
      void this.workforceScreen.render();
      return main;
    }

    if (this.currentTitle === "운영 관리") {
      const initialLegacyReview = this.initialLegacyReview;
      this.initialLegacyReview = false;
      this.operationsScreen = new OperationsScreen({
        container: main,
        session: this.session,
        initialTab: workflow?.menu === "operations" && workflow.holiday ? "holidays" : "settings",
        holiday: workflow?.menu === "operations" ? workflow.holiday : undefined,
        onReturnFromHolidays: target => this.openWorkflow(target ? {menu:"schedule-create", target} : {menu:"home"}),
        initialLegacyReview,
        initialFolderSetting: workflow?.menu === "operations" ? workflow.setting : undefined,
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        }
      });
      void this.operationsScreen.render();
      return main;
    }

    if (this.currentTitle === "사용자 관리") {
      this.operationsScreen = new OperationsScreen({
        container: main,
        session: this.session,
        initialTab: "users",
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        }
      });
      void this.operationsScreen.render();
      return main;
    }

    if (this.currentTitle === "대시보드") {
      this.dashboardScreen = new DashboardScreen({ container: main, session: this.session, onSessionExpired: () => { this.destroy(); if (this.onSessionExpired) this.onSessionExpired(); else this.onSignOut(); } });
      void this.dashboardScreen.render();
      return main;
    }

    if (this.currentTitle === "수당 관리" || this.currentTitle === "품의·문서 출력") {
      this.allowanceScreen = new AllowanceScreen({
        onOpenWorkflow: this.openWorkflow,
        guide: workflow?.menu === "allowance-calc" ? workflow : undefined,
        documentMonth: workflow?.menu === "proposal-export" ? workflow.month : undefined,
        proposalId: workflow?.menu === "proposal-export" ? workflow.proposalId : undefined,
        fileNotice: workflow?.menu === "proposal-export" ? workflow.fileNotice : undefined,
        reprintFormat: workflow?.menu === "proposal-export" ? workflow.reprintFormat : undefined,
        container: main,
        session: this.session,
        initialTab: this.currentTitle === "품의·문서 출력" ? "exports" : "results",
        onTabChange: tab => this.syncActiveMenu(tab === "exports" || tab === "proposals" ? "proposal-export" : "allowance-calc"),
        onSessionExpired: () => {
          this.destroy();
          if (this.onSessionExpired) {
            this.onSessionExpired();
          } else {
            this.onSignOut();
          }
        }
      });
      void this.allowanceScreen.render();
      return main;
    }

    if (this.noticeMessage) {
      const banner = document.createElement("div");
      banner.className = "notice-banner";
      banner.innerHTML = `
        <span class="material-symbols-outlined" aria-hidden="true">info</span>
        <span>${this.escape(this.noticeMessage)}</span>
      `;
      main.appendChild(banner);
    }

    const card = document.createElement("div");
    card.className = "content-card";
    card.innerHTML = `
      <h2 class="content-title">교대근무관리 시스템</h2>
      <p class="content-desc">
        로그인되었습니다. 현재 이용할 수 있는 기능은 다음과 같습니다.<br>
        - 사용자: <strong>${this.escape(this.session.displayName)}</strong> (${this.formatRole(this.session.role)})<br>
        - 현재 가능한 동작: 사이드바 접기/펼치기, 하단 상태줄 확인, 로그아웃<br>
        - 업무 메뉴(준비·운영·정산·관리)는 기능 연결 준비 중이며, 메뉴 선택 시 준비 안내가 표시됩니다.
      </p>
    `;
    main.appendChild(card);

    return main;
  }

  private refreshMain(): void {
    this.dashboardScreen?.destroy(); this.dashboardScreen = null;
    const titleEl = this.container.querySelector("#header-current-title");
    if (titleEl) {
      titleEl.textContent = this.currentTitle;
    }

    if (this.homeScreen) {
      this.homeScreen.destroy();
      this.homeScreen = null;
    }

    if (this.accessHistoryScreen) {
      this.accessHistoryScreen.destroy();
      this.accessHistoryScreen = null;
    }

    if (this.workforceScreen) {
      this.workforceScreen.destroy();
      this.workforceScreen = null;
    }

    if (this.operationsScreen) {
      this.operationsScreen.destroy();
      this.operationsScreen = null;
    }
    if (this.sitesScreen) {
      this.sitesScreen.destroy();
      this.sitesScreen = null;
    }
    if (this.scheduleScreen) {
      this.scheduleScreen.destroy();
      this.scheduleScreen = null;
    }
    if (this.performanceScreen) {
      this.performanceScreen.destroy();
      this.performanceScreen = null;
    }
    if (this.allowanceScreen) {
      this.allowanceScreen.destroy();
      this.allowanceScreen = null;
    }

    const oldMain = this.container.querySelector("#main-content");
    if (oldMain && oldMain.parentElement) {
      const newMain = this.createMainContent();
      oldMain.parentElement.replaceChild(newMain, oldMain);
    }
  }

  private syncActiveMenu(id: string): void {
    const item = MENU_ITEMS.find(menu => menu.id === id);
    if (!item) return;
    this.currentTitle = item.label;
    this.syncWorkspaceSize();
    const title = this.container.querySelector(".header-title");
    if (title) title.textContent = item.label;
    const nav = this.container.querySelector<HTMLElement>(".nav-list");
    const button = nav?.querySelector<HTMLElement>(`button[data-id="${id}"]`);
    if (nav && button) this.updateActiveNav(nav, button);
  }

  private updateActiveNav(navList: HTMLElement, activeBtn: HTMLElement): void {
    navList.querySelectorAll(".nav-item").forEach((btn) => {
      btn.classList.remove("active");
      btn.removeAttribute("aria-current");
    });
    activeBtn.classList.add("active");
    activeBtn.setAttribute("aria-current", "page");
  }

  private formatRole(role: string): string {
    switch (role) {
      case "admin":
        return "관리자";
      case "planner":
        return "기획자";
      case "operator":
        return "운영자";
      default:
        return role;
    }
  }

  private escape(str: string): string {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }
}
