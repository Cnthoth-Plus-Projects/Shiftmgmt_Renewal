import type { ScheduleRosterRow } from "./schedule-model";
import { calendarDutyClass, isCalendarOff, matchesFirst, matchesRosterSearch } from "./schedule-calendar-grid";
import { WorkforceDialog } from "./workforce-dialog";
import { renderPagination } from "../pagination";

const DAY_PAGE_SIZE = 10;
export function needsDaySearch(count: number): boolean {
  return count > DAY_PAGE_SIZE;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
export class ScheduleDayDialog {
  private dialog = new WorkforceDialog();
  private mount = el("div", "schedule-day-dialog");
  private body = el("tbody");
  private footer = el("div", "pagination-footer");
  private dayRows: ScheduleRosterRow[];
  private page = 1;
  private keyword = "";

  constructor(private date: string, rows: ScheduleRosterRow[], private isPublicHoliday: boolean, private rosterQuery = "") {
    this.dayRows = rows.filter(row => row.days[date] && row.days[date].dutyCode !== "—");
  }

  destroy(): void { this.dialog.close(); }

  open(): void {
    const workers = this.dayRows.filter(row => !isCalendarOff(row.days[this.date].dutyCode));
    const summary = el("div", "schedule-day-summary");
    summary.append(el("b", "", `${["일", "월", "화", "수", "목", "금", "토"][new Date(`${this.date}T12:00:00Z`).getUTCDay()]}요일`));
    if (this.isPublicHoliday) summary.append(el("span", "schedule-public-holiday-label", "공휴일"));
    summary.append(el("span", "", `근무 ${workers.length}명`), el("span", "", `휴무 ${this.dayRows.length - workers.length}명`), el("span", "", `전체 ${this.dayRows.length}명`));
    const searchable = needsDaySearch(this.dayRows.length);
    const label = el("label", "schedule-day-search-label", "조·이름 찾기");
    const search = el("input", "schedule-day-search");
    search.id = "schedule-day-search";
    search.type = "search";
    search.placeholder = "조명, 이름 또는 사번";
    search.value = this.keyword;
    label.htmlFor = search.id;
    label.append(search);
    const applySearch = () => {
      if (search.value === this.keyword) return;
      this.keyword = search.value;
      this.page = 1;
      this.renderRows();
    };
    search.addEventListener("compositionend", applySearch);
    search.addEventListener("input", event => {
      if (!(event instanceof InputEvent && event.isComposing)) applySearch();
    });

    const table = el("table", "schedule-day-table");
    const head = el("thead");
    const headings = el("tr");
    for (const text of ["조", "이름", "근무 유형", "근무 시간", "휴게", "실근무"]) headings.append(el("th", "", text));
    head.append(headings);
    table.append(head, this.body);
    const viewport = el("div", "schedule-day-table-viewport");
    viewport.append(table);
    this.mount.replaceChildren(summary, ...(searchable ? [label] : []), viewport, this.footer, el("p", "schedule-calendar-hint", "선택한 근무표의 예정 근무를 보여줍니다. 공휴일 날짜는 운영 관리의 목록을 사용하며, 근무 시간은 해당 근무표의 값을 표시합니다."));
    this.renderRows();
    this.dialog.open({ id: "schedule-day-modal", title: `${this.date} · 날짜별 근무`, width: "980px", content: this.mount, initialFocusSelector: searchable ? "#schedule-day-search" : "#btn-schedule-day-close", buttons: [{ id: "btn-schedule-day-close", label: "닫기", onClick: () => this.dialog.close() }] });
  }

  private renderRows(): void {
    const keyword = this.keyword.trim();
    const query = keyword || this.rosterQuery.trim();
    const hit = (row: ScheduleRosterRow) => !!query && matchesRosterSearch(row, query);
    const filtered = keyword ? this.dayRows.filter(hit)
      : query && needsDaySearch(this.dayRows.length) ? matchesFirst(this.dayRows, hit) : this.dayRows;
    const totalPages = Math.ceil(filtered.length / DAY_PAGE_SIZE);
    this.page = Math.max(1, Math.min(this.page, totalPages || 1));
    this.body.replaceChildren();
    if (this.body.parentElement?.parentElement) this.body.parentElement.parentElement.scrollTop = 0;
    for (const row of filtered.slice((this.page - 1) * DAY_PAGE_SIZE, this.page * DAY_PAGE_SIZE)) {
      const info = row.days[this.date], off = isCalendarOff(info.dutyCode), tr = el("tr"); tr.dataset.rowKey = row.rowKey;
      const name = el("td"); name.title = row.employeeCode;
      tr.classList.toggle("is-search-muted", !!query && !hit(row));
      name.append(hit(row) ? el("mark", "schedule-member-match", row.name) : row.name);
      const duty = el("td"); duty.append(el("span", `duty-badge ${calendarDutyClass(info.dutyCode)}`, info.dutyLabel));
      const overnight = info.startTime && info.endTime && info.endTime <= info.startTime;
      tr.append(el("td", "", row.displayName || row.shiftGroup), name, duty, el("td", "", off ? "—" : info.startTime && info.endTime ? `${info.startTime} ~ ${info.endTime}${overnight ? " (익일)" : ""}` : "시간 미등록"), el("td", "", off ? "—" : `${info.unpaidBreakMinutes ?? 0}분`), el("td", "", off ? "—" : `${Math.floor((info.actualWorkMinutes ?? 0) / 60)}시간 ${(info.actualWorkMinutes ?? 0) % 60}분`));
      this.body.append(tr);
    }
    if (!filtered.length) {
      const tr = el("tr");
      const td = el("td", "schedule-day-empty", this.dayRows.length ? "검색 결과가 없습니다. 조명이나 이름을 다시 확인해 주세요." : "이 날짜에 배정된 근무가 없습니다. 배정 기간과 대상 인원을 확인해 주세요.");
      td.colSpan = 6;
      tr.append(td);
      this.body.append(tr);
    }
    this.footer.hidden = totalPages <= 1;
    if (this.footer.hidden) { this.footer.replaceChildren(); return; }
    this.footer.replaceChildren(
      el("span", "", `조회 ${filtered.length}명 · ${filtered.length ? (this.page - 1) * DAY_PAGE_SIZE + 1 : 0}–${Math.min(this.page * DAY_PAGE_SIZE, filtered.length)}명`),
      renderPagination({ currentPage: this.page, totalPages, totalCount: filtered.length, idPrefix: "schedule-day", label: "날짜별 근무자 페이지", onPageChange: p => { this.page = p; this.renderRows(); } }),
    );
  }
}
