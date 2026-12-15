import type { AllowanceBridge } from "../../shared/bridge/contracts";
import type { AllowanceCalculationResultRecord as Row } from "../../shared/domain/allowance-service";
import { payday, payoutDates, payoutGroups, payoutTarget, regularPayday, validPayoutDate } from "../../shared/domain/allowance-payout";
import { WorkforceDialog } from "./workforce-dialog";
import { mountAllowanceDialog } from "./allowance-actions";
import { formatCurrency } from "./allowance-model";
import { escapeHtml as esc } from "./allowance-view";

const amount = (rows: Row[]) => formatCurrency(rows.reduce((sum, row) => sum + row.snapshot.totalAllowanceAmount, 0));

interface PayoutOptions {
  initialDate: string;
  rows: Row[];
  bridge: AllowanceBridge;
  reload: () => Promise<Row[]>;
  preview: (rows: Row[], date: string) => void;
}

export class PayoutDialog {
  private dialog = new WorkforceDialog();
  busy = false;

  close() { this.dialog.close(); }

  open(options: PayoutOptions): void {
    if (this.busy) return;
    let rows = options.rows;
    let date = options.initialDate;
    let query = "";
    let picked = new Set<string>();
    let confirmation: { rows: Row[]; early: string | null } | undefined;
    const { overlay, token } = mountAllowanceDialog({
      dialog: this.dialog, id: "allowance-payout-dialog", large: true,
      title: "지급일 조정 및 품의", closeButtonId: "payout-close",
      initialFocusSelector: "#payout-day",
      contentHtml: `<div class="pay-tools">
        <label>1. 급여일 선택<input id="payout-day" type="date" value="${esc(date)}"></label>
        <label>직원 찾기<input id="payout-search" type="search" placeholder="이름 또는 사번"></label>
        <button type="button" id="payout-select" class="allowance-btn secondary">검색 결과 모두 선택</button>
      </div>
      <p class="pay-help">2. 전체 근무지의 전월·당월 근무분입니다. 퇴사 예정자는 날짜를 조정한 뒤 왼쪽에 체크하세요. 이미 품의한 금액은 제외됩니다.</p>
      <div id="payout-notice" role="status"></div>
      <div class="pay-scroll"><table class="pay-grid"><thead><tr>
        <th>선택</th><th>직원 · 근무월</th><th>지급 예정 · 처리 상태</th><th>선택일 품의액</th><th>직원별 일괄 조정</th>
      </tr></thead><tbody id="payout-list"></tbody></table></div>
      <div id="payout-confirm"></div><div class="pay-summary" id="payout-total" aria-live="polite"></div>`,
      buttons: [{ id:"payout-cancel", label:"닫기", onClick: () => this.close() },
        { id:"payout-preview", label:"3. 품의서 미리보기", variant:"primary", onClick: () => {
          const targets = selected();
          if (this.busy || confirmation || !targets.length || !validPayoutDate(date)) return;
          this.close();
          options.preview(targets, date);
        }}]
    });
    const find = <T extends HTMLElement = HTMLElement>(id: string) => overlay.querySelector<T>("#" + id)!;
    const selected = () => rows.filter(r => picked.has(r.id) && r.status === "approved" && payday(r) === date);
    const summary = () => {
      const list = selected();
      find("payout-total").textContent = `선택 ${new Set(list.map(r => r.employeeCode)).size}명 · ${list.length}건   ${amount(list)}`;
      find<HTMLButtonElement>("payout-preview").disabled = this.busy || !!confirmation || !list.length;
    };
    const render = (message = "") => {
      const valid = validPayoutDate(date);
      const month = date.slice(0, 7);
      const groups = valid ? payoutGroups(rows).filter(g => g.month === month ||
        regularPayday(g.first.workDate).startsWith(month) || g.open.some(r => payday(r) === date))
        .sort((a, b) => Number(b.suggested) - Number(a.suggested) ||
          Number(b.supplemental) - Number(a.supplemental) || a.first.employeeName.localeCompare(b.first.employeeName, "ko")) : [];
      const shown = groups.filter(g => (g.first.employeeName + " " + g.first.employeeCode).toLowerCase().includes(query.toLowerCase()));
      const due = shown.map(g => g.open.filter(row => payday(row) === date));
      const retirementCount = new Set(groups.filter(g => g.suggested).map(g => g.first.employeeCode)).size;
      const pending = groups.reduce((n,g) => n + g.pending.length, 0);
      const notice = find("payout-notice");
      notice.textContent = !valid ? "달력에서 지급할 날짜를 선택하세요." : [message,
        retirementCount ? `퇴사 예정 ${retirementCount}명은 조기 지급 여부를 확인하세요.` : "",
        pending ? `검토 대기·반려 ${pending}건은 제외했습니다. 수당 관리에서 먼저 검토하세요.` : ""].filter(Boolean).join(" ");
      notice.hidden = !notice.textContent;
      const list = find("payout-list");
      list.innerHTML = shown.map(({ first, retirement, month: worked, locked, pending, open, supplemental }, i) => {
        const eligible = due[i];
        const canAdvance = date < regularPayday(first.workDate) && date.slice(0, 7) >= worked && open.some(row => payday(row) !== date);
        const canClear = open.some(row => row.earlyPayoutDate);
        const detail = [open.length ? payoutDates(open).join(", ") : "",
          supplemental ? "추가 정산 · 새로 승인한 건만" : "",
          locked.length ? `품의 완료 ${amount(locked)} 제외` : "",
          pending.length ? `검토 필요 ${pending.length}건` : ""].filter(Boolean);
        return `<tr>
          <td><input type="checkbox" data-pick="${i}" aria-label="${esc(first.employeeName)} ${worked} 근무분 선택" ${!eligible.length ? "disabled" : eligible.every(row => picked.has(row.id)) ? "checked" : ""}></td>
          <td><strong>${esc(first.employeeName)}</strong> ${esc(first.employeeCode)} <span class="pay-line">${esc(worked)} 근무분</span>
          ${retirement ? `<span class="pay-retire">퇴사일 ${esc(retirement)}</span>` : ""}</td>
          <td>${detail.map(line => `<span class="pay-line">${esc(line)}</span>`).join(" ")}</td>
          <td>${eligible.length ? `<strong>${amount(eligible)}</strong> <span class="pay-line">${eligible.length}건</span>` : "—"}</td>
          <td>${canAdvance ? `<button type="button" class="allowance-btn secondary" data-advance="${i}">${esc(date.slice(5))}로 조정</button>` : ""}
          ${canClear ? `<button type="button" class="allowance-btn secondary" data-clear="${i}">정규일 복귀</button>` : ""}
          ${!canAdvance && !canClear ? (eligible.length ? "선택 가능" : open.length ? "다른 급여일" : "대상 없음") : ""}</td>
        </tr>`;
      }).join("") || '<tr><td colspan="5">해당 수당이 없습니다. 급여일과 검색어를 확인하세요.</td></tr>';
      const all = find<HTMLButtonElement>("payout-select");
      const visible = due.flat();
      const allPicked = () => visible.length > 0 && visible.every(r => picked.has(r.id));
      const updateSelect = () => {
        all.disabled = !visible.length;
        all.textContent = allPicked() ? "검색 결과 선택 해제" : "검색 결과 모두 선택";
      };
      list.querySelectorAll<HTMLInputElement>("[data-pick]").forEach(box => {
        box.onchange = () => {
          for (const row of due[Number(box.dataset.pick)]) {
            if (box.checked) picked.add(row.id); else picked.delete(row.id);
          }
          updateSelect();
          summary();
        };
      });
      updateSelect();
      all.onclick = () => {
        const clear = allPicked();
        for (const row of visible) {
          if (clear) picked.delete(row.id); else picked.add(row.id);
        }
        render();
      };
      list.querySelectorAll<HTMLButtonElement>("[data-advance],[data-clear]").forEach(button => {
        button.onclick = () => {
          const group = shown[Number(button.dataset.advance ?? button.dataset.clear)];
          confirmation = { rows:group.open, early:button.dataset.advance !== undefined ? date : null };
          const target = confirmation.early ?? regularPayday(group.first.workDate);
          const after = group.open.filter(r => r.workDate > target).length;
          const confirm = find("payout-confirm");
          confirm.innerHTML = `<div class="pay-confirm-box"><p><strong>${esc(group.first.employeeName)} (${esc(group.first.employeeCode)}) · ${esc(group.month)} 근무분</strong><br>
            전체 근무지의 검토 승인 ${group.open.length}건 ${amount(group.open)}을 <strong>${esc(target)}</strong> 지급으로 저장합니다.
            ${after ? `지급일 뒤의 근무 ${after}건이 포함됩니다.` : ""} 저장해도 결재나 송금은 진행되지 않습니다.</p>
            <button type="button" class="allowance-btn secondary" id="payout-back">취소</button>
            <button type="button" class="allowance-btn primary" id="payout-save">지급일 저장</button></div>`;
          find("payout-back").onclick = () => { clearConfirmation(); button.focus(); };
          find("payout-save").onclick = () => void save();
          find("payout-save").focus();
          summary();
        };
      });
      summary();
    };
    const clearConfirmation = () => {
      confirmation = undefined;
      find("payout-confirm").replaceChildren();
      summary();
    };
    const save = async () => {
      if (this.busy || !confirmation) return;
      const { rows: targets, early } = confirmation;
      this.busy = true;
      this.dialog.setProcessing(true, "지급일 저장 중", token);
      const fields = overlay.querySelectorAll<HTMLInputElement>("input");
      fields.forEach(field => field.disabled = true);
      let message = "";
      let saved = false;
      try {
        const response = await options.bridge.setCalculationEarlyPayout({
          calculationId:targets[0].id, targets:targets.map(payoutTarget), earlyPayoutDate:early
        });
        saved = response.ok;
        message = response.ok ? `${targets[0].employeeName} ${targets.length}건의 지급일을 저장했습니다.` : response.message;
        rows = await options.reload();
        const present = new Set(rows.filter(r => r.status === "approved" && payday(r) === date).map(r => r.id));
        picked = new Set([...picked].filter(id => present.has(id)));
      } catch {
        rows = [];
        picked.clear();
        message = (saved ? "저장했지만 목록을 불러오지 못했습니다." : "저장 결과를 확인할 수 없습니다.") + " 창을 닫고 새로고침하세요.";
      } finally {
        this.busy = false;
        if (this.dialog.isCurrent(token)) {
          this.dialog.setProcessing(false, "", token);
          fields.forEach(field => field.disabled = false);
          clearConfirmation();
          render(message);
        }
      }
    };
    find<HTMLInputElement>("payout-day").onchange = e => {
      date = (e.target as HTMLInputElement).value;
      picked.clear();
      clearConfirmation();
      render();
    };
    find<HTMLInputElement>("payout-search").oninput = e => {
      query = (e.target as HTMLInputElement).value.trim();
      clearConfirmation();
      render();
    };
    render();
  }
}
