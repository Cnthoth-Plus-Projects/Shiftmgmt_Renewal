import type { DistributionComparison, DistributionRow, DistributionShift } from "../../shared/domain/performance-distribution";
import { formatMinutesToHours } from "./performance-model";
import { escapeHtml } from "./performance-view";
import { WorkforceDialog } from "./workforce-dialog";

const dutyNames: Record<string, string> = { D: "주간", E: "석간", N: "야간", OT: "연장" };
const changeNames = {
  same: "일치", replacement: "근무자 변경", cancelled: "근무 취소",
  added: "추가근무", missing: "누락 확인", time: "시간 변경"
};
const changed = (row: DistributionRow) => row.change !== "same" || row.duplicate || row.issue;
export const distributionCount = (file: DistributionComparison) => file.rows.filter(changed).length;
const duration = (minutes: number | null) => minutes === null ? "시간 확인" : formatMinutesToHours(minutes);

function person(shift: DistributionShift | undefined, empty: string) {
  if (!shift) return '<span class="dist-empty">' + empty + '</span>';
  const clock = shift.start && shift.end
    ? shift.start + "–" + shift.end + (shift.end < shift.start ? " (익일)" : "") + " · " : "";
  return `<strong>${escapeHtml(shift.name)}</strong><small>${escapeHtml(clock)}${duration(shift.minutes)}</small>`;
}

function explain(row: DistributionRow) {
  if (row.duplicate) return "같은 이름의 근무 시간이 겹칩니다. 동명이인인지 먼저 확인하세요. 두 번 입력했다면 중복된 칸만 지우세요.";
  if (row.issue) return row.issue;
  switch (row.change) {
    case "replacement": return "실제로 근무한 분의 이름을 확인하세요. 대체근무라면 변경 계획과 대체근무자 투입 이력에 같은 이름을 적어 주세요.";
    case "cancelled": return "실제로 근무하지 않았으면 그대로 두세요. 근무했다면 None 또는 휴무를 지우고 실제 근무자를 확인하세요.";
    case "missing": return "배포 당시 근무가 회신에서 빠졌습니다. 실수로 지웠다면 복원하고 실제로 쉬었다면 변경 계획에 None을 적어 주세요.";
    case "added": return "추가로 근무한 분과 근무일을 확인하세요. 연장근무는 시작·종료 시각도 확인하세요.";
    case "time": return "근무 시간과 휴게시간을 대조하세요. 연장근무는 엑셀의 시작·종료 시각을 확인하세요.";
    default: return "";
  }
}

function renderRow(row: DistributionRow, index: number, readOnly: boolean) {
  const flagged = row.duplicate || row.issue || row.change === "missing";
  const state = flagged ? "check" : row.change === "same" ? "same" : "changed";
  const label = row.change === "same" && flagged ? "확인 필요" : changeNames[row.change];
  const a = row.plan?.minutes, b = row.actual?.minutes;
  const diff = a != null && b != null && b !== a
    ? `<small>${b > a ? "+" : "−"}${duration(Math.abs(b - a))}</small>` : "";
  return `<tr data-state="${state}">
    <th scope="row">${escapeHtml(row.date || "날짜 확인")} ${escapeHtml(dutyNames[row.duty] ?? row.duty)}
      <small>${escapeHtml(row.source)}</small></th>
    <td>${person(row.plan, "배정 없음")}</td>
    <td>${person(row.actual, row.change === "cancelled" ? "근무 안 함" : "확인 필요")}</td>
    <td><span class="dist-badge">${label}</span>${row.duplicate ? '<small>중복 의심</small>' : ""}${diff}</td>
    <td>${readOnly ? escapeHtml(explain(row)) : changed(row) ? `<button type="button" class="perf-btn-secondary" data-resolve="${index}"
      aria-expanded="false" aria-controls="dist-help-${index}">조치하기</button>` : ""}</td>
    </tr>${!readOnly && changed(row) ? `<tr id="dist-help-${index}" class="dist-help" hidden><td colspan="5">
      <strong>${escapeHtml(row.date)} · ${escapeHtml(row.source)}</strong>
      <ol><li>아래 ‘회신 엑셀 열기’를 누르고 위에 적힌 칸을 찾으세요.</li>
      <li>${escapeHtml(explain(row))}</li>
      <li>수정했다면 저장하고 엑셀을 닫은 후 ‘다시 읽고 비교’를 누르세요.</li></ol>
    </td></tr>` : ""}`;
}

interface ComparisonActions {
  openWorkbook: (fileId: string) => void;
  reread: (fileId: string) => void;
  intake: () => void;
}

export class DistributionDialog {
  private dialog = new WorkforceDialog();

  close() { this.dialog.close(); }

  show(files: DistributionComparison[], selectedId: string | undefined, actions?: ComparisonActions) {
    if (!files.length) return;
    const content = document.createElement("div");
    content.className = "dist-compare";
    content.innerHTML = `<div class="dist-filters">
      <label>회신 파일<select id="dist-file">${files.map((file, i) =>
        `<option value="${i}">${escapeHtml(file.month + " · " + file.site + " · " + file.fileName)} · ${file.baseline ? "차이 " + distributionCount(file) + "건" : "원본 확인"}</option>`
      ).join("")}</select></label>
      <label class="dist-only"><input type="checkbox" id="dist-only">차이만 보기</label>
      </div><div class="dist-summary" aria-live="polite"></div><div class="dist-rows"></div>
      <p class="dist-hint">회신 파일 전체를 비교합니다. 변경 계획이 비어 있으면 기본 근무자를 적용합니다. 일반 근무는 근무표, 연장근무는 회신에 적힌 시각에서 휴게시간을 뺍니다. 비교해도 수당은 승인되지 않습니다.</p>`;
    const select = content.querySelector<HTMLSelectElement>("#dist-file")!;
    const only = content.querySelector<HTMLInputElement>("#dist-only")!;
    const summary = content.querySelector<HTMLElement>(".dist-summary")!;
    const table = content.querySelector<HTMLElement>(".dist-rows")!;
    select.selectedIndex = Math.max(0, files.findIndex(file => file.fileId === selectedId));
    const current = () => files[select.selectedIndex];
    const render = (switchFile: boolean) => {
      const file = current();
      const baseline = file.baseline;
      const changes = distributionCount(file);
      if (switchFile) only.checked = changes > 0;
      only.disabled = !baseline || !file.rows.length;
      const visible = only.checked ? file.rows.filter(changed) : file.rows;
      const source = baseline
        ? `<div class="dist-source">${baseline.published ? "배포본" : "출력본"} · ${escapeHtml(baseline.name)}
          ${Number.isFinite(Date.parse(baseline.exportedAt)) ? " · " + new Date(baseline.exportedAt).toLocaleString("ko-KR") + " 출력" : ""}
          ${baseline.legacy ? " · 이전 양식으로 같은 근무지·월의 유일한 원본 기준" : ""}</div>` : "";
      const duplicate = file.rows.filter(row => row.duplicate).length;
      const missing = file.rows.filter(row => row.change === "missing").length;
      summary.innerHTML = source + (file.notice ? `<p class="dist-warning">${escapeHtml(file.notice)}
        <button type="button" class="perf-btn-secondary" id="dist-intake">접수 현황 보기</button></p>` : "")
        + (baseline ? `<div class="dist-counts">전체 ${file.rows.length}건 <strong>차이·확인 ${changes}건</strong>
            <span>누락 확인 ${missing}건</span><span>중복 의심 ${duplicate}건</span></div>` : "");
      table.innerHTML = !baseline ? "" : visible.length ? `<table aria-label="배포 근무표와 회신 실적">
        <thead><tr><th>근무일 · 엑셀 위치</th><th>배포 근무표</th><th>회신 실적</th><th>비교 결과</th><th>확인 방법</th></tr></thead>
        <tbody>${visible.map((row,index) => renderRow(row,index,!actions)).join("")}</tbody></table>`
        : `<p class="dist-none">${only.checked ? "배포 근무표와 회신이 일치합니다." : "이 파일에는 비교할 근무가 없습니다."}</p>`;
      if (!actions) summary.querySelector("#dist-intake")?.remove();
      table.scrollTop = 0;
    };
    content.addEventListener("click", e => {
      const button = (e.target as Element).closest("button");
      if (!button) return;
      if (button.id === "dist-intake") { this.close(); actions?.intake(); return; }
      const target = button.getAttribute("aria-controls");
      if (!target) return;
      const help = content.querySelector<HTMLElement>("#" + target)!;
      help.hidden = !help.hidden;
      button.setAttribute("aria-expanded", String(!help.hidden));
      button.textContent = help.hidden ? "조치하기" : "안내 접기";
      if (!help.hidden) help.scrollIntoView({ block: "nearest" });
    });
    select.addEventListener("change", () => render(true));
    only.addEventListener("change", () => render(false));
    render(true);
    this.dialog.open({
      id: "perf-distribution", title: "배포 근무표와 회신 비교", width: "1080px", content,
      initialFocusSelector: "#dist-file",
      buttons: !actions ? [{ id:"dist-close", label:"닫기", variant:"secondary", onClick:()=>this.close() }] : [
        { id: "dist-open", label: "회신 엑셀 열기", variant: "secondary", onClick: () => actions.openWorkbook(current().fileId) },
        { id: "dist-reread", label: "다시 읽고 비교", variant: "primary", onClick: () => {
          const id = current().fileId;
          this.close();
          actions.reread(id);
        } },
        { id: "dist-close", label: "닫기", variant: "secondary", onClick: () => this.close() }
      ]
    });
  }
}
