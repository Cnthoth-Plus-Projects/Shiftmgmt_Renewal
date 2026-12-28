import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { performNormalLogin } from "./access-history-negative.mjs";

async function bridge(page, method, ...args) {
  return page.evaluate(async ({method, args}) => {
    const result = await window.appBridge[method](...args);
    if (!result.ok) throw Error(method + ": " + result.message);
    return result.data;
  }, {method, args});
}

export async function setAdditionalFiltersOpen(page, open) {
  const button = page.locator(".workspace-more-toggle:visible");
  await button.scrollIntoViewIfNeeded();
  const before = await button.boundingBox();
  if ((await button.getAttribute("aria-expanded")) !== String(open)) await button.click();
  assert.equal(await button.getAttribute("aria-expanded"), String(open));
  const panel = page.locator("#" + await button.getAttribute("aria-controls"));
  assert.equal(await panel.isVisible(), open);
  const after = await button.boundingBox();
  assert(before && after && Math.abs(before.x - after.x) <= 1 && Math.abs(before.y - after.y) <= 1,
    "The detailed filters button stays in the same position");
}

async function assertBodySpace(page, selector, minimum) {
  const fraction = await page.locator(selector).evaluate(body => {
    const main = document.querySelector("#main-content").getBoundingClientRect();
    const rect = body.getBoundingClientRect();
    if (rect.height > 0) return Math.max(0, main.bottom - Math.max(main.top, rect.top)) / main.height;
    return 0;
  });
  assert(fraction >= minimum, selector + " first-screen space " + Math.round(fraction * 100) + "%");
}

export async function verifyFirstSettlement(page, capturesDir) {
  const ready = () => page.waitForFunction(() => document.querySelector("#perf-screen-root")?.getAttribute("aria-busy") === "false");
  const month = new Intl.DateTimeFormat("sv-SE", {timeZone: "Asia/Seoul", year: "numeric", month: "2-digit"}).format(new Date());
  const approvals = (await bridge(page, "listApprovalHistory")).length;
  await page.locator('button[data-id="proposal-export"]').click();
  const card = page.getByRole("region", {name: "첫 수당 품의 준비"});
  await card.getByText("이번 달에 계산된 수당이 없습니다").waitFor();
  await card.locator("summary").press("Enter");
  assert.match(await card.locator('[aria-current="step"]').innerText(), /실적 접수/);
  await card.locator("summary").press("Space");
  await card.screenshot({path: path.join(capturesDir, "first-proposal.png")});
  await card.getByRole("button", {name: "실적 접수·확인하기"}).click();
  await page.getByRole("button", {name: "조회", exact: true}).click();
  await ready();
  assert.equal(await page.locator("#perf-filter-month").inputValue(), month);
  const modal = page.getByRole("dialog", {name: "실적 엑셀 접수"});
  const next = modal.locator("#btn-intake-next");
  await modal.getByRole("heading", {name: "실적을 넣을 폴더를 여세요"}).waitFor();
  const configured = await bridge(page, "getFileWatchStatus");
  assert(configured.pendingDir);
  assert.equal(await modal.getByLabel("실적 대기 폴더 경로").inputValue(), configured.pendingDir);
  assert.equal(await modal.getByRole("button", {name: "복구 재시도"}).count(), 0);
  const size = page.viewportSize();
  const theme = await page.locator("html").getAttribute("data-theme");
  try {
    for (const [width, height, mode] of [[1280, 800, "light"], [390, 640, "dark"], [320, 480, "light"]]) {
      await page.setViewportSize({width, height});
      await page.locator("html").evaluate((el, value) => el.dataset.theme = value, mode);
      const bounds = await next.boundingBox();
      assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1);
      assert(await modal.locator(".intake-content").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      const copyBounds = await modal.getByRole("button", {name: "대기 폴더 경로 복사"}).boundingBox();
      const footerBounds = await modal.locator(".workforce-modal-footer").boundingBox();
      assert(copyBounds && footerBounds && copyBounds.y >= 0 && copyBounds.y + copyBounds.height <= footerBounds.y + 1,
        "the first action should be fully visible above the footer at " + width);
      const ratio = await next.evaluate(el => {
        const luminance = str => str.match(/[\d.]+/g).slice(0, 3).map(Number).map(n => n / 255)
          .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          .reduce((sum, channel, i) => sum + channel * [0.2126, 0.7152, 0.0722][i], 0);
        const style = getComputedStyle(el), fg = luminance(style.color), bg = luminance(style.backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      });
      assert(ratio >= 4.5, mode + " button contrast " + ratio);
      await modal.locator(".workforce-modal-box").screenshot({path: path.join(capturesDir, "intake-" + width + ".png")});
    }
  } finally {
    if (size) await page.setViewportSize(size);
    await page.locator("html").evaluate((el, value) => value ? el.dataset.theme = value : el.removeAttribute("data-theme"), theme);
  }
  await modal.getByRole("button", {name: "닫기", exact: true}).focus();
  await page.keyboard.press("Shift+Tab");
  assert.equal(await next.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "btn-intake-ok");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "btn-perf-intake-status");
  await page.getByRole("button", {name: "첫 실적 파일 넣는 방법"}).click();
  await modal.getByRole("button", {name: "대기 폴더 경로 복사"}).click();
  await modal.getByRole("status").filter({hasText: /복사했습니다|내용을 선택했습니다/}).waitFor();
  await modal.getByRole("button", {name: "폴더를 열었어요 · 다음"}).click();
  assert.equal(await page.evaluate(() => document.activeElement.id), "intake-step-title");
  await modal.getByRole("heading", {name: "작성한 실적 엑셀을 폴더에 넣으세요"}).waitFor();
  await modal.getByRole("button", {name: "이전 단계"}).click();
  assert.equal(await modal.getByLabel("실적 대기 폴더 경로").inputValue(), configured.pendingDir);
  await modal.getByRole("button", {name: "폴더를 열었어요 · 다음"}).click();
  await modal.getByRole("button", {name: "파일을 넣었어요 · 다음"}).click();
  await modal.getByRole("heading", {name: "엑셀을 읽고 접수 결과를 확인하세요"}).waitFor();
  await modal.getByRole("button", {name: "파일 읽고 결과 확인하기"}).click();
  await page.getByText(/현재 목록에서 실적을 찾지 못했습니다/).waitFor();
  assert.equal(await page.locator("#perf-workflow-guide .workflow-guide").count(), 1);
  await page.getByRole("button", {name: "품의 준비로 돌아가기"}).click();
  await card.waitFor();
  await page.locator('button[data-id="allowance-calc"]').click();
  await page.getByRole("button", {name: "해당 월 실적 보기"}).click();
  await ready();
  await page.getByRole("button", {name: "같은 달 수당 목록으로 돌아가기"}).click();
  assert.equal(await page.locator("#sel-allowance-month").inputValue(), month);
  assert.equal((await bridge(page, "listApprovalHistory")).length, approvals);
  assert.equal((await bridge(page, "listAllowanceProposalApprovals")).length, 0);
  assert.equal((await bridge(page, "listAllowanceDocumentExports")).length, 0);
}

export async function verifyFirstProposalReview(page) {
  const month = "2026-04";
  const resultRows = await bridge(page, "listCalculationResults");
  const monthly = resultRows.filter(row => row.workDate.startsWith(month));
  const proposals = await bridge(page, "listAllowanceProposalApprovals");
  const exports = await bridge(page, "listAllowanceDocumentExports");
  assert(![...proposals, ...exports].some(row => row.workMonth === month), "fixture month without a previous proposal");
  const approvalCount = (await bridge(page, "listAllowanceApprovalHistory")).length;
  const card = page.locator(".proposal-start-guide");
  const open = () => page.locator('button[data-id="proposal-export"]').click();
  const originalViewport = page.viewportSize();
  async function check(status, heading, label, step) {
    const count = monthly.filter(row => row.status === status).length;
    assert(count > 0);
    await open();
    await card.getByRole("heading", {name: heading(count)}).waitFor();
    await assertBodySpace(page, "#allowance-body-container", 0.8);
    const steps = card.locator("details");
    assert.equal(await steps.evaluate(el => el.open), false);
    await steps.locator("summary").press("Enter");
    assert(await steps.locator('[aria-current="step"]').isVisible());
    assert.match(await steps.locator('[aria-current="step"]').innerText(), step);
    await steps.locator("summary").press("Space");
    assert(await card.getByRole("button", {name: label}).isVisible());
    await card.getByRole("button", {name: label}).click();
    assert.equal(await page.locator("#sel-allowance-month").inputValue(), month);
    assert.equal(await page.locator("#sel-allowance-status").inputValue(), status);
    assert.equal(await page.locator(".allowance-data-row input:checked").count(), 0);
  }
  await page.clock.setFixedTime(new Date("2026-04-15T03:00:00Z"));
  try {
    await page.setViewportSize({width: 1440, height: 900});
    await check("approved", n => `품의서에 담을 수당이 ${n}건 있습니다`, "품의할 수당 선택하기", /품의서 작성/);
    // Limit only the read response to the fixture's genuine pending rows for the second state.
    await page.evaluate(month => {
      const b = window.appBridge;
      window.__guideOriginalResults = b.listCalculationResults;
      b.listCalculationResults = async (...args) => {
        const res = await window.__guideOriginalResults(...args);
        return res.ok ? {...res, data: res.data.filter(row => !row.workDate.startsWith(month) || row.status === "pending")} : res;
      };
    }, month);
    await check("pending", n => `검토를 기다리는 수당이 ${n}건 있습니다`, "수당 금액 검토하기", /수당 검토/);
  } finally {
    await page.evaluate(() => {
      if (window.__guideOriginalResults) window.appBridge.listCalculationResults = window.__guideOriginalResults;
      delete window.__guideOriginalResults;
    });
    if (originalViewport) await page.setViewportSize(originalViewport);
    await page.clock.setFixedTime(new Date());
  }
  assert.equal((await bridge(page, "listAllowanceApprovalHistory")).length, approvalCount);
  assert.equal((await bridge(page, "listAllowanceProposalApprovals")).length, proposals.length);
  assert.equal((await bridge(page, "listAllowanceDocumentExports")).length, exports.length);
}

export async function verifyPerformanceGuidance({page, fixture, isolatedRoot, rows, select, ready, open}) {
  // An earlier work month has the real seeded rows for both Home and the original spreadsheet.
  await page.clock.setFixedTime(new Date("2026-05-15T03:00:00Z"));
  try {
    await page.getByRole("button", {name: "홈", exact: true}).click();
    await page.getByRole("button", {name: "대기 실적 보기"}).click();
    await ready();
    const monthField = page.locator("#perf-filter-month");
    assert.equal(await monthField.inputValue(), "2026-05");
    assert.equal(await page.locator("#perf-filter-scope").inputValue(), "pending");
    await setAdditionalFiltersOpen(page, true);
    await setAdditionalFiltersOpen(page, false);
    await monthField.press("ArrowDown");
    const monthPicker = page.getByRole("dialog", {name: "근무월 선택"});
    await monthPicker.getByRole("button", {name: "이전 해"}).click();
    await monthPicker.getByRole("button", {name: "2025년 5월", exact: true}).click();
    assert.equal(await monthField.inputValue(), "2025-05");
    await page.getByText("변경한 조건은 조회를 누르면 적용됩니다.", {exact: true}).waitFor();
    await monthField.press("ArrowDown");
    await monthPicker.getByRole("button", {name: "이번 달 선택"}).click();
    assert.equal(await monthField.inputValue(), "2026-05");
    await page.getByRole("button", {name: "홈의 할 일로 돌아가기"}).click();
    await page.getByRole("button", {name: "대기 실적 보기"}).waitFor();
    const saved = page.locator('[id^="todo-unreleased-"]').first();
    if (await saved.count()) {
      const id = (await saved.getAttribute("id")).slice("todo-unreleased-".length);
      await saved.getByRole("button", {name: "해당 근무표 열기"}).click();
      await page.waitForFunction(() => document.querySelector("#select-schedule-version")?.value !== "new" && document.querySelector("#schedule-message")?.hidden);
      assert.equal(await page.locator("#select-schedule-site").inputValue(), id);
      assert.equal(await page.locator("#select-schedule-month").inputValue(), "5");
    }
  } finally { await page.clock.setFixedTime(new Date()); }
  await open();
  await page.locator("#perf-filter-search").fill("존재하지않는안내시험검색");
  await page.getByRole("button", {name: "조회", exact: true}).click();
  await page.getByRole("button", {name: "조건 지우고 다시 조회"}).click();
  await ready();
  assert.equal(await page.locator("#perf-filter-search").inputValue(), "");
  const candidates = await rows();
  const row = candidates.find(r => r.canApprove && r.entry.section === "overtime" && r.entry.sourceRowNumber === 34
    && fixture.createdExcelFiles.some(f => f.fileName === r.sourceFileName && fs.existsSync(f.filePath)));
  assert(row, "pending employee in the actual isolated workbook");
  const file = fixture.createdExcelFiles.find(f => f.fileName === row.sourceFileName);
  const relative = path.relative(fs.realpathSync(isolatedRoot), fs.realpathSync(file.filePath));
  assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  const before = fs.readFileSync(file.filePath);
  const approvals = (await bridge(page, "listApprovalHistory")).length;
  try {
    await select(row);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(before);
    const sheet = book.getWorksheet("교대 근무 계획표") || book.worksheets[0];
    sheet.getCell("BE34").value = 23;
    await book.xlsx.writeFile(file.filePath);
    await page.getByRole("button", {name: "수정한 실적 다시 읽기"}).click();
    const notice = page.locator("#perf-workflow-guide");
    await notice.getByText(/실적을 다시 읽었습니다/).waitFor();
    assert((await notice.innerText()).includes(row.entry.employeeName));
    assert((await page.locator("#perf-detail-container").innerText()).includes("23:00"));
    const refreshed = (await rows()).find(r => r.sourceFileName === row.sourceFileName && r.entry.sourceRowNumber === 34 && r.entry.section === "overtime");
    assert.equal(await page.locator(".perf-data-row.selected").getAttribute("data-row-id"), refreshed.rowId);
    assert.equal((await bridge(page, "listApprovalHistory")).length, approvals);
    sheet.getCell("BG34").value = "다른시험직원";
    await book.xlsx.writeFile(file.filePath);
    await page.getByRole("button", {name: "수정한 실적 다시 읽기"}).click();
    await notice.getByText(/같은 실적을 확인하지 못했습니다/).waitFor();
    assert.equal(await page.locator("#btn-perf-approve").count(), 0);
    assert.equal(await page.locator(".perf-data-row.selected").count(), 0);
    assert.equal((await bridge(page, "listApprovalHistory")).length, approvals);
  } finally {
    fs.writeFileSync(file.filePath, before);
    await bridge(page, "listPerformanceOverview", {scheduleMonth: "2026-05", approvalScope: "pending", forceReparse: true});
  }
  return {firstIntake: true, homePending: true, originalExcelReread: true, sameEmployeeSelected: true, replacedEmployeeUnselected: true, approvalCountUnchanged: true};
}

export async function verifyScheduleGuidance({page, browser, targetUrl, capturesDir}) {
  const siteName = "화면 안내 시험 근무지";
  const site = await bridge(page, "saveSite", {name: siteName, customerName: "시험", status: "active", timezone: "Asia/Seoul"});
  await bridge(page, "saveSite", {name: "두 번째 안내 시험 근무지", customerName: "시험", status: "active", timezone: "Asia/Seoul"});
  const contexts = [];
  async function makeRole(role) {
    const creds = {loginId: "guide-" + role, password: "Guide!" + randomUUID() + "a9"};
    await bridge(page, "saveOperationUser", {...creds, displayName: "화면 시험 " + role, role, status: "active"});
    return creds;
  }
  async function openRole(creds) {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}});
    contexts.push(context);
    const userPage = await context.newPage();
    await performNormalLogin(userPage, targetUrl, creds);
    return userPage;
  }
  const month = "2026-05";
  async function openSite(p) {
    await p.clock.setFixedTime(new Date("2026-05-15T03:00:00Z"));
    await p.getByRole("button", {name: "홈", exact: true}).click();
    const guide = p.locator("#home-schedule-start");
    const choice = guide.getByLabel("어느 근무지의 근무표를 준비할까요?");
    const next = guide.getByRole("button", {name: "근무표 미리보기 열기"});
    await choice.waitFor();
    assert(await next.isDisabled());
    const steps = guide.locator("details");
    const summary = steps.locator("summary");
    assert.equal(await steps.evaluate(el => el.open), false);
    await summary.press("Enter");
    assert(await steps.locator('[aria-current="step"]').isVisible());
    await choice.focus();
    await choice.press("Enter");
    const options = p.getByRole("listbox");
    await options.getByRole("option", {name: siteName, exact: true}).click();
    assert.equal(await choice.inputValue(), site.id);
    assert.match(await guide.locator('[aria-current="step"]').innerText(), /미리보기 확인/);
    await summary.press("Space");
    await choice.focus();
    await choice.press("Tab");
    assert(await next.evaluate(el => el === document.activeElement));
    await next.press("Enter");
    await p.locator(".schedule-empty-container .workflow-guide").waitFor();
    await p.waitForFunction(() => document.activeElement?.matches(".schedule-preparation-guide h3"));
    await assertTarget(p);
  }
  async function assertTarget(p) {
    assert.equal(await p.locator("#select-schedule-site").inputValue(), site.id);
    assert.equal(await p.locator("#select-schedule-month").inputValue(), "5");
    assert.equal(await p.locator("#select-schedule-year").inputValue(), "2026");
  }
  try {
    const operatorAccount = await makeRole("operator");
    const plannerAccount = await makeRole("planner");
    await page.goto("about:blank");
    const reader = await openRole(operatorAccount);
    const noSites = async route => route.fulfill({json: {ok: true, data: []}});
    await reader.route("**/api/sites:list", noSites);
    await reader.route("**/api/monthly-schedules:list", noSites);
    await reader.getByRole("button", {name: "홈", exact: true}).click();
    const emptyStart = reader.locator("#home-schedule-start");
    await emptyStart.getByRole("button", {name: "근무지 등록 요청문 복사"}).click();
    await emptyStart.getByRole("status").filter({hasText: /복사했습니다|Ctrl\+C/}).waitFor();
    assert.equal(await emptyStart.getByRole("button", {name: "첫 근무지 등록하기"}).count(), 0);
    await reader.unroute("**/api/monthly-schedules:list", noSites);
    await reader.unroute("**/api/sites:list", noSites);
    await openSite(reader);
    const request = await reader.getByLabel("담당자에게 전달할 요청 내용").inputValue();
    assert(request.includes(siteName) && request.includes(month) && request.includes("패턴"));
    const empty = reader.locator(".schedule-empty-container");
    await empty.getByRole("button", {name: "담당자에게 보낼 내용 복사"}).click();
    await empty.getByRole("status").filter({hasText: /복사했습니다|Ctrl\+C/}).waitFor();
    assert.equal(await empty.getByRole("button", {name: /설정 열기/}).count(), 0);
    await reader.close();
    const planner = await openRole(plannerAccount);
    await openSite(planner);
    const pattern = planner.getByRole("button", {name: "이 근무지의 근무패턴 설정 열기"});
    await pattern.click();
    assert.equal(await planner.locator("#inp-effective-from").inputValue(), month + "-01");
    await planner.getByRole("button", {name: month + " 근무표로 돌아가기"}).click();
    await pattern.waitFor();
    await assertTarget(planner);
    assert.equal((await bridge(planner, "listShiftPatterns")).filter(p => p.siteId === site.id).length, 0);

    await pattern.click();
    for (let i = 0; i < 3; i++) await planner.locator("#btn-wizard-next").click();
    await planner.locator("#btn-wizard-save").click();
    await planner.locator("#btn-confirm-ok").click();
    await planner.getByRole("button", {name: month + " 근무표로 돌아가 다시 조회"}).click();
    const assign = planner.getByRole("button", {name: "이 근무지의 직원 배정 열기"});
    await assign.waitFor();
    await assertTarget(planner);
    await assign.click();
    const date = planner.locator("#inp-org-assign-date");
    await date.fill(month + "-04");
    await date.press("Tab");
    const register = planner.getByRole("button", {name: "목록에 없는 직원 등록"});
    await register.click();
    await planner.locator("#btn-cancel-e8").click();
    assert.equal(await date.inputValue(), month + "-04");
    await register.click();
    await planner.waitForFunction(() => document.activeElement?.id === "modal-e8-name");
    const code = "GUIDE100";
    await planner.locator("#modal-e8-code").fill(code);
    await planner.locator("#modal-e8-name").fill("안내시험직원");
    await planner.locator("#modal-e8-hire-date").fill("2025-01-01");
    await planner.locator("#modal-e8-rate").fill("12000");
    await planner.locator("#btn-submit-e8").click();
    await planner.waitForFunction(() => document.querySelector("#org-registration-result") ||
      Array.from(document.querySelectorAll(".workforce-form-error, #e8-global-error")).some(el => el.checkVisibility() && el.textContent.trim()));
    const registrationErrors = await planner.locator(".workforce-form-error:visible, #e8-global-error:visible").allTextContents();
    assert.deepEqual(registrationErrors.filter(text => text.trim()), [], "직원 등록 입력 확인");
    await planner.locator("#org-registration-result").waitFor();
    assert.equal(await date.inputValue(), month + "-04");
    const person = (await bridge(planner, "listEmployees")).find(e => e.employeeCode === code);
    assert(person);
    assert.equal((await bridge(planner, "listEmployeeAssignments", person.id)).length, 0);
    await planner.locator('.sites-org-pool input[placeholder]').fill(code);
    await planner.locator('.sites-org-worker-card[data-empid="' + person.id + '"]').click();
    await planner.locator('.sites-team-card[data-team="A조"] .sites-team-drop-slot').click();
    await planner.getByRole("button", {name: month + " 근무표로 돌아가기"}).click();
    await planner.getByRole("button", {name: "계속 작성"}).click();
    assert.equal(await planner.locator('.sites-team-card[data-team="A조"] [data-empid="' + person.id + '"]').count(), 1);
    await planner.locator("#btn-wizard-save").click();
    await planner.locator("#btn-confirm-ok").click();
    await planner.getByRole("button", {name: month + " 근무표로 돌아가 다시 조회"}).click();
    await planner.locator("#schedule-roster-table").waitFor();
    await assertTarget(planner);
    assert(await planner.locator("#btn-schedule-create").isEnabled());
    assert((await bridge(planner, "listEmployeeAssignments", person.id)).some(a => a.siteId === site.id && a.startDate === month + "-04"));
    assert.equal((await bridge(planner, "listMonthlySchedules")).filter(s => s.siteId === site.id).length, 0);
    await planner.getByRole("button", {name: "홈의 할 일로 돌아가기"}).click();
    const homeGuide = planner.locator("#home-schedule-start");
    const first = homeGuide.getByRole("button", {name: "근무표 미리보기 열기"});
    await first.waitFor();
    assert.equal(await homeGuide.locator("select").inputValue(), site.id);
    assert(await first.evaluate(el => el === document.activeElement));
    const savedTheme = await planner.locator("html").getAttribute("data-theme");
    for (const [width, height, mode] of [[1440, 900, "light"], [390, 720, "dark"]]) {
      await planner.setViewportSize({width, height});
      await planner.waitForFunction(narrow => {
        const sidebar = document.getElementById("app-sidebar");
        return sidebar && (narrow ? sidebar.getBoundingClientRect().width <= 65 : sidebar.getBoundingClientRect().width >= 219);
      }, width <= 600);
      await planner.locator("html").evaluate((el, value) => el.dataset.theme = value, mode);
      await assertBodySpace(planner, ".progress-cards-grid", width > 600 ? 0.8 : 0.5);
      await homeGuide.scrollIntoViewIfNeeded();
      const box = await homeGuide.boundingBox(), button = await first.boundingBox();
      const geometry = JSON.stringify({width, height, card: box, action: button});
      assert(box && button && box.x >= -1 && box.x + box.width <= width + 1, geometry);
      assert(button.x >= box.x && button.x + button.width <= box.x + box.width + 1 && button.y + button.height <= height + 1, geometry);
      assert(await homeGuide.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await homeGuide.screenshot({path: path.join(capturesDir, "home-first-schedule-" + width + ".png")});
      if (width <= 600) {
        const toggle = planner.getByRole("button", {name: "사이드바 접기/펼치기"});
        await toggle.click();
        assert.equal(await toggle.getAttribute("aria-expanded"), "true");
        await toggle.click();
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      }
    }
    await planner.setViewportSize({width: 1440, height: 900});
    await planner.locator("html").evaluate((el, value) => value ? el.dataset.theme = value : el.removeAttribute("data-theme"), savedTheme);
    await first.click();
    const save = planner.locator(".schedule-preview-next").getByRole("button", {name: "근무표 생성"});
    await save.click();
    const confirm = planner.getByRole("dialog", {name: "근무표 저장"});
    await confirm.getByRole("button", {name: "취소"}).click();
    assert.equal((await bridge(planner, "listMonthlySchedules")).filter(s => s.siteId === site.id).length, 0);
    await save.click();
    await confirm.getByRole("button", {name: "저장하고 Excel 만들기", exact: true}).click();
    await planner.getByRole("dialog", {name: "근무표 저장", exact: true}).waitFor({state: "hidden"});
    const notice = planner.locator("#operations-notice-modal");
    await notice.waitFor();
    assert.match(await notice.innerText(), /엑셀 생성 완료/);
    await notice.getByRole("button", {name: "확인"}).click();
    await planner.getByRole("heading", {name: "이 근무표가 저장되었습니다"}).waitFor();
    const saved = (await bridge(planner, "listMonthlySchedules")).filter(s => s.siteId === site.id && s.scheduleMonth === month);
    assert.equal(saved.length, 1);
    const files = (await bridge(planner, "listSchedulePlanExports")).filter(file => file.scheduleId === saved[0].id);
    assert.equal(files.length, 1);
    assert.equal(files[0].scheduleMonth, month);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(files[0].outputPath);
    assert(workbook.worksheets.length > 0, "saved schedule has a readable Excel workbook");
    await planner.getByRole("button", {name: "홈의 할 일로 돌아가기"}).click();
    await homeGuide.getByRole("button", {name: "근무표 미리보기 열기"}).waitFor();
    assert.equal(await homeGuide.locator("option").filter({hasText: siteName}).count(), 0);

    const onlySavedSite = async route => route.fulfill({json: {ok: true, data: [site]}});
    await planner.route("**/api/sites:list", onlySavedSite);
    await planner.getByRole("button", {name: "홈", exact: true}).click();
    await planner.locator("#card-progress-prep").waitFor();
    assert.equal(await homeGuide.count(), 0);
    await planner.unroute("**/api/sites:list", onlySavedSite);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
}
