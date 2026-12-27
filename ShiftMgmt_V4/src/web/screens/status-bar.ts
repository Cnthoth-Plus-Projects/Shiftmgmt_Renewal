// 실제 API 기반 하단 상태줄 컴포넌트
import type { AuthSession } from "../../shared/domain/model";
import type { PerformanceSyncStatus } from "../../shared/bridge/contracts";

export interface StatusBarOptions {
  container: HTMLElement;
  session: AuthSession;
  onSessionExpired?: () => void;
  manualOnly?: () => boolean;
}

export class StatusBar {
  private container: HTMLElement;
  private session: AuthSession;
  private onSessionExpired?: () => void;
  private hasReportedSessionExpired = false;
  private generation = 0;
  private isDestroyed = false;
  private pollInterval: number | null = null;
  private fetching: Promise<void> | null = null;
  private lastStaticCheck = 0;
  private readonly onVisible = () => { if (this.canAutoRefresh()) void this.refresh(true); };

  constructor(private readonly options: StatusBarOptions) {
    this.container = options.container;
    this.session = options.session;
    this.onSessionExpired = options.onSessionExpired;
  }

  public async render(): Promise<void> {
    const currentGen = ++this.generation;
    this.container.innerHTML = "";

    if (this.pollInterval !== null) {
      window.clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    const footer = document.createElement("footer");
    footer.className = "footer-statusbar";
    footer.setAttribute("role", "status");
    footer.setAttribute("aria-live", "polite");

    // 기본 로딩 뼈대
    footer.innerHTML = `
      <div class="statusbar-details" aria-label="프로그램 상태">
      <div class="status-cell" id="sb-db">
        <span class="status-dot-green"></span>
        <span class="sb-label">DB: 확인 중…</span>
      </div>
      <div class="status-cell" id="sb-sync">
        <span class="sb-label">동기화: 확인 중…</span>
      </div>
      <div class="status-cell" id="sb-pending">
        <span class="sb-label">대기 파일: 확인 중…</span>
      </div>
      ${
        this.session.role === "admin"
          ? `
      <div class="status-cell" id="sb-watch">
        <span class="sb-label">감시: 확인 중…</span>
      </div>
      <div class="status-cell" id="sb-update">
        <span class="sb-label">업데이트: 확인 중…</span>
      </div>
      `
          : ""
      }
      </div>
      <div class="status-cell status-cell-right" id="sb-system">
        <span>시스템 준비됨</span>
        <span class="status-version" id="sb-version">버전 확인 중…</span>
      </div>
    `;

    this.container.appendChild(footer);

    (window as unknown as { statusBar?: StatusBar }).statusBar = this;

    document.addEventListener("visibilitychange", this.onVisible);
    this.pollInterval = window.setInterval(() => {
      if (this.canAutoRefresh() && !this.fetching) void this.runCheck(footer, false);
    }, 2500);

    // 실제 데이터 비동기 조회
    if (!this.isStale(currentGen) && this.canAutoRefresh()) await this.refresh(true);
  }

  private canAutoRefresh(): boolean {
    return !document.hidden && !this.isDestroyed && !this.options.manualOnly?.();
  }

  public destroy(): void {
    this.isDestroyed = true;
    document.removeEventListener("visibilitychange", this.onVisible);
    this.generation++;
    if (this.pollInterval !== null) {
      window.clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    delete (window as unknown as { statusBar?: StatusBar }).statusBar;
    this.container.innerHTML = "";
  }

  public async refresh(automatic = false): Promise<void> {
    if (this.fetching) await this.fetching;
    if (automatic && !this.canAutoRefresh()) return;
    const footer = this.container.querySelector("footer");
    if (footer && !document.hidden && !this.isDestroyed) await this.runCheck(footer, true);
  }

  private handleAuthError(res: { ok: boolean; errorCode?: string }): boolean {
    if (!res.ok && res.errorCode === "AUTH_SESSION_REQUIRED") {
      if (!this.hasReportedSessionExpired) {
        this.hasReportedSessionExpired = true;
        this.destroy();
        this.onSessionExpired?.();
      }
      return true;
    }
    return false;
  }


  private runCheck(footer: HTMLElement, forceStatic: boolean): Promise<void> {
    if (this.fetching) return this.fetching;
    const gen = this.generation;
    const refreshStatic = forceStatic || Date.now() - this.lastStaticCheck >= 60_000;
    if (refreshStatic) this.lastStaticCheck = Date.now();
    this.fetching = Promise.all([
      this.readPerformanceStatus(gen, footer),
      refreshStatic ? this.readInstallationStatus(gen, footer) : undefined
    ]).then(() => {}).finally(() => { this.fetching = null; });
    return this.fetching;
  }

  private async readPerformanceStatus(gen: number, footer: HTMLElement): Promise<void> {
    const result = await window.appBridge?.getPerformanceSyncState({
      includeRefresh: true
    }).catch(() => null);
    if (this.isStale(gen) || (result && this.handleAuthError(result))) return;
    const state = result?.ok ? result.data : null;
    this.showPerformanceStatus(state, footer);
  }

  public showPerformanceStatus(state: PerformanceSyncStatus | null, footer = this.container.querySelector("footer")): void {
    if (!footer || this.isDestroyed) return;
    const info = state?.refresh;
    let label = "동기화: 확인 실패";
    if (state) {
      if (state.status === "scanning" || state.status === "parsing") label = "동기화: 가져오기 진행 중";
      else if (state.status === "completed") label = state.updatedAt ? `동기화: 완료 (${state.updatedAt})` : "동기화: 완료";
      else if (state.status === "error") label = "동기화: 오류";
      else label = "동기화: 처리 이력 없음";
    }
    this.setLabel(footer, "#sb-sync", label);
    this.setLabel(footer, "#sb-pending", info ? `대기 파일: ${info.pendingCount}개` : "대기 파일: 확인 실패");
    if (this.session.role === "admin") this.showWatchStatus(footer, info?.watch?.isRunning);
  }

  private async readInstallationStatus(gen: number, footer: HTMLElement): Promise<void> {
    const [health, update] = await Promise.all([
      window.appBridge?.getAppHealth().catch(() => null),
      this.session.role === "admin" ? window.appBridge?.getUpdateState().catch(() => null) : null
    ]);
    if (this.isStale(gen) || (health && this.handleAuthError(health)) || (update && this.handleAuthError(update))) return;
    const version = footer.querySelector<HTMLElement>("#sb-version");
    const appVersion = health?.ok && health.data.appVersion?.trim();
    const install = health?.ok ? health.data.installation : undefined;
    const testing = install?.channel === "test";
    if (version) {
      version.classList.toggle("is-test", testing);
      version.textContent = appVersion ? (testing ? "시험판 · " : "버전 ") + appVersion : "버전 확인 불가";
      version.title = install ? (testing ? "시험판 · 연습 자료" : "정식판") + (install.build ? " · 빌드 " + install.build : "") : "";
    }
    const configured = health?.ok && health.data.databaseConfigured;
    this.setLabel(footer, "#sb-db", health?.ok ? (configured ? "DB: 경로 설정됨" : "DB: 확인 필요") : "DB: 확인 실패");
    const dot = footer.querySelector("#sb-db > span");
    if (dot) dot.className = configured ? "status-dot-green" : "status-dot-red";
    if (this.session.role === "admin") {
      this.setLabel(footer, "#sb-update", testing ? "시험판 · 자동 업데이트 안 함" : update?.ok
        ? (update.data.checksOnLaunch ? "업데이트: 실행 시 자동 확인" : "설치판은 실행 시 자동 확인") : "업데이트: 확인 실패");
    }
  }

  private setLabel(footer: HTMLElement, id: string, label: string): void {
    const cell = footer.querySelector(`${id} .sb-label`);
    if (cell && cell.textContent !== label) cell.textContent = label;
  }

  private showWatchStatus(footer: HTMLElement, running: boolean | undefined): void {
    const cell = footer.querySelector<HTMLElement>("#sb-watch");
    if (!cell || cell.dataset.running === String(running)) return;
    cell.dataset.running = String(running);
    cell.replaceChildren();
    const dot = document.createElement("span");
    dot.className = running ? "status-dot-green" : "status-dot-red";
    const label = document.createElement("span");
    label.className = "sb-label";
    label.textContent = running === undefined ? "감시: 확인 실패" : running ? "폴더 감시 중" : "감시 중단";
    cell.append(dot, label);
    if (running !== false) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "btn-restart-watch";
    button.className = "btn-statusbar-restart";
    button.textContent = "다시 시작";
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = "시작 중…";
      const result = await window.appBridge?.restartFileWatch().catch(() => null);
      if (this.isDestroyed || (result && this.handleAuthError(result))) return;
      if (result?.ok) await this.refresh();
      if (button.isConnected) {
        button.textContent = "다시 시도";
        button.disabled = false;
      }
    };
    cell.append(button);
  }
  private isStale(gen: number): boolean {
    return this.isDestroyed || this.generation !== gen;
  }

}
