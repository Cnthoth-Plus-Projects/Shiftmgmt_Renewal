import assert from "node:assert/strict";

export async function verifyEmployeeDetailDialog(page, employeeRow) {
  const originalSize = page.viewportSize();
  const dialog = page.getByRole("dialog", { name: "인력 상세 정보" });
  try {
    await page.setViewportSize({ width: 1707, height: 825 });
    const name = (await employeeRow.locator("td strong").first().innerText()).trim();
    await employeeRow.click();
    await dialog.waitFor();
    assert((await dialog.locator("#e2-detail-title").innerText()).includes(name));

    for (const size of [{ width: 1707, height: 825 }, { width: 1024, height: 600 }, { width: 390, height: 480 }]) {
      await page.setViewportSize(size);
      const gaps = await dialog.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: innerWidth - rect.right, top: rect.top, bottom: innerHeight - rect.bottom };
      });
      assert(Math.abs(gaps.left - gaps.right) <= 1 && Math.abs(gaps.top - gaps.bottom) <= 1, JSON.stringify(gaps));
      assert(Math.min(...Object.values(gaps)) >= 15, JSON.stringify(gaps));
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  } finally {
    if (await dialog.isVisible()) await page.keyboard.press("Escape");
    if (originalSize) await page.setViewportSize(originalSize);
  }
}
