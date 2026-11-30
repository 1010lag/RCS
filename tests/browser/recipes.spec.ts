import type { BrowserContext, Page } from "@playwright/test";
import { test, expect, closeContext } from "./fixtures";
import { mkdir } from "node:fs/promises";

async function session(context: BrowserContext, admin = false) {
  await context.setExtraHTTPHeaders({ "X-Forwarded-For": admin ? "127.10.0.2" : "127.10.0.1" });
  await context.addCookies([{ name: "rcs_session", value: admin ? "recipes-test-admin" : "recipes-test-barista", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
}
async function add(page: Page, title: string) {
  await page.getByRole("button", { name: "Добавить рецепт", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Название рецепта", { exact: true }).fill(title);
  await dialog.getByLabel("Кофе", { exact: true }).fill("15 г");
  await dialog.getByLabel("Вода", { exact: true }).fill("250 мл");
  await dialog.getByLabel("Температура", { exact: true }).fill("93 °C");
  await dialog.getByLabel("Помол", { exact: true }).fill("Средний");
  await dialog.getByLabel("Время", { exact: true }).fill("2:30");
  await dialog.getByLabel("Приготовление", { exact: true }).fill("1. Прогреть фильтр.\n2. Влить воду.\n3. Подождать и подать.");
  await dialog.getByRole("button", { name: "Сохранить рецепт", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

test("employees share, edit and delete each other's recipes across all three methods", async ({ page, context, browser }) => {
  await session(context);
  await page.goto("/#recipes");
  await expect(page.getByRole("heading", { name: "Рецепты альтернативы", exact: true })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveText(["Аэропресс", "V60", "Бонавита"]);
  await expect(page.locator(".bottom-nav").getByRole("button", { name: "Рецепты", exact: true, includeHidden: true })).toHaveCount(1);
  const otherContext = await browser.newContext({ baseURL: "http://127.0.0.1:3181" });
  try {
    await session(otherContext, true);
    const other = await otherContext.newPage();
    await other.goto("/#recipes");
    await expect(other.getByRole("tab", { name: "Аэропресс", exact: true })).toHaveAttribute("aria-selected", "true");
    for (const [method, title] of [["Аэропресс", "Общий аэропресс"], ["V60", "Общий V60"], ["Бонавита", "Общая бонавита"]]) {
      await page.getByRole("tab", { name: method, exact: true }).click();
      await add(page, title);
      await other.getByRole("tab", { name: method, exact: true }).click();
      await expect(other.getByRole("heading", { name: title, exact: true })).toBeVisible({ timeout: 20000 });
      await expect(other.locator(".recipe-card")).toHaveCount(1);
      await other.getByRole("button", { name: `Открыть рецепт «${title}»`, exact: true }).click();
      await expect(other.getByRole("dialog")).toContainText("1. Прогреть фильтр.");
      await other.getByRole("dialog").getByRole("button", { name: "Редактировать", exact: true }).click();
      const editor = other.getByRole("dialog"), updatedTitle = `${title} обновлён`;
      await expect(editor.getByLabel("Название рецепта", { exact: true })).toHaveValue(title);
      await expect(editor.getByLabel("Кофе", { exact: true })).toHaveValue("15 г");
      await expect(editor.getByLabel("Вода", { exact: true })).toHaveValue("250 мл");
      await expect(editor.getByLabel("Температура", { exact: true })).toHaveValue("93 °C");
      await expect(editor.getByLabel("Помол", { exact: true })).toHaveValue("Средний");
      await expect(editor.getByLabel("Время", { exact: true })).toHaveValue("2:30");
      await expect(editor.getByLabel("Приготовление", { exact: true })).toHaveValue("1. Прогреть фильтр.\n2. Влить воду.\n3. Подождать и подать.");
      await editor.getByLabel("Название рецепта", { exact: true }).fill(updatedTitle);
      await editor.getByLabel("Кофе", { exact: true }).fill("18 г");
      await editor.getByLabel("Помол", { exact: true }).fill("");
      await editor.getByLabel("Приготовление", { exact: true }).fill("Обновлённые шаги приготовления.");
      await editor.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
      await expect(editor).not.toBeVisible();
      await expect(page.getByRole("heading", { name: updatedTitle, exact: true })).toBeVisible({ timeout: 20000 });
      await expect(page.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
      await expect(page.locator(".recipe-card")).toHaveCount(1);
      await other.getByRole("button", { name: `Открыть рецепт «${updatedTitle}»`, exact: true }).click();
      await expect(other.getByRole("dialog")).toContainText("18 г");
      await expect(other.getByRole("dialog")).toContainText("Добавил(а): Рецепты barista");
      await other.getByRole("dialog").getByRole("button", { name: "Удалить рецепт", exact: true }).click();
      await expect(other.getByRole("dialog")).toContainText("у всей команды");
      await other.getByRole("dialog").getByRole("button", { name: "Отмена", exact: true }).click();
      await expect(other.getByRole("heading", { name: updatedTitle, exact: true })).toBeVisible();
      await other.getByRole("button", { name: `Удалить рецепт «${updatedTitle}»`, exact: true }).click();
      await other.getByRole("dialog").getByRole("button", { name: "Удалить рецепт", exact: true }).click();
      await expect(other.getByRole("dialog")).not.toBeVisible();
      await expect(page.getByRole("heading", { name: updatedTitle, exact: true })).toHaveCount(0, { timeout: 20000 });
    }
  } finally { await closeContext(otherContext); }
});

test("mobile recipes keep two columns in both themes and remain readable offline", async ({ page, context }) => {
  await session(context);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/#recipes");
  await expect(page.getByRole("button", { name: "Добавить рецепт", exact: true })).toBeEnabled();
  await add(page, "Аэропресс для утренней смены");
  await add(page, "Аэропресс с долгим предсмачиванием");
  const me = await (await context.request.get("/api/auth/me")).json();
  const records = await (await context.request.get("/api/recipes")).json();
  try {
    await mkdir(".data/qa", { recursive: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { localStorage.setItem("rcs-theme", value); document.documentElement.dataset.theme = value; }, theme);
      const cards = page.locator(".recipe-card"), first = await cards.nth(0).boundingBox(), second = await cards.nth(1).boundingBox();
      expect(first).not.toBeNull(); expect(second).not.toBeNull();
      expect(Math.abs(first!.y - second!.y)).toBeLessThan(1);
      expect(second!.x).toBeGreaterThan(first!.x + first!.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.screenshot({ path: `.data/qa/recipes-mobile-${theme}.png`, fullPage: true });
    }
    await page.getByRole("button", { name: "Открыть рецепт «Аэропресс для утренней смены»", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("250 мл");
    await expect(page.getByRole("dialog")).toContainText("3. Подождать и подать.");
    await page.getByRole("dialog").getByRole("button", { name: "Закрыть", exact: true }).click();
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(async () => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByText(/Показаны сохранённые данные/)).toBeVisible();
    await expect(page.locator(".recipe-card")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Добавить рецепт", exact: true })).toBeDisabled();
    await expect(page.locator(".recipe-delete").first()).toBeDisabled();
    await expect(page.locator(".recipe-edit").first()).toBeDisabled();
    await page.getByRole("button", { name: "Открыть рецепт «Аэропресс для утренней смены»", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("3. Подождать и подать.");
    await expect(page.getByRole("dialog").getByRole("button", { name: "Редактировать", exact: true })).toBeDisabled();
  } finally {
    await context.setOffline(false);
    for (const record of records) await context.request.delete(`/api/recipes/${record.id}`, { headers: { "X-CSRF-Token": me.csrf } });
  }
});

test("mobile recipe edits can be cancelled, retried and moved to another method without duplicates", async ({ page, context }) => {
  await session(context);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/#recipes");
  const title = "Редактирование без дублей", updatedTitle = "Обновлённый V60";
  await add(page, title);
  const me = await (await context.request.get("/api/auth/me")).json();
  const original = (await (await context.request.get("/api/recipes")).json()).find((recipe: { title: string }) => recipe.title === title);
  try {
    await page.getByRole("button", { name: `Редактировать рецепт «${title}»`, exact: true }).click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel("Название рецепта", { exact: true }).fill("Не сохранять");
    await editor.getByRole("button", { name: "Отмена", exact: true }).click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await page.getByRole("button", { name: `Редактировать рецепт «${title}»`, exact: true }).click();
    await expect(editor.getByLabel("Название рецепта", { exact: true })).toHaveValue(title);
    await editor.getByLabel("Название рецепта", { exact: true }).fill(updatedTitle);
    await editor.getByLabel("Способ приготовления", { exact: true }).selectOption("v60");
    await editor.getByLabel("Вода", { exact: true }).fill("300 мл");
    await page.route(`**/api/recipes/${original.id}`, route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "TEST_RETRY", message: "Не удалось сохранить, повторите попытку" }) }), { times: 1 });
    await editor.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
    await expect(editor.getByRole("alert")).toContainText("повторите попытку");
    await expect(editor.getByLabel("Название рецепта", { exact: true })).toHaveValue(updatedTitle);
    await expect(editor.getByLabel("Вода", { exact: true })).toHaveValue("300 мл");
    await editor.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
    await expect(editor).not.toBeVisible();
    await expect(page.getByRole("tab", { name: "V60", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: updatedTitle, exact: true })).toBeVisible();
    await expect(page.locator(".recipe-card")).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.reload();
    await page.getByRole("tab", { name: "V60", exact: true }).click();
    await expect(page.getByRole("heading", { name: updatedTitle, exact: true })).toBeVisible();
    const records = await (await context.request.get("/api/recipes")).json();
    expect(records.filter((recipe: { id: string }) => recipe.id === original.id)).toEqual([{ ...original, method: "v60", title: updatedTitle, water: "300 мл" }]);
  } finally {
    await context.request.delete(`/api/recipes/${original.id}`, { headers: { "X-CSRF-Token": me.csrf } });
  }
});
