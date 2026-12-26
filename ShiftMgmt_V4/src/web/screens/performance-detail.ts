import { lockedReturnGuide } from "../../shared/domain/performance-file";
import { CorrectionDialog } from "./correction-dialog";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import type { PerformanceOverviewRow, WorkConfirmation } from "../../shared/domain/performance-file";
import { renderWorkChecks } from "./work-confirmation";
import { describeOvertimeConflict, overlapTimeText } from "../../shared/domain/overtime-overlap";
import {
  deriveRowBadges,
  formatCurrencyOrUnsaved,
  formatMinutesToHours,
  formatSectionLabel,
  getPerformanceDuty,
  type PerformanceDutyContext
} from "./performance-model";
import { escapeHtml } from "./performance-view";

export interface PerformanceDetailCallbacks {
  onCorrectionChanged:(fileId:string,pending:boolean)=>void;
  onWorkConfirmed?: (entry: WorkConfirmation) => void;
  onOpenGuide: (row: PerformanceOverviewRow) => void;
  onEditAssignment?: (row: PerformanceOverviewRow) => void;
  onApprove: (row: PerformanceOverviewRow) => void;
  onCompare: (row: PerformanceOverviewRow) => void;
  onHistory: (row: PerformanceOverviewRow) => void;
  onHideRow: (row: PerformanceOverviewRow) => void;
  onReadCorrectedFile: (row: PerformanceOverviewRow) => void;
  onOpenSourceFile: (row: PerformanceOverviewRow) => void;
  onFinalizeFile: (fileId: string) => void;
  onReturnToPending: (fileId: string) => void;
}

function overlapNotice(row: PerformanceOverviewRow) {
  const conflicts = row.overtimeConflicts ?? [];
  const known = conflicts.every(item => item.overlapMinutes !== undefined);
  const messages = conflicts.map(describeOvertimeConflict);
  const others = row.entry.alerts.filter(alert => !messages.includes(alert.message) && !row.workChecks?.some(c=>c.guide===alert.message));
  return `<section class="perf-entry-notice perf-overlap">
    <div class="perf-notice-title">
      <strong>${known ? "이미 품의한 시간과 겹칩니다" : "기존 품의의 근무시간을 확인하세요"}</strong>
      <button type="button" id="btn-perf-resolve" class="perf-btn-primary"
        aria-controls="perf-resolve-steps" aria-expanded="false">조치하기</button>
    </div>
    <p>이번 회신 · ${escapeHtml(row.entry.employeeName)} · ${row.entry.sourceRowNumber}행 · ${escapeHtml(row.entry.workDate)}
      ${escapeHtml(row.entry.startTime ?? "")}~${escapeHtml(row.entry.endTime ?? "")}</p>
    ${conflicts.map(item => `<div class="perf-paid-match">
      <div>기존 품의 · ${escapeHtml(item.siteName)} ${item.sourceRow ? item.sourceRow + "행" : ""}</div>
      <div>${escapeHtml(item.workDate)} · ${escapeHtml(item.startTime ?? "?")}~${escapeHtml(item.endTime ?? "?")}${item.startTime && item.endTime && item.endTime <= item.startTime ? " (다음 날)" : ""}</div>
      <div>지급일 ${escapeHtml(item.payoutDate ?? "확인 필요")} · <b>${item.amount.toLocaleString("ko-KR")}원</b></div>
      <strong>겹친 시간 · ${escapeHtml(overlapTimeText(item))}</strong>
    </div>`).join("")}
    <div id="perf-resolve-steps" hidden>
      <ol>
        <li>회신 엑셀을 열고 연장근무 표의 <b>${row.entry.sourceRowNumber}행</b>을 확인하세요.
          <button type="button" id="btn-perf-open-file" class="perf-btn-secondary">원본 엑셀 열기</button></li>
        <li>${known
          ? "같은 근무를 옮겼다면 기존 품의 행을 원래대로 돌려놓으세요. 복사한 경우 새로 중복 입력한 칸만 비우세요. 추가로 일한 시간은 확인 후 겹치지 않는 시간만 빈 행에 적으세요."
          : "기존 품의서와 원본을 대조하세요. 시간이 불분명하면 임의로 바꾸지 말고 급여 담당자에게 확인하세요."}</li>
        <li>수정한 파일을 저장하고 엑셀을 닫은 뒤 아래 버튼을 누르세요.
          <button type="button" class="perf-btn-primary" id="btn-perf-read-corrected">수정한 실적 다시 읽기</button></li>
      </ol>
      <p>이미 결재한 금액은 바뀌지 않습니다. 중복된 근무는 다시 승인할 필요가 없습니다.</p>
    </div>
    ${others.length ? `<ul>${others.map(alert => `<li>${escapeHtml(alert.message)}</li>`).join("")}</ul>` : ""}
  </section>`;
}

export class PerformanceDetailPanel {
  private correction=new CorrectionDialog();
  private container: HTMLElement;
  private selectedRow: PerformanceOverviewRow | null = null;
  private calculationRecord: AllowanceCalculationResultRecord | null = null;
  private canPerformAction = false;
  private fileCanFinalize = false;
  private fileLocked = false;
  private callbacks: PerformanceDetailCallbacks;
  private dutyContext: PerformanceDutyContext = { sites: [], patterns: [], schedules: [] };

  constructor(container: HTMLElement, callbacks: PerformanceDetailCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  public setData(
    row: PerformanceOverviewRow | null,
    calculation: AllowanceCalculationResultRecord | null,
    canPerformAction: boolean,
    fileCanFinalize = false,
    fileLocked = false,
    dutyContext = this.dutyContext
  ): void {
    this.selectedRow = row;
    this.calculationRecord = calculation;
    this.canPerformAction = canPerformAction;
    this.fileCanFinalize = fileCanFinalize;
    this.fileLocked = fileLocked;
    this.dutyContext = dutyContext;
    this.render();
  }

  public destroy(): void {
    this.correction.close();
    this.container.innerHTML = "";
  }

  private render(): void {
    if (!this.selectedRow) {
      this.container.innerHTML = `
        <div class="perf-detail-header">
          <h3 class="perf-detail-title">실적 상세 정보</h3>
        </div>
        <div class="perf-detail-body">
          <div class="perf-state-box">
            <span class="material-symbols-outlined" aria-hidden="true">touch_app</span>
            <div class="perf-state-title">선택된 실적이 없습니다</div>
            <div class="perf-state-desc">좌측 표에서 실적 행을 선택하면 상세 내용과 승인 동작을 확인하실 수 있습니다.</div>
          </div>
        </div>
      `;
      return;
    }

    const row = this.selectedRow;
    const entry = row.entry;
    const badges = deriveRowBadges(row);
    const badgesHtml = badges
      .map(
        b =>
          `<span class="perf-badge ${b.className}" title="${escapeHtml(
            b.description || b.label
          )}">${escapeHtml(b.label)}</span>`
      )
      .join("");

    // 저장 수당 포맷 (D06: 0원과 미저장 구분)
    const hasCalc = Boolean(this.calculationRecord);
    const totalPay = this.calculationRecord?.snapshot?.totalAllowanceAmount;
    const payFormatted = formatCurrencyOrUnsaved(totalPay, hasCalc);

    // 시급
    const hourlyRateFormatted = entry.hourlyRate
      ? `${entry.hourlyRate.toLocaleString("ko-KR")}원`
      : "기본 시급 미설정";

    // 시간 문자열
    const timeRange =
      entry.startTime && entry.endTime ? `${entry.startTime} ~ ${entry.endTime}` : "-";

    // 권한 비활성화 이유
    const overlap = Boolean(row.overtimeConflicts?.length);
    const actionDisabledReason = row.correctionRevised ? "마지막 확인 뒤 회신이 다시 바뀌었습니다. 아래에서 변경 내용을 재확인하세요." : row.correctionPending ? "수정 요청 중입니다. 아래에서 수정본을 확인하거나 요청을 취소하세요." : overlap
      ? "중복 확인이 필요합니다. 실적 상세에서 조치하기를 누르세요."
      : row.assignmentIssue ? row.assignmentIssue
      : !this.canPerformAction
      ? "승인 담당 또는 관리자 권한이 필요합니다"
      : row.isChangeLocked
      ? row.changeLockedReason || "품의 완료 또는 잠금 상태입니다"
      : "";

    // 근무유형 한국어 포맷 (D07)
    const sectionKo = formatSectionLabel(entry.section);
    const workTypeKo =
      entry.workType === "substitute"
        ? "대체근무"
        : entry.workType === "holiday"
        ? "법정휴일"
        : entry.workType === "overtime"
        ? "연장근무"
        : entry.workType || sectionKo;
    const displayWorkType =
      workTypeKo === sectionKo ? workTypeKo : `${workTypeKo} (${sectionKo})`;
    const returnLocked = this.fileLocked || row.isChangeLocked;
    const duty = getPerformanceDuty(row, this.dutyContext);

    this.container.innerHTML = `
      <div class="perf-detail-header">
        <h3 class="perf-detail-title">실적 상세 정보</h3>
        <div class="perf-cell-badges">${badgesHtml}</div>
      </div>

      <div class="perf-detail-body">
        ${returnLocked ? `<section id="perf-return-lock" class="perf-entry-notice" role="status">${escapeHtml(lockedReturnGuide)}</section>` : ""}
        ${row.workChecks?.length ? '<section class="perf-entry-notice" id="perf-work-checks" role="status"></section>' : ""}
        ${overlap ? overlapNotice(row) : entry.alerts.some(alert=>!row.workChecks?.some(c=>c.guide===alert.message)) ? `<section class="perf-entry-notice">
          <div class="perf-notice-title">
            <strong>${entry.alerts.some(alert => alert.severity === "error") ? "승인 전 수정이 필요합니다" : "확인할 내용"}</strong>
            <button type="button" class="perf-btn-secondary" id="btn-entry-guide" aria-haspopup="dialog">작성 예시 보기</button>
          </div>
          <ul>${entry.alerts.filter(alert=>!row.workChecks?.some(c=>c.guide===alert.message)).map(alert=>`<li>${escapeHtml(alert.message)}</li>`).join("")}</ul>
        </section>` : ""}
        ${row.assignmentIssue ? `<div class="perf-notice-title">
          ${this.callbacks.onEditAssignment && row.assignmentEmployeeId
            ? '<button type="button" class="perf-btn-primary" id="btn-edit-assignment" aria-haspopup="dialog">배정 정보 수정하기</button>'
            : row.assignmentEmployeeId ? "계획 담당 또는 관리자에게 배정 기간 수정을 요청하세요." : "인력 관리에서 해당 사번을 먼저 확인하세요."}
          <span role="status" id="assignment-result"></span>
        </div>` : ""}
        <!-- 기본 정보 -->
        <div class="perf-detail-section">
          <div class="perf-detail-section-title">인력 및 근무 정보</div>
          <div class="perf-detail-grid">
            <span class="perf-detail-label">사번</span>
            <span class="perf-detail-value perf-cell-nowrap"><strong>${escapeHtml(
              entry.employeeCode || "-"
            )}</strong></span>

            <span class="perf-detail-label">이름</span>
            <span class="perf-detail-value perf-cell-nowrap">${escapeHtml(entry.employeeName || "-")} ${
      entry.employeeRank ? `(${escapeHtml(entry.employeeRank)})` : ""
    }</span>

            <span class="perf-detail-label">근무지 / 조</span>
            <span class="perf-detail-value">${escapeHtml(entry.siteName || "-")} / ${escapeHtml(
      entry.teamLabel || "-"
    )}</span>

            <span class="perf-detail-label">근무일자</span>
            <span class="perf-detail-value perf-cell-nowrap"><strong>${escapeHtml(
              entry.workDate || "-"
            )}</strong></span>

            <span class="perf-detail-label">근무유형</span>
            <span class="perf-detail-value"><span class="perf-duty-badge ${duty.className}">${escapeHtml(duty.label)}</span></span>

            <span class="perf-detail-label">실적 구분</span>
            <span class="perf-detail-value">${escapeHtml(displayWorkType)}</span>
          </div>
        </div>

        <!-- 근로 시간 -->
        <div class="perf-detail-section">
          <div class="perf-detail-section-title">근로 시간 내역</div>
          <div class="perf-detail-grid">
            <span class="perf-detail-label">근무 시간</span>
            <span class="perf-detail-value perf-cell-nowrap">${escapeHtml(timeRange)}</span>

            <span class="perf-detail-label">휴게 시간</span>
            <span class="perf-detail-value">${entry.breakMinutes}분</span>

            <span class="perf-detail-label">총 근로시간</span>
            <span class="perf-detail-value highlight perf-cell-nowrap">${
              entry.totalWorkMinutes
            }분 (${formatMinutesToHours(entry.totalWorkMinutes)})</span>

            <span class="perf-detail-label">기본 / 연장</span>
            <span class="perf-detail-value">${entry.baseWorkMinutes}분 / ${
      entry.overtimeMinutes
    }분</span>

            <span class="perf-detail-label">야간 근로</span>
            <span class="perf-detail-value">${entry.nightMinutes}분</span>
          </div>
        </div>

        <!-- 시급 및 저장 수당 -->
        <div class="perf-detail-section">
          <div class="perf-detail-section-title">시급 및 저장 수당</div>
          <div class="perf-detail-grid">
            <span class="perf-detail-label">적용 시급</span>
            <span class="perf-detail-value">${escapeHtml(hourlyRateFormatted)}</span>

            <span class="perf-detail-label">저장된 수당</span>
            <span class="perf-detail-value highlight perf-value-large">${escapeHtml(
              payFormatted
            )}</span>
          </div>
        </div>

        <!-- 정책 적용 정보 (POLICY-HISTORY-01) -->
        <div class="perf-detail-section">
          <div class="perf-detail-section-title">적용 정책 버전 및 기준</div>
          <div class="perf-detail-grid">
            <span class="perf-detail-label">정책 적용 상태</span>
            <span class="perf-detail-value">${(() => {
              const applied = (entry as unknown as { appliedPolicies?: { bindings?: Array<{ kind: string; ruleKey: string; versionNumber: number }> } }).appliedPolicies;
              if (!applied) return '<span class="policy-status-badge policy-status-past">기록 없음 (종전 데이터)</span>';
              if (!applied.bindings || applied.bindings.length === 0) return '<span class="policy-status-badge policy-status-past">미적용 (해당 정책 대상 아님)</span>';
              return applied.bindings.map((b) => {
                const kindLabel = b.kind === "substitute-eligibility" ? "대체수당" : "실제근무자";
                const ruleLabel = b.ruleKey === "substitute-legacy" ? "종전 방식" : b.ruleKey === "substitute-team-type-v1" ? "교대대체 한정" : b.ruleKey === "changed-worker-legacy" ? "원근무자 우선" : "실제근무자 우선";
                return `<span class="policy-version-badge">${escapeHtml(kindLabel)} V${b.versionNumber} (${escapeHtml(ruleLabel)})</span>`;
              }).join(" ");
            })()}</span>
          </div>
        </div>

        <!-- 원본 파일 및 증적 -->
        <div class="perf-detail-section">
          <div class="perf-detail-section-title">증적 및 원본 파일</div>
          <div class="perf-detail-grid">
            <span class="perf-detail-label">사유</span>
            <span class="perf-detail-value">${escapeHtml(entry.reason || "-")}</span>

            <span class="perf-detail-label">증적 내용</span>
            <span class="perf-detail-value">${escapeHtml(entry.evidence || "-")}</span>

            <span class="perf-detail-label">파일명</span>
            <span class="perf-detail-value">${escapeHtml(row.sourceFileName)}</span>

            <span class="perf-detail-label">수신 시각</span>
            <span class="perf-detail-value">${escapeHtml(row.sourceReceivedAt || "-")}</span>
          </div>
        </div>

        <!-- 승인 정보 -->
        ${
          row.latestApprovalAt
            ? `
          <div class="perf-detail-section">
            <div class="perf-detail-section-title">승인 정보</div>
            <div class="perf-detail-grid">
              <span class="perf-detail-label">승인자</span>
              <span class="perf-detail-value">${escapeHtml(row.latestApprovalByName || "-")}</span>

              <span class="perf-detail-label">승인 시각</span>
              <span class="perf-detail-value">${escapeHtml(row.latestApprovalAt)}</span>

              <span class="perf-detail-label">비고/사유</span>
              <span class="perf-detail-value">${escapeHtml(row.latestApprovalComment || "-")}</span>
            </div>
          </div>
        `
            : ""
        }
      </div>

      <!-- 액션 버튼 영역 -->
      <div class="perf-detail-actions">
        <!-- 실적은 원본 엑셀에서 수정하고 다시 읽은 뒤 승인한다. -->
        <div class="perf-action-btn-row">
          <button type="button" class="perf-btn-primary" id="btn-perf-approve" ${
            row.assignmentIssue || row.correctionPending || overlap || !(row.canApprove || row.reapprovalStatus === "pending") || !this.canPerformAction || row.isChangeLocked ? "disabled" : ""
          } title="${escapeHtml(actionDisabledReason || "실적을 승인합니다")}">
            <span class="material-symbols-outlined icon-18" aria-hidden="true">check_circle</span>
            <span>${row.needsReapproval ? "재승인" : "승인"}</span>
          </button>

        </div>

        ${!overlap && (row.canApprove || row.approvalStatus === "pending" || row.reapprovalStatus === "pending") && !row.isChangeLocked ? `
          ${entry.alerts.length ? "" : `<p class="perf-correction-help" id="perf-correction-help">아래 ‘원본 열기’를 누르세요. 원본 엑셀에서 해당 직원의 날짜와 근무시간을 고쳐 저장한 뒤 여기로 돌아오세요. ‘수정한 실적 다시 읽기’를 누르고 시간과 금액을 확인한 후 승인하세요.</p>`}
          <button type="button" class="perf-btn-secondary" id="btn-perf-read-corrected">수정한 실적 다시 읽기</button>
        ` : ""}

        <!-- 차이 비교 및 이력 -->
        <div class="perf-action-btn-row">
          <button type="button" class="perf-btn-secondary perf-btn-flex" id="btn-perf-compare" title="승인본이 있으면 승인 기록과 비교하고, 처음 받은 회신은 배포 근무표와 비교합니다.">
            <span class="material-symbols-outlined icon-18" aria-hidden="true">compare_arrows</span>
            <span>${row.latestApprovalId ? "승인본 비교" : "차이 비교"}</span>
          </button>

          <button type="button" class="perf-btn-secondary perf-btn-flex" id="btn-perf-history" title="승인 이력 확인">
            <span class="material-symbols-outlined icon-18" aria-hidden="true">history</span>
            <span>승인 이력</span>
          </button>
        </div>

        <!-- 원본 열기 및 행 숨김 (D07: 품의잠금 시 숨김 불가) -->
        <div class="perf-action-btn-row">
          ${overlap ? "" : `<button type="button" class="perf-btn-secondary perf-btn-flex" id="btn-perf-open-file" title="원본 엑셀 파일 열기">
            <span class="material-symbols-outlined icon-18" aria-hidden="true">description</span>
            <span>원본 열기</span>
          </button>`}

          ${
            row.approvalStatus === "approved"
              ? `
            <button type="button" class="perf-btn-secondary" id="btn-perf-hide-row" ${
              !row.canHideApprovedRow || row.isChangeLocked ? "disabled" : ""
            } title="${escapeHtml(
                  !row.canHideApprovedRow ? row.hideApprovedRowBlockedReason || "현재 상태에서는 숨길 수 없습니다" : row.isChangeLocked
                    ? "품의 완료 잠금으로 숨길 수 없습니다"
                    : "목록에서 숨김 (승인/수당 삭제 아님)"
                )}">
              <span class="material-symbols-outlined icon-18" aria-hidden="true">visibility_off</span>
              <span>숨김</span>
            </button>
          `
              : ""
          }
        </div>

        <div class="perf-action-btn-row"><button type="button" id="btn-perf-correction" class="perf-btn-secondary">${row.correctionRevised?"재확인 필요 · 변경 내용 비교":row.correctionPending?"수정 요청 중 · 수정본 확인":"회신 수정 요청 · 이력"}</button></div>
        <!-- 파일 단위 액션: 재승인본 확정 및 승인대기로 되돌리기 (D02) -->
        <div class="perf-action-btn-row perf-action-file-row">
          ${
            this.fileCanFinalize && !overlap && !row.correctionPending
              ? `
            <button type="button" class="perf-btn-primary perf-btn-flex" id="btn-perf-finalize-file" ${
              !this.canPerformAction ? "disabled" : ""
            } title="수정 실적의 재승인이 완료된 파일의 승인본을 정식 확정합니다">
              <span class="material-symbols-outlined icon-18" aria-hidden="true">task_alt</span>
              <span>파일 확정</span>
            </button>
          `
              : ""
          }

          ${
            row.approvalStatus === "approved" || row.reapprovalStatus === "completed"
              ? `
            <button type="button" class="perf-btn-secondary perf-btn-flex" id="btn-perf-return-pending" ${
              !this.canPerformAction || returnLocked ? "disabled" : ""
            } title="${escapeHtml(
                  returnLocked
                    ? lockedReturnGuide
                    : "취소 전 기록을 이력에 보관하고 파일 전체를 승인대기로 되돌립니다"
                )}">
              <span class="material-symbols-outlined icon-18" aria-hidden="true">undo</span>
              <span>승인대기 복귀</span>
            </button>
          `
              : ""
          }
        </div>
      </div>
    `;

    const workPanel = this.container.querySelector<HTMLElement>("#perf-work-checks");
    if (workPanel && row.workChecks) renderWorkChecks(workPanel,row.workChecks,this.canPerformAction,this.callbacks.onWorkConfirmed);
    this.container.querySelector("#btn-perf-correction")?.addEventListener("click",()=>void this.correction.open(row,this.canPerformAction,()=>this.callbacks.onReadCorrectedFile(row),pending=>this.callbacks.onCorrectionChanged(row.fileId,pending)));
    // 이벤트 리스너 연결
    const toggle = this.container.querySelector<HTMLButtonElement>("#btn-perf-resolve");
    const steps = this.container.querySelector<HTMLElement>("#perf-resolve-steps");
    if (toggle && steps) toggle.addEventListener("click", () => {
      steps.hidden = !steps.hidden;
      toggle.setAttribute("aria-expanded", String(!steps.hidden));
      toggle.textContent = steps.hidden ? "조치하기" : "안내 접기";
      if (!steps.hidden) steps.querySelector("button")?.scrollIntoView({block:"nearest"});
    });
    this.container.querySelector("#btn-entry-guide")?.addEventListener("click", () => this.callbacks.onOpenGuide(row));
    this.container.querySelector("#btn-edit-assignment")?.addEventListener("click", () => this.callbacks.onEditAssignment?.(row));
    this.container.querySelector("#btn-perf-approve")?.addEventListener("click", () => {
      this.callbacks.onApprove(row);
    });

    this.container.querySelector("#btn-perf-compare")?.addEventListener("click", () => {
      this.callbacks.onCompare(row);
    });

    this.container.querySelector("#btn-perf-history")?.addEventListener("click", () => {
      this.callbacks.onHistory(row);
    });

    this.container.querySelector("#btn-perf-read-corrected")?.addEventListener("click", () => this.callbacks.onReadCorrectedFile(row));
    this.container.querySelector("#btn-perf-open-file")?.addEventListener("click", () => {
      this.callbacks.onOpenSourceFile(row);
    });

    this.container.querySelector("#btn-perf-hide-row")?.addEventListener("click", () => {
      this.callbacks.onHideRow(row);
    });

    this.container.querySelector("#btn-perf-finalize-file")?.addEventListener("click", () => {
      this.callbacks.onFinalizeFile(row.fileId);
    });

    this.container.querySelector("#btn-perf-return-pending")?.addEventListener("click", () => {
      this.callbacks.onReturnToPending(row.fileId);
    });
  }
}
