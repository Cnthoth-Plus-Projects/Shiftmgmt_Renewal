// sites-list.ts — 근무지 단일 목록, 검색/필터 및 페이징 컴포넌트
import { renderPagination, paginateGroupsForHeight, measurePaginationBody, type PageRange } from "../pagination";
import type { AuthSession } from "../../shared/domain/model";
import {
  type SiteListItem,
  type SiteListFilter,
  type SitePageResult,
  filterAndPaginateSites
} from "./sites-model";

export interface SitesListOptions {
  container: HTMLElement;
  toolbarContainer?: HTMLElement;
  session: AuthSession;
  sites: SiteListItem[];
  selectedSiteId: string | null;
  onSelectSite: (site: SiteListItem | null) => void;
  onOpenCreateWizard: () => void;
}

export class SitesList {
  private container: HTMLElement;
  private toolbarContainer?: HTMLElement;
  private session: AuthSession;
  private allSites: SiteListItem[];
  private selectedSiteId: string | null;
  private onSelectSite: (site: SiteListItem | null) => void;
  private onOpenCreateWizard: () => void;

  private filter: SiteListFilter = {
    keyword: "",
    status: "ALL",
    patternFilter: "ALL",
    sortBy: "customer",
    sortOrder: "asc"
  };

  private currentPage = 1;
  private pages: PageRange[] = [{ start: 0, end: 0 }];
  private bodyHeight = 0;
  private rowHeight = 34;
  private resizeObserver: ResizeObserver | null = null;
  private resizeFrame: number | null = null;

  constructor(options: SitesListOptions) {
    this.container = options.container;
    this.toolbarContainer = options.toolbarContainer;
    this.session = options.session;
    this.allSites = options.sites;
    this.selectedSiteId = options.selectedSiteId;
    this.onSelectSite = options.onSelectSite;
    this.onOpenCreateWizard = options.onOpenCreateWizard;
    const sorted=filterAndPaginateSites(this.allSites,this.filter,1,Math.max(1,this.allSites.length)).items;
    const selectedIndex=sorted.findIndex(s=>s.id===this.selectedSiteId);if(selectedIndex>=0)this.currentPage=Math.floor(selectedIndex/10)+1;
  }

  public updateData(sites: SiteListItem[], selectedSiteId?: string | null): void {
    this.allSites = sites;
    if (selectedSiteId !== undefined) {
      this.selectedSiteId = selectedSiteId;
    }
    this.render();
  }

  public render(): void {
    this.resizeObserver?.disconnect();
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = null;
    const focused=document.activeElement as HTMLInputElement|null,focusId=focused?.id,selection=focused?.selectionStart;const restoreFocus=!!focused && (!!this.toolbarContainer?.contains(focused)||this.container.contains(focused));

    if (this.toolbarContainer) {
      this.toolbarContainer.innerHTML = "";
    }
    this.container.innerHTML = "";

    // 1. 툴바 렌더링 (검색, 상태 필터, 패턴 필터, 정렬 드롭다운, 등록 버튼) (UI03-D08)
    const toolbar = document.createElement("div");
    toolbar.className = "sites-toolbar";

    const toolbarTop = document.createElement("div");
    toolbarTop.className = "sites-toolbar-top";

    const toolbarLeft = document.createElement("div");
    toolbarLeft.className = "sites-toolbar-left";

    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.id = "sites-search-input";
    searchInput.className = "sites-search-input";
    searchInput.placeholder = "근무지명/코드/고객사 검색";
    searchInput.value = this.filter.keyword;
    searchInput.setAttribute("aria-label", "근무지 검색");
    searchInput.addEventListener("input", (e) => {
      this.filter.keyword = (e.target as HTMLInputElement).value;
      this.currentPage = 1;
      this.render();
    });
    toolbarLeft.appendChild(searchInput);

    // 상태 필터 칩
    const chipGroup = document.createElement("div");
    chipGroup.className = "sites-filter-chip-group";
    const statuses: Array<{ label: string; value: "ALL" | "active" | "inactive" }> = [
      { label: "전체", value: "ALL" },
      { label: "활성", value: "active" },
      { label: "비활성", value: "inactive" }
    ];

    statuses.forEach((st) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sites-filter-chip ${this.filter.status === st.value ? "active" : ""}`;
      chip.textContent = st.label;
      chip.addEventListener("click", () => {
        this.filter.status = st.value;
        this.currentPage = 1;
        this.render();
      });
      chipGroup.appendChild(chip);
    });
    toolbarTop.appendChild(chipGroup);

    // 패턴 유무 필터 칩 (UI03-D08)
    const patGroup = document.createElement("div");
    patGroup.className = "sites-filter-chip-group";
    const patFilters: Array<{ label: string; value: "ALL" | "HAS_PATTERN" | "NO_PATTERN" }> = [
      { label: "전체패턴", value: "ALL" },
      { label: "설정됨", value: "HAS_PATTERN" },
      { label: "미설정", value: "NO_PATTERN" }
    ];
    patFilters.forEach((pf) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sites-filter-chip ${this.filter.patternFilter === pf.value ? "active" : ""}`;
      chip.textContent = pf.label;
      chip.addEventListener("click", () => {
        this.filter.patternFilter = pf.value;
        this.currentPage = 1;
        this.render();
      });
      patGroup.appendChild(chip);
    });
    toolbarTop.appendChild(patGroup);

    // 정렬 드롭다운 (UI03-D08)
    const sortSelect = document.createElement("select");
    sortSelect.id = "sites-sort-select";
    sortSelect.className = "sites-form-select";
    sortSelect.innerHTML = `
      <option value="customer" ${this.filter.sortBy === "customer" ? "selected" : ""}>고객사순</option>
      <option value="name" ${this.filter.sortBy === "name" ? "selected" : ""}>근무지명순</option>
      <option value="code" ${this.filter.sortBy === "code" ? "selected" : ""}>코드순</option>
      <option value="teams" ${this.filter.sortBy === "teams" ? "selected" : ""}>조 수 많은 순</option>
      <option value="employees" ${this.filter.sortBy === "employees" ? "selected" : ""}>인원 많은 순</option>
    `;
    sortSelect.addEventListener("change", (e) => {
      this.filter.sortBy = (e.target as HTMLSelectElement).value as SiteListFilter["sortBy"];
      this.currentPage = 1;
      this.render();
    });
    toolbarLeft.appendChild(sortSelect);

    toolbar.append(toolbarTop, toolbarLeft);

    // 우측: 등록 버튼 (planner, admin만 가능)
    const canEdit = this.session.role === "admin" || this.session.role === "planner";
    if (canEdit) {
      const createBtn = document.createElement("button");
      createBtn.type = "button";
      createBtn.className = "btn-primary";
      createBtn.id = "btn-sites-create";
      createBtn.innerHTML = `
        <span class="material-symbols-outlined sites-icon-add">add</span>
        <span>근무지 등록</span>
      `;
      createBtn.addEventListener("click", () => this.onOpenCreateWizard());
      toolbarTop.appendChild(createBtn);
    }

    if (this.toolbarContainer) {
      this.toolbarContainer.appendChild(toolbar);
    }

    // 2. 필터링 및 페이징 계산
    const all = filterAndPaginateSites(this.allSites, this.filter, 1, Math.max(1, this.allSites.length));
    this.pages = paginateGroupsForHeight(all.items, this.bodyHeight, this.rowHeight, 0, () => "");
    this.currentPage = Math.max(1, Math.min(this.currentPage, this.pages.length));
    const range = this.pages[this.currentPage - 1];
    const pageResult: SitePageResult = { ...all, items: all.items.slice(range.start, range.end), totalPages: this.pages.length, currentPage: this.currentPage, startRange: all.totalCount ? range.start + 1 : 0, endRange: range.end };

    const selected = pageResult.items.find(site => site.id === this.selectedSiteId) ?? pageResult.items[0] ?? null;
    const selectionChanged = (selected?.id ?? null) !== this.selectedSiteId;
    this.selectedSiteId = selected?.id ?? null;
    // 3. 테이블 래퍼 (workforce와 동일한 상하 stretch 구조)
    const tableWrapper = document.createElement("div");
    tableWrapper.id = "sites-table-wrapper";
    tableWrapper.className = "sites-table-wrapper";

    const viewport = document.createElement("div");
    viewport.className = "sites-table-viewport";

    const table = document.createElement("table");
    table.className = "sites-table";
    table.innerHTML = `
      <colgroup><col class="sites-col-code"><col class="sites-col-status"><col class="sites-col-client"><col><col class="sites-col-teams"><col class="sites-col-assignments"><col class="sites-col-pattern"></colgroup>
      <thead>
        <tr>
          <th>코드</th><th>상태</th>
          <th class="sites-client-heading">고객사</th>
          <th>근무지명</th>

          <th class="sites-teams-heading">조 수</th>
          <th class="sites-assignments-heading">배정인원</th>
          <th class="sites-pattern-heading">현재 패턴</th>
        </tr>
      </thead>
    `;

    const tbody = document.createElement("tbody");

    if (pageResult.items.length === 0) {
      const emptyTr = document.createElement("tr");
      emptyTr.innerHTML = `
        <td class="sites-empty-row" colspan="7">
          검색 및 필터 조건에 일치하는 근무지가 없습니다.
        </td>
      `;
      tbody.appendChild(emptyTr);
    } else {
      pageResult.items.forEach((site) => {
        const tr = document.createElement("tr");
        tr.className = `sites-row-item sites-item-row ${this.selectedSiteId === site.id ? "selected" : ""}`;
        tr.dataset.id = site.id;tr.tabIndex=0;tr.setAttribute("aria-selected",String(this.selectedSiteId===site.id));tr.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();tr.click();}});

        const statusBadge =
          site.status === "active"
            ? `<span class="sites-status-active">활성</span>`
            : `<span class="sites-status-inactive">비활성</span>`;

        tr.innerHTML = `
          <td class="sites-code-cell">${this.escape(site.siteCode)}</td><td>${statusBadge}</td>
          <td>${this.escape(site.customerName)}</td>
          <td class="sites-site-name">${this.escape(site.name)}</td>

          <td class="sites-text-center">${site.teamCount > 0 ? `${site.teamCount}조` : "-"}</td>
          <td class="sites-text-center">${site.assignedCount > 0 ? `${site.assignedCount}명` : "-"}</td>
          <td class="sites-muted">${this.escape(site.activePatternName || "패턴 미설정")}</td>
        `;

        tr.addEventListener("click", () => {
          if (site.id === this.selectedSiteId) return;
          const previous = tbody.querySelector("tr.selected");
          previous?.classList.remove("selected");
          previous?.setAttribute("aria-selected", "false");
          tr.classList.add("selected");
          tr.setAttribute("aria-selected", "true");
          this.selectedSiteId = site.id;
          this.onSelectSite(site);
        });

        tbody.appendChild(tr);
      });
    }

    table.appendChild(tbody);
    viewport.appendChild(table);
    tableWrapper.appendChild(viewport);

    // 4. 하단 페이징 컨트롤 (workforce와 동일)
    const pagination = document.createElement("nav");
    pagination.className = "sites-pagination pagination-footer";
    pagination.setAttribute("aria-label","근무지 목록 페이지");
    const description=document.createElement("span");description.id="sites-pagination-info";description.setAttribute("role","status");description.setAttribute("aria-live","polite");
    description.textContent=pageResult.totalCount ? `검색 결과 ${pageResult.totalCount}곳 · ${pageResult.startRange}–${pageResult.endRange}곳 · ${pageResult.currentPage}/${pageResult.totalPages}페이지` : "검색 결과 0곳";
    pagination.appendChild(description);
    pagination.appendChild(renderPagination({currentPage:pageResult.currentPage,totalPages:pageResult.totalPages,totalCount:pageResult.totalCount,idPrefix:"sites-page",label:"근무지 목록 페이지 이동",className:"sites-page-nav",onPageChange:page=>{this.currentPage=page;this.render();}}));
    tableWrapper.appendChild(pagination);

    if (!this.toolbarContainer) {
      // toolbarContainer가 없으면 container 내부에 toolbar와 tableWrapper를 함께 삽입
      this.container.appendChild(toolbar);
    }
    this.container.appendChild(tableWrapper);
    if (selectionChanged) this.onSelectSite(selected);
    if(restoreFocus&&focusId){const input=document.getElementById(focusId) as HTMLInputElement|null;input?.focus({preventScroll:true});if(selection!=null&&input?.type==="text")input.setSelectionRange(selection,selection);}
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(viewport);
    this.resizeObserver.observe(table);
    this.scheduleFit();
  }

  public destroy(): void {
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = null;
  }

  private scheduleFit(): void {
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => { this.resizeFrame = null; this.fitToHeight(); });
  }

  private fitToHeight(): void {
    const viewport = this.container.querySelector<HTMLElement>(".sites-table-viewport"), head = this.container.querySelector<HTMLElement>("thead");
    if (!viewport?.isConnected || !head) return;
    const height = measurePaginationBody(viewport, head);
    const row = this.container.querySelector<HTMLElement>(".sites-row-item")?.getBoundingClientRect().height || this.rowHeight;
    if (Math.abs(height - this.bodyHeight) < 0.1 && Math.abs(row - this.rowHeight) < 0.1) return;
    this.bodyHeight = height; this.rowHeight = row;
    const all = filterAndPaginateSites(this.allSites, this.filter, 1, Math.max(1, this.allSites.length)).items;
    const pages = paginateGroupsForHeight(all, height, row, 0, () => "");
    if (pages.length === this.pages.length && pages.every((range, i) =>
      range.start === this.pages[i].start && range.end === this.pages[i].end)) return;
    this.pages = pages;
    const index = all.findIndex(site => site.id === this.selectedSiteId);
    const page = this.pages.findIndex(range => range.start <= index && index < range.end);
    this.currentPage = page >= 0 ? page + 1 : Math.min(this.currentPage, this.pages.length);
    this.render();
  }

  private escape(str: string): string {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }
}
