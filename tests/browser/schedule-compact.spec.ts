import { test, expect } from "@playwright/test";

test("compact schedules show names and times without avatars on desktop and phones", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "X-Forwarded-For": "127.30.0.4" });
  await context.addCookies([{
    name: "rcs_session", value: "grid-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const me = await (await context.request.get("/api/auth/me")).json();
  const team = await (await context.request.get("/api/team")).json();
  const person = team.find((user: { name: string }) => user.name === "Анна Смирнова");
  const date = me.server_now.slice(0, 10);
  await page.route("**/api/schedule?*", route => route.fulfill({ json: [{
    id: "compact-layout-shift", user_id: person.id, user_name: person.name,
    date, start_time: "08:30", end_time: "15:30", type_name: "Открытие", status: "confirmed",
  }] }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/#schedule");
  const schedule = page.locator(".schedule-panel");
  for (const width of [1440, 390, 360]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      for (const mode of ["День", "Неделя", "Месяц"]) {
        await schedule.getByRole("button", { name: mode, exact: true }).click();
        await expect(schedule.locator(".avatar, img")).toHaveCount(0);
        const shift = schedule.getByRole("button", { name: "Анна Смирнова, 08:30–15:30, Открытие, Подтверждена", exact: true });
        await expect(shift).toHaveCount(1);
        if (mode === "Месяц") {
          await expect(shift.locator(".chip-owner")).toBeVisible();
          await expect(shift.locator(width <= 680 ? ".chip-time-compact" : ".chip-time-full")).toBeVisible();
        } else {
          await expect(schedule.locator(".person-cell").filter({ hasText: person.name })).toBeVisible();
          const heights = await schedule.locator("tbody tr").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
          expect(heights.every(height => height <= 70)).toBe(true);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      }
    }
  }
  await page.screenshot({ path: ".data/qa/schedule-compact-month-mobile.png", fullPage: true });
  await schedule.locator(".shift-chip").click();
  await expect(page.getByRole("dialog")).toContainText("Анна Смирнова");
  await expect(page.getByRole("dialog")).toContainText("08:30");
});
