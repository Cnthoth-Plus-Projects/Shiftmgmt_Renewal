import { copyGuidance, guideSteps } from "./workflow-guide";
import { WorkforceDialog } from "./workforce-dialog";
import type {
  PerformanceFileSyncStateSnapshot,
  PerformanceQueueItem,
  PerformanceStartupRecoveryStatusSnapshot
} from "../../shared/domain/performance-file";
import { escapeHtml } from "./performance-view";
import { summarizeIntakeIssues } from "./performance-intake-issues";

export interface PerformanceWatchStatusInfo {
  isWatching: boolean | null;
  message?: string;
  issues?: string[];
  watchFolder?: string;
  autoProcess?: boolean;
}

export interface PerformanceIntakeCallbacks {
  onRetryRecovery: () => Promise<void>;
  onReadFiles: () => void;
  onOpenGuide: (topic: string) => void;
  onSelectFile?: (file: PerformanceQueueItem) => void;
}

const steps = ["폴더 열기", "엑셀 넣기", "결과 확인"] as const;
const nextLabels = ["폴더를 열었어요 · 다음", "파일을 넣었어요 · 다음", "파일 읽고 결과 확인하기"] as const;

function displayTime(value?: string | null): string {
  if (!value) return "기록 없음";
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString("ko-KR", {timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short"})
    : value;
}

export class PerformanceIntakeModal {
  private dialog = new WorkforceDialog();

  public show(
    syncState: PerformanceFileSyncStateSnapshot | null,
    recoveryStatus: PerformanceStartupRecoveryStatusSnapshot | null,
    pendingFiles: PerformanceQueueItem[],
    watchStatus: PerformanceWatchStatusInfo | null,
    callbacks: PerformanceIntakeCallbacks,
    showStatus = false
  ): void {
    this.close();
    const watchFolder = watchStatus?.watchFolder;
    const syncLabel = {idle: "대기 중", scanning: "파일 찾는 중", parsing: "엑셀 읽는 중", completed: "읽기 완료", error: "읽기 오류"} as const;
    const issues = summarizeIntakeIssues([...(recoveryStatus?.issues || []), ...(watchStatus?.issues || [])]);
    const content = document.createElement("div");
    content.className = "intake-content";
    content.innerHTML = `
      <div class="intake-progress"></div>
      <section class="intake-step" aria-labelledby="intake-step-title"></section>
      ${issues.missing.length ? `<section class="perf-source-notice" aria-label="원본 엑셀 확인 필요">
        <div class="perf-source-notice-heading"><strong>원본 엑셀 확인 필요</strong><span class="perf-source-count">${issues.missing.length}개 항목</span></div>
        <p>저장된 실적·승인·수당 기록은 유지됩니다. 원본이 필요하면 아래 근무지와 근무월을 보고 이전 PC나 별도 백업에서 엑셀을 찾아 주세요.</p>
        <details class="perf-source-details"><summary tabindex="0">대상 목록 보기 (${issues.missing.length}개)</summary>
        <ul>${issues.missing.map(issue => `<li title="${escapeHtml(issue.message)}">${escapeHtml(issue.label)}</li>`).join("")}</ul></details>
      </section>` : ""}
      ${issues.other.length ? `<details class="perf-intake-other-issues perf-intake-issues" open><summary id="intake-issue-summary" tabindex="0">파일 확인이 필요합니다 (${issues.other.length}건)</summary>
        <ul>${issues.other.map(issue => `<li>${escapeHtml(issue)}</li>`).join("")}</ul>
        <div class="perf-issue-actions">
          <button type="button" class="perf-btn-secondary" id="btn-intake-example" aria-haspopup="dialog">작성 예시 보기</button>
          <button type="button" class="perf-btn-secondary" id="btn-intake-read">수정한 실적 다시 읽기</button>
        </div></details>` : ""}
      <details class="intake-status" ${showStatus ? "open" : ""}>
        <summary tabindex="0" id="intake-status-summary">접수 파일과 읽기 상태 보기 <span>파일 ${pendingFiles.length}개</span></summary>
        <h4>접수 파일</h4>
        ${pendingFiles.length ? `<ul class="intake-files">${pendingFiles.map((file, index) => `
          <li><div><strong>${escapeHtml(file.fileName)}</strong><p>${escapeHtml(file.scheduleMonth || "근무월 미확인")} · ${escapeHtml(file.siteName || "근무지 미확인")} · ${file.entryCount}행</p>
          <small>받은 시각 ${escapeHtml(displayTime(file.receivedAt))}</small></div>
          <button type="button" class="btn-secondary perf-btn-select-file" data-idx="${index}" aria-label="${escapeHtml(file.fileName)} 실적 보기">실적 보기</button></li>`).join("")}</ul>` : "<p>현재 조회 범위에 접수된 엑셀 파일이 없습니다.</p>"}
        <h4>폴더 감시 및 동기화 상태</h4>
        <dl class="intake-status-grid"><dt>폴더 감시</dt><dd>${escapeHtml(watchStatus?.message || (watchStatus?.isWatching ? "감시 실행 중" : watchStatus?.isWatching === false ? "감시 정지" : "관리자만 조회할 수 있습니다"))}</dd>
          <dt>읽기 진행</dt><dd>${syncState ? syncLabel[syncState.status] : "조회 전"} · ${syncState?.processedCount ?? 0} / ${syncState?.totalCount ?? 0}개 파일</dd>
          ${syncState?.currentFileName ? `<dt>현재 처리 파일</dt><dd>${escapeHtml(syncState.currentFileName)}</dd>` : ""}
          ${syncState?.message ? `<dt>최근 메시지</dt><dd>${escapeHtml(syncState.message)}</dd>` : ""}</dl>
        ${recoveryStatus ? `<h4>시작 자동 복구 상태</h4><dl class="intake-status-grid">
          <dt>실행 여부</dt><dd>${recoveryStatus.hasRun ? "완료" : "미실행"}${recoveryStatus.completedAt ? ` · ${escapeHtml(displayTime(recoveryStatus.completedAt))}` : ""}</dd>
          <dt>근무표 복구</dt><dd>${recoveryStatus.restoredScheduleCount}건 복원 · ${recoveryStatus.skippedScheduleCount}건 건너뜀</dd></dl>
          <p>누락된 원본을 다시 넣었다면 복구를 재시도할 수 있습니다.</p>
          <button type="button" class="btn-secondary" id="btn-intake-retry-recovery">복구 재시도</button>` : ""}
      </details>`;

    const progress = content.querySelector<HTMLElement>(".intake-progress")!;
    const panel = content.querySelector<HTMLElement>(".intake-step")!;
    let current = 0;
    const renderStep = (step: number): void => {
      current = step;
      progress.replaceChildren(guideSteps(steps, step, "실적 엑셀 접수 순서"));
      if (step === 0) {
        panel.innerHTML = watchFolder ? `
          <h4 id="intake-step-title" tabindex="-1">실적을 넣을 폴더를 여세요</h4>
          <p>아래 주소를 복사한 뒤 Windows 파일 탐색기에서 여세요.</p>
          <div class="intake-location"><label for="intake-location-value">이 PC의 대기 폴더</label></div>
          <ol class="intake-instructions"><li>키보드에서 <kbd>Windows</kbd> + <kbd>E</kbd>를 함께 눌러 파일 탐색기를 여세요.</li>
          <li>맨 위 주소 표시줄을 누르고 <kbd>Ctrl</kbd> + <kbd>V</kbd>로 붙여 넣은 뒤 <kbd>Enter</kbd>를 누르세요.</li></ol>` : `
          <h4 id="intake-step-title" tabindex="-1">관리자에게 폴더 위치를 받으세요</h4>
          <p>아래 요청문을 복사해 관리자에게 보내세요. 폴더 주소를 받으면 파일 탐색기 맨 위 주소 표시줄에 붙여 넣고 Enter를 누르세요.</p>
          <div class="intake-location"><label for="intake-location-value">관리자에게 보낼 내용</label></div>`;
        const location = panel.querySelector<HTMLElement>(".intake-location")!;
        copyGuidance(location, watchFolder || "실적 엑셀을 접수하려고 합니다. 운영 관리에서 실적 대기 폴더 위치를 확인해 보내 주세요.",
          watchFolder ? "실적 대기 폴더 경로" : "관리자에게 전달할 요청 내용", watchFolder ? "대기 폴더 경로 복사" : "폴더 위치 요청문 복사");
        const field = location.querySelector("textarea")!;
        field.id = "intake-location-value";
        field.rows = 2;
        field.spellcheck = false;
      } else if (step === 1) {
        panel.innerHTML = `<h4 id="intake-step-title" tabindex="-1">작성한 실적 엑셀을 폴더에 넣으세요</h4>
          <ol class="intake-instructions"><li>배포받은 근무표 엑셀에 실제 근무 내용을 입력하고, <strong>저장한 뒤 엑셀을 닫으세요.</strong></li>
          <li>파일 탐색기에서 작성한 엑셀 파일을 한 번 누르고 <kbd>Ctrl</kbd> + <kbd>C</kbd>를 누르세요.</li>
          <li>앞서 연 대기 폴더로 돌아가 <kbd>Ctrl</kbd> + <kbd>V</kbd>를 누르세요. 폴더 안에 파일 이름이 보이면 다음으로 가세요.</li></ol>`;
      } else {
        panel.innerHTML = `<h4 id="intake-step-title" tabindex="-1">엑셀을 읽고 접수 결과를 확인하세요</h4>
          <p>아래 <strong>‘파일 읽고 결과 확인하기’</strong>를 누르면 실적 목록이 열립니다.</p>
          <p>목록에서 직원 이름을 누르고 근무일과 근무 시간이 엑셀과 맞는지 확인하세요. 승인 여부는 내용을 확인한 뒤 직접 결정합니다.</p>`;
      }
    };

    renderStep(0);
    const notice = content.querySelector(".perf-intake-issues");
    if (showStatus && notice) content.prepend(notice);
    content.querySelector("#btn-intake-example")?.addEventListener("click", () => {
      // 여러 종류의 문제가 섞여 있을 때는 전체 목차에서 필요한 예시를 고른다.
      const topics = new Set(issues.other.map(message => {
        if (message.includes("대체근무자 투입 이력")) return "substitute";
        if (/공휴일|법정휴일/.test(message)) return "holiday";
        if (message.includes("연장근무 ")) return "overtime";
        return "check";
      }));
      this.close();
      callbacks.onOpenGuide(topics.size === 1 ? [...topics][0]! : "start");
    });
    content.querySelector("#btn-intake-read")?.addEventListener("click", () => {
      this.close();
      callbacks.onReadFiles();
    });
    const moveTo = (step: number): void => {
      renderStep(step);
      previous.hidden = step === 0;
      next.textContent = nextLabels[step];
      panel.querySelector<HTMLElement>("#intake-step-title")?.focus({preventScroll: true});
      const body = overlay.querySelector(".workforce-modal-body");
      if (body) body.scrollTop = 0;
    };
    const overlay = this.dialog.open({
      id: "perf-intake-dialog", title: "실적 엑셀 접수", width: "660px", content,
      initialFocusSelector: showStatus ? (notice ? "#intake-issue-summary" : "#intake-status-summary") : "#intake-step-title",
      buttons: [
        {id: "btn-intake-prev", label: "이전 단계", variant: "secondary", onClick: () => moveTo(current - 1)},
        {id: "btn-intake-next", label: nextLabels[0], variant: "primary", onClick: () => {
          if (current < steps.length - 1) moveTo(current + 1);
          else { this.close(); callbacks.onReadFiles(); }
        }}
      ]
    });
    overlay.classList.add("perf-modal-backdrop");
    overlay.querySelector(".workforce-modal-header button")!.id = "btn-intake-ok";
    const previous = overlay.querySelector<HTMLButtonElement>("#btn-intake-prev")!;
    const next = overlay.querySelector<HTMLButtonElement>("#btn-intake-next")!;
    previous.hidden = true;

    content.querySelector("#btn-intake-retry-recovery")?.addEventListener("click", async () => {
      const token = this.dialog.captureToken();
      this.dialog.setProcessing(true);
      try {
        await callbacks.onRetryRecovery();
        if (this.dialog.isCurrent(token)) this.close();
      } finally {
        this.dialog.setProcessing(false, undefined, token);
      }
    });

    content.querySelectorAll<HTMLButtonElement>(".perf-btn-select-file").forEach(button => {
      button.addEventListener("click", () => {
        const file = pendingFiles[Number(button.dataset.idx)];
        if (file && callbacks.onSelectFile) { this.close(); callbacks.onSelectFile(file); }
      });
    });
  }

  public close(): void { this.dialog.close(); }
}
