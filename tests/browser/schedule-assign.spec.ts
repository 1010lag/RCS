import type { BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { addDays, label, weekStart } from "../../web/dates";

async function fillSchedule(page: Page, context: BrowserContext, offset: number) {
  await context.setExtraHTTPHeaders({ "X-Forwarded-For": `127.32.0.${offset}` });
  await context.addCookies([{
    name: "rcs_session", value: "schedule-assign-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const me = await (await context.request.get("/api/auth/me")).json();
  const headers = { "X-CSRF-Token": me.csrf };
  const people: { id: string; name: string }[] = [];
  for (const [index, name] of ["Анна", "Максим"].entries()) {
    const response = await context.request.post("/api/employees", { headers, data: {
      name: `Заполнение ${name} ${offset}`, phone: `+375299998${offset}${index + 1}`,
      role: "barista", rate: "10.00", pay_type: "hourly", password: "ScheduleFill!2026",
    } });
    expect(response.ok(), await response.text()).toBe(true);
    people.push(await response.json());
  }
  const date = weekStart(addDays(me.server_now.slice(0, 10), offset));
  await page.route("**/api/auth/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), server_now: `${date}T12:00:00+03:00` } });
  });
  await page.goto("/#schedule");
  await page.getByRole("button", { name: "Заполнить график", exact: true }).click();
  await page.getByRole("button", { name: "Неделя", exact: true }).click();
  return { date, headers, people };
}
const cell = (page: Page, person: string, date: string) => page.getByRole("button", { name: `Выбрать ячейку: ${person}, ${label(date)}`, exact: true });

test("admin fills several dates and employees with different types in one explicit save", async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const { date, headers, people: [anna, maxim] } = await fillSchedule(page, context, 35);
  const ownIds = new Set([anna.id, maxim.id]);
  const created = await context.request.post("/api/shift-types", { headers, data: {
    name: "Поздняя для сетки", start_time: "15:00", end_time: "22:00", pay_type: "hourly",
  } });
  expect(created.ok()).toBe(true);
  const lateId = (await created.json()).id;
  // Refresh types through the normal synchronization path before selecting the new type.
  await page.reload();
  await page.getByRole("button", { name: "Заполнить график", exact: true }).click();
  const picker = page.getByLabel("Тип смены для заполнения", { exact: true });
  await picker.selectOption({ label: "Открытие · 08:00–15:00" });
  const first = cell(page, anna.name, date), next = addDays(date, 1);
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "false");
  await first.click();
  await picker.selectOption(lateId);
  await cell(page, maxim.name, next).click();
  await cell(page, anna.name, next).click();
  await expect(first).toContainText("Открытие");
  await expect(cell(page, maxim.name, next)).toContainText("Поздняя для сетки");
  const before = await context.request.get(`/api/schedule?from=${date}&to=${next}`);
  expect((await before.json()).filter((shift: { user_id: string }) => ownIds.has(shift.user_id))).toHaveLength(0);
  const request = page.waitForRequest(request => request.url().endsWith("/api/shifts/batch") && request.method() === "POST");
  await page.getByRole("button", { name: "Назначить смены · 3", exact: true }).click();
  const body = (await request).postDataJSON();
  expect(body.assignments).toHaveLength(3);
  expect(new Set(body.assignments.map((item: { date: string }) => item.date))).toEqual(new Set([date, next]));
  await expect(page.getByRole("status")).toContainText("Смены назначены");
  await expect(page.getByRole("button", { name: new RegExp(`^(?:${anna.name}|${maxim.name}),`) })).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Назначить смены · 0", exact: true })).toBeDisabled();
  const saved = (await (await context.request.get(`/api/schedule?from=${date}&to=${next}`)).json())
    .filter((shift: { user_id: string }) => ownIds.has(shift.user_id));
  expect(saved).toHaveLength(3);
  expect(saved.filter((shift: { type_name: string }) => shift.type_name === "Поздняя для сетки")).toHaveLength(2);
  await expect(cell(page, anna.name, date)).toHaveCount(0);
  await page.getByRole("button", { name: `${anna.name}, 08:00–15:00, Открытие, Подтверждена`, exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(anna.name);
});

test("failed quick assignment retains selection and retries the same idempotency key on a phone", async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  const { date, people: [anna, maxim] } = await fillSchedule(page, context, 56);
  await page.getByRole("button", { name: "День", exact: true }).click();
  await page.getByLabel("Тип смены для заполнения", { exact: true }).selectOption({ label: "Открытие · 08:00–15:00" });
  const selected = cell(page, anna.name, date);
  await selected.click();
  const requests: { key: string | undefined; body: unknown }[] = [];
  await page.route("**/api/shifts/batch", async route => {
    requests.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (requests.length === 1) await route.fulfill({ status: 503, json: { code: "TEST_RETRY", message: "Сервер занят, повторите сохранение" } });
    else await route.continue();
  });
  await page.getByRole("button", { name: "Назначить смены · 1", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Сервер занят");
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: ".data/qa/schedule-fill-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Назначить смены · 1", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Смены назначены");
  expect(requests).toHaveLength(2);
  expect(requests[0].key).toBeTruthy();
  expect(requests[1]).toEqual(requests[0]);
  await page.getByRole("button", { name: "Следующий период", exact: true }).click();
  await cell(page, maxim.name, addDays(date, 1)).click();
  await page.getByRole("button", { name: "Очистить выбор", exact: true }).click();
  await expect(page.getByRole("button", { name: "Назначить смены · 0", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Выйти из заполнения", exact: true }).click();
  await expect(page.getByRole("region", { name: "Заполнение графика", exact: true })).toHaveCount(0);
});

test("barista can view schedules without the admin filling controls", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "X-Forwarded-For": "127.32.0.90" });
  await context.addCookies([{
    name: "rcs_session", value: "recipes-test-barista",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  await page.goto("/#schedule");
  await expect(page.locator(".schedule-table")).toBeVisible();
  await expect(page.getByRole("button", { name: "Заполнить график", exact: true })).toHaveCount(0);
});
