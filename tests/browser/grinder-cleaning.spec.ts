import { test, expect } from "@playwright/test";

test("grinder cleaning stays on a four-day cycle in every calendar view and fits a phone", async ({ page }) => {
  await page.context().addCookies([{
    name: "rcs_session", value: "calendar-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  await page.route("**/api/auth/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), server_now: "2026-11-17T12:00:00+03:00" } });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/#schedule");
  const schedule = page.locator(".schedule-panel");
  await expect(schedule.locator("thead .grinder-cleaning-day")).toHaveCount(2);
  for (const date of ["2026-11-17", "2026-11-21"]) {
    await expect(schedule.locator(`thead [data-date="${date}"]`)).toContainText("Чистка кофемолок");
  }
  await schedule.getByRole("button", { name: "День", exact: true }).click();
  await expect(schedule.locator("thead .current-day.grinder-cleaning-day")).toContainText("Чистка кофемолок");
  await schedule.getByRole("button", { name: "Следующий период", exact: true }).click();
  await expect(schedule.locator(".grinder-cleaning-label")).toHaveCount(0);
  await schedule.getByRole("button", { name: "Месяц", exact: true }).click();
  const marked = schedule.locator(".month-cell.grinder-cleaning-day");
  await expect(marked).toHaveCount(5);
  expect(await marked.evaluateAll((cells) => cells.map((cell) => cell.getAttribute("data-date")))).toEqual([
    "2026-11-17", "2026-11-21", "2026-11-25", "2026-11-29", "2026-12-03",
  ]);
  await expect(schedule.locator('.month-cell[data-date="2026-11-16"] .grinder-cleaning-label')).toHaveCount(0);
  await expect(schedule.locator('.month-cell[data-date="2026-12-03"].adjacent-month .grinder-cleaning-label')).toBeVisible();
  await expect(schedule.locator('.month-cell.is-today .grinder-cleaning-label')).toBeVisible();
  await schedule.getByRole("button", { name: "Следующий период", exact: true }).click();
  await expect(schedule.locator('.month-cell[data-date="2026-12-03"] .grinder-cleaning-label')).toBeVisible();
  await schedule.getByRole("button", { name: "Предыдущий период", exact: true }).click();
  await page.evaluate(async () => { await document.fonts.ready; });
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      await expect(marked.locator(".grinder-cleaning-label")).toHaveText(Array(5).fill("Чистка кофемолок"));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const overflowing = await marked.locator(".grinder-cleaning-label").evaluateAll((labels) => labels.some((label) => {
        const range = document.createRange();
        range.selectNodeContents(label);
        const text = range.getBoundingClientRect(), cell = label.closest(".month-cell")!.getBoundingClientRect();
        return text.left < cell.left - 1 || text.right > cell.right + 1 || label.scrollWidth > label.clientWidth + 1;
      }));
      expect(overflowing).toBe(false);
      expect(await marked.locator(".grinder-cleaning-label").evaluateAll((labels) => labels.every((label) => {
        const range = document.createRange();
        range.setStart(label.firstChild!, "Чистка ".length);
        range.setEnd(label.firstChild!, label.textContent!.length);
        return range.getClientRects().length === 1;
      }))).toBe(true);
    }
  }
  await page.screenshot({ path: ".data/qa/grinder-cleaning-mobile.png", fullPage: true });
  await schedule.locator('.month-cell[data-date="2026-11-21"] .month-day').click();
  await expect(schedule.locator('thead [data-date="2026-11-21"] .grinder-cleaning-label')).toBeVisible();
});
