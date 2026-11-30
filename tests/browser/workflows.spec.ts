import type { Page } from "@playwright/test";
import { test, expect, closeContext } from "./fixtures";
import { mkdir } from "node:fs/promises";
import sharp from "sharp";
async function login(page: Page, i = 0) {
  await page.goto("/");
  await page.getByLabel("Телефон", { exact: true }).fill(`+37529000000${i}`);
  await page.getByLabel("Пароль", { exact: true }).fill("BrowserTests!2026");
  await page.getByRole("button", { name: "Войти в RCS" }).click();
  await expect(page.getByRole("heading", { name: /Добр/ })).toBeVisible();
  await expect(page.getByText("Синхронизировано")).toBeVisible();
}
test("desktop: dashboard, create shift, types, team, payroll, audit and profile", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 1100 });
  await login(page);
  await expect(page.getByText("Хороший день")).toBeVisible();
  await expect(page.locator(".person-cell").first()).toBeVisible();
  await mkdir(".data/qa", { recursive: true });
  await page.screenshot({ path: ".data/qa/admin-desktop.png", fullPage: true });
  await page
    .getByRole("button", { name: "Добавить смену", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Minsk",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
  );
  const future = new Date(Date.parse(today) + 4 * 86400000)
    .toISOString()
    .slice(0, 10);
  await dialog.getByLabel("Дата", { exact: true }).fill(future);
  await dialog
    .locator('select[name="user_id"]')
    .selectOption({ label: "Максим Ковалёв" });
  await dialog.getByRole("button", { name: "Сохранить смену" }).click();
  await expect(page.getByRole("status")).toContainText("Смена сохранена");
  for (const [button, title] of [
    ["Команда", "Команда"],
    ["Типы смен", "Типы смен"],
    ["Расчёты", "Часы и начисления"],
    ["Журнал действий", "Журнал действий"],
    ["Настройки", "Профиль"],
  ]) {
    await page
      .locator(".sidebar")
      .getByRole("button", { name: button, exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: title, exact: true }).first(),
    ).toBeVisible();
    if (button === "Типы смен") {
      const type = page.locator(".type-card").first();
      await expect(type).not.toContainText("Br / час");
      await type.getByRole("button", { name: "Настроить тип" }).click();
      const editor = page.getByRole("dialog");
      await expect(editor.locator('input[name="rate"]')).toHaveCount(0);
      await editor.getByLabel("Модель оплаты", { exact: true }).selectOption("shift");
      await expect(editor.getByLabel("Оплата за смену, Br", { exact: true })).toBeVisible();
      await editor.getByRole("button", { name: "Отмена", exact: true }).click();
    }
  }
  expect(errors).toEqual([]);
});
test("mobile: role restrictions, exchange quote, take, personal pay and logout", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, 2);
  await expect(page.locator(".bottom-nav")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Добавить смену", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: ".data/qa/barista-mobile.png",
    fullPage: true,
  });
  await page
    .locator(".bottom-nav")
    .getByRole("button", { name: "Биржа", exact: true })
    .click();
  await page.getByRole("button", { name: "Посмотреть и забрать" }).click();
  await expect(page.getByRole("dialog")).toContainText("98,00 Br");
  await page.getByRole("button", { name: "Подтвердить и забрать" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Смена теперь в вашем графике",
  );
  await expect(page.locator(".listing-card")).toHaveCount(0);
  await page
    .locator(".bottom-nav")
    .getByRole("button", { name: "Сегодня", exact: true })
    .click();
  await expect(page.locator(".next-shift")).toContainText("98,00 Br");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await page
    .locator(".bottom-nav")
    .getByRole("button", { name: "Профиль", exact: true })
    .click();
  await page.getByRole("button", { name: "Выйти из аккаунта" }).click();
  await expect(page.getByRole("button", { name: "Войти в RCS" })).toBeVisible();
  expect(
    await page.evaluate(() => sessionStorage.getItem("rcs-user")),
  ).toBeNull();
});
test("two sessions: server event refreshes notification view", async ({
  browser,
}) => {
  const adminContext = await browser.newContext(),
    baristaContext = await browser.newContext(),
    adminPage = await adminContext.newPage(),
    baristaPage = await baristaContext.newPage();
  await login(adminPage);
  await login(baristaPage, 1);
  await baristaPage
    .locator(".sidebar")
    .getByRole("button", { name: "Уведомления", exact: true })
    .click();
  await expect(
    baristaPage.getByText("Добро пожаловать", { exact: true }),
  ).toBeVisible();
  await adminPage.evaluate(async () => {
    const me = await (await fetch("/api/auth/me")).json();
    const r = await fetch("/api/admin/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrf },
      body: JSON.stringify({
        title: "Тест синхронизации",
        body: "Новое событие без перезапуска страницы",
        user_id: null,
      }),
    });
    if (!r.ok) throw new Error(await r.text());
  });
  await expect(
    baristaPage.getByText("Тест синхронизации", { exact: true }),
  ).toBeVisible({ timeout: 5000 });
  await closeContext(adminContext);
  await closeContext(baristaContext);
});
test("offline PWA restores the user snapshot and disables mutations", async ({
  page,
  context,
}) => {
  await login(page, 1);
  await expect(page.locator(".person-cell").first()).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open("rcs-private", 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        return new Promise<boolean>((resolve) => {
          const req = db
            .transaction("snapshots")
            .objectStore("snapshots")
            .getAll();
          req.onsuccess = () => {
            resolve(req.result.length > 0);
            db.close();
          };
        });
      }),
    )
    .toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText(/Показаны сохранённые данные/)).toBeVisible();
  await expect(page.locator(".person-cell").first()).toBeVisible();
  await expect(
    page.getByText("Нет подключения", { exact: true }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText("Синхронизировано")).toBeVisible();
});
test("admin changes a barista hourly rate from their team card", async ({
  page,
}) => {
  await login(page);
  await page
    .locator(".sidebar")
    .getByRole("button", { name: "Команда", exact: true })
    .click();
  const card = page.locator(".employee-card").filter({
    has: page.getByRole("heading", { name: "Анна Смирнова", exact: true }),
  });
  await card.getByRole("button", { name: "Изменить ставку в час" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Ставка в час, Br", { exact: true }).fill("17.50");
  await expect(dialog.locator('input[name="apply_to_future"]')).toHaveCount(0);
  await expect(dialog).toContainText("Вся зарплата автоматически пересчитается по новой ставке");
  await dialog
    .getByLabel("Причина изменения", { exact: true })
    .fill("Повышение почасовой ставки");
  await dialog.getByRole("button", { name: "Сохранить ставку" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Почасовая ставка обновлена",
  );
  await expect(card).toContainText("17,50 Br / час");
});

test("light and dark themes persist across reloads and synchronize between tabs", async ({ page }) => {
  await page.context().addCookies([{
    name: "rcs_session", value: "native-layout-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  await page.goto("/#profile");
  await expect(page.getByRole("button", { name: "Светлая", exact: true })).toHaveAttribute("aria-pressed", "true");
  async function checkSwitchAlignment() {
    await expect(page.locator(".toggle-row input").first()).toBeVisible();
    const style = await page.addStyleTag({ content: ".toggle-row input::before { transition: none !important; }" });
    const measurements = await page.locator(".toggle-row input").evaluateAll((inputs) => inputs.flatMap((element) => {
      const input = element as HTMLInputElement, original = input.checked;
      const result = [false, true].map((checked) => {
        input.checked = checked;
        const track = getComputedStyle(input), thumb = getComputedStyle(input, "::before"), box = input.getBoundingClientRect();
        const shift = thumb.transform === "none" ? new DOMMatrix() : new DOMMatrix(thumb.transform);
        const top = parseFloat(thumb.top) + parseFloat(track.borderTopWidth) + shift.m42;
        const left = parseFloat(thumb.left) + parseFloat(track.borderLeftWidth) + shift.m41;
        return { top, bottom: box.height - top - parseFloat(thumb.height), edge: checked ? box.width - left - parseFloat(thumb.width) : left };
      });
      input.checked = original;
      return result;
    }));
    for (const thumb of measurements) {
      expect(Math.abs(thumb.top - thumb.bottom)).toBeLessThan(0.1);
      expect(Math.abs(thumb.top - thumb.edge)).toBeLessThan(0.1);
    }
    await style.evaluate((element) => (element as HTMLElement).remove());
  }
  await checkSwitchAlignment();
  await page.getByRole("button", { name: "Тёмная", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await checkSwitchAlignment();
  await expect(page.locator(".preferences")).toHaveCSS("background-color", "rgb(24, 24, 28)");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: "Тёмная", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: ".data/qa/dark-desktop-settings.png", fullPage: true });
  const secondTab = await page.context().newPage();
  await secondTab.goto("/#profile");
  await expect(secondTab.locator("html")).toHaveAttribute("data-theme", "dark");
  await secondTab.getByRole("button", { name: "Светлая", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator(".preferences")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await secondTab.close();
});

test("calendar uses Minsk when the device is in Los Angeles", async ({
  browser,
}) => {
  const context = await browser.newContext({
      timezoneId: "America/Los_Angeles",
    }),
    page = await context.newPage();
  await login(page, 1);
  const serverDate = await page.evaluate(async () => {
    const me = await (await fetch("/api/auth/me")).json();
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Minsk",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(me.server_now));
  });
  await expect(page.locator(".date-pill")).toContainText(
    String(Number(serverDate.slice(-2))),
  );
  await closeContext(context);
});

test("device push controls show registration, test acceptance and disconnect", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["notifications"]);
  // Headless Windows can still report OS-level denial. This scenario tests the
  // granted browser state and a fake FCM sender, not the operating system tray.
  await page.addInitScript(() =>
    Object.defineProperty(Notification, "permission", {
      configurable: true,
      get: () => "granted",
    }),
  );
  await login(page, 1);
  await page.evaluate(async () => {
    const me = await (await fetch("/api/auth/me")).json();
    const r = await fetch("/api/me/push-devices", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrf },
      body: JSON.stringify({ token: "browser-test-device-registration-token" }),
    });
    if (!r.ok) throw new Error(await r.text());
    const device = await r.json();
    localStorage.setItem("rcs-push-device", device.id);
    localStorage.setItem("rcs-push-user", me.user.id);
  });
  await page
    .locator(".sidebar")
    .getByRole("button", { name: "Настройки", exact: true })
    .click();
  await expect(
    page.getByText("Включены на устройстве", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Проверить push", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText(
    "Тестовый push принят к отправке",
  );
  await page.getByRole("button", { name: "Отключить на устройстве" }).click();
  await expect(
    page.getByRole("button", { name: "Включить push на устройстве" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("rcs-push-device")),
  ).toBeNull();
});

test("admin can cancel or confirm employee and shift type removal on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([{
    name: "rcs_session", value: "admin-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const headers = { "X-CSRF-Token": "admin-ui-test-csrf" };
  const added = await page.request.post("/api/employees", { headers, data: {
    name: "Тест удаления", phone: "+375299999990", role: "barista", rate: "10.00", pay_type: "hourly", password: "DeleteFixture!2026",
  } });
  expect(added.ok()).toBe(true);
  const type = await page.request.post("/api/shift-types", { headers, data: {
    name: "Тестовый тип удаления", start_time: "09:00", end_time: "12:00", pay_type: "hourly", rate: "11.00", allow_exchange: true,
  } });
  expect(type.ok()).toBe(true);
  const employee = await added.json(), createdType = await type.json();
  const scheduledDay = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);
  const shift = await page.request.post("/api/shifts", { headers, data: {
    date: scheduledDay, start_time: "09:00", end_time: "12:00", type_id: createdType.id, user_id: employee.id, status: "confirmed",
  } });
  expect(shift.ok()).toBe(true);
  const shiftId = (await shift.json()).id;
  const calendarPage = await page.context().newPage();
  await calendarPage.goto("/#schedule");
  await calendarPage.getByRole("button", { name: "Месяц", exact: true }).click();
  const calendarShift = calendarPage.locator(".shift-chip").filter({ hasText: "Тестовый тип удаления" });
  await expect(calendarShift).toHaveCount(1);
  await page.goto("/#employees");
  const card = page.locator(".employee-card").filter({ has: page.getByRole("heading", { name: "Тест удаления", exact: true }) });
  await card.getByRole("button", { name: "Удалить сотрудника", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("История отработанных смен и начислений сохранится");
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Удалить сотрудника", exact: true }).click();
  await dialog.getByLabel("Причина удаления", { exact: true }).fill("Сотрудник уволился");
  await dialog.getByRole("button", { name: "Удалить сотрудника", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сотрудник удалён из команды");
  await expect(card).toHaveCount(0);
  await expect(calendarShift).toHaveCount(0, { timeout: 5000 });
  const schedule = await (await page.request.get(`/api/schedule?from=${scheduledDay}&to=${scheduledDay}`)).json();
  expect(schedule.some((item: any) => item.id === shiftId)).toBe(false);
  expect((await (await page.request.get(`/api/shifts/${shiftId}`)).json()).status).toBe("cancelled");
  await calendarPage.close();
  await expect(page.getByRole("button", { name: "Архив сотрудников", exact: true })).toHaveCount(0);
  expect((await (await page.request.get("/api/employees")).json()).some((item: any) => item.id === employee.id)).toBe(false);
  await page.getByRole("button", { name: "Открыть меню", exact: true }).click();
  await page.locator(".sidebar").getByRole("button", { name: "Типы смен", exact: true }).click();
  const typeCard = page.locator(".type-card").filter({ has: page.getByRole("heading", { name: "Тестовый тип удаления", exact: true }) });
  await typeCard.getByRole("button", { name: "Удалить тип смены", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Назначенные смены и их оплата сохранятся");
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(typeCard).toBeVisible();
  await typeCard.getByRole("button", { name: "Удалить тип смены", exact: true }).click();
  await dialog.getByRole("button", { name: "Удалить тип смены", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Тип смены удалён");
  await expect(typeCard).toHaveCount(0);
  await page.getByRole("button", { name: "Архив типов смен", exact: true }).click();
  await expect(typeCard).toContainText("В архиве");
});

test("Android portrait at 9:16 keeps app controls within the phone screen", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 360, height: 640 },
    isMobile: true,
    hasTouch: true,
  });
  await context.addCookies([{
    name: "rcs_session", value: "native-layout-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("rcs-server", location.origin);
    (window as any).androidBridge = {};
    (window as any).Capacitor = {
      PluginHeaders: [
        { name: "SystemBars", methods: [{ name: "setStyle", rtype: "promise" }] },
        { name: "App", methods: [{ name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" }] },
        { name: "PushNotifications", methods: [{ name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" }] },
        {
          name: "CapacitorHttp",
          methods: [
            { name: "get", rtype: "promise" },
            { name: "request", rtype: "promise" },
          ],
        },
      ],
      nativeCallback: () => "test-app-state-listener",
      nativePromise: async (_plugin: string, method: string, options: any) => {
        if (_plugin === "SystemBars" || _plugin === "App") return {};
        const headers = { ...options.headers };
        // Android can add a form content type to POSTs without explicit data.
        if (options.method === "POST" && options.data === undefined && !headers["Content-Type"])
          headers["Content-Type"] = "application/x-www-form-urlencoded";
        const response = await fetch(options.url, {
          method: method === "get" ? "GET" : options.method,
          headers,
          credentials: "include",
          ...(options.data === undefined
            ? {}
            : { body: JSON.stringify(options.data) }),
        });
        return {
          status: response.status,
          data: await response.json(),
          headers: Object.fromEntries(response.headers.entries()),
          url: options.url,
        };
      },
    };
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Добр/ })).toBeVisible();
  await expect(page.getByText("Синхронизировано")).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/native-app/);
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--safe-area-inset-top", "32px");
    document.documentElement.style.setProperty("--safe-area-inset-bottom", "24px");
    window.scrollTo(0, 0);
  });
  const assertSafeHeader = async () => {
    const header = await page.locator(".topbar").boundingBox();
    expect(header!.y).toBeGreaterThanOrEqual(32);
    const navButton = await page.locator(".bottom-nav button").first().boundingBox();
    expect(navButton!.y + navButton!.height).toBeLessThanOrEqual(640 - 24);
  };
  await assertSafeHeader();
  await page.evaluate(() => window.scrollTo(0, 400));
  await assertSafeHeader();
  await page.locator(".bell-btn").click();
  await expect(page.getByRole("heading", { name: "Уведомления", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Открыть меню", exact: true }).click();
  await expect(page.locator(".sidebar")).toHaveClass(/open/);
  await page.getByRole("button", { name: "Закрыть меню", exact: true }).click();
  await page.locator(".bottom-nav").getByRole("button", { name: "Сегодня", exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator(".bottom-nav")).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await page.screenshot({ path: ".data/qa/android-9x16.png", fullPage: false });
  const shiftId = await page.evaluate(async () => {
    const me = await (await fetch("/api/auth/me")).json();
    const from = me.server_now.slice(0, 10);
    const to = new Date(Date.parse(from) + 10 * 86400000).toISOString().slice(0, 10);
    const shifts = await (await fetch(`/api/me/shifts?from=${from}&to=${to}`)).json();
    return shifts.find((shift: any) => shift.comment === "Android exchange regression").id;
  });
  await page.evaluate((id) => { location.hash = `shift:${id}`; }, shiftId);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Выставить на биржу" }).click();
  await expect(dialog).toContainText("сотрудники получат уведомления");
  await dialog.getByRole("button", { name: "Подтвердить публикацию" }).click();
  await expect(page.getByRole("status")).toContainText("Смена выставлена на биржу");
  await page.locator(".bottom-nav").getByRole("button", { name: "Сегодня", exact: true }).click();
  await page.evaluate((id) => { location.hash = `shift:${id}`; }, shiftId);
  await dialog.getByRole("button", { name: "Отозвать с биржи" }).click();
  await expect(page.getByRole("status")).toContainText("Объявление отозвано");
  await page
    .locator(".bottom-nav")
    .getByRole("button", { name: "Профиль", exact: true })
    .click();
  await page.getByRole("button", { name: /Сервер:/ }).click();
  await expect(
    page.getByRole("heading", { name: "Сервер вашей кофейни" }),
  ).toBeVisible();
  await expect(page.getByLabel("Адрес сервера RCS")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await closeContext(context);
});

test("barista avatar persists in the profile while calendars stay compact without avatars", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([{
    name: "rcs_session", value: "native-layout-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  await page.goto("/#profile");
  await page.getByRole("button", { name: "Изменить имя и фамилию", exact: true }).click();
  const nameDialog = page.getByRole("dialog");
  await nameDialog.getByLabel("Имя и фамилия", { exact: true }).fill("Анна Новая");
  await nameDialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.locator(".profile-card")).toContainText("Анна Новая");
  await page.getByRole("button", { name: "Изменить имя и фамилию", exact: true }).click();
  await nameDialog.getByLabel("Имя и фамилия", { exact: true }).fill("Анна Смирнова");
  await nameDialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.locator(".profile-card")).toContainText("Анна Смирнова");
  const image = await sharp({ create: { width: 120, height: 80, channels: 3, background: "#da7759" } }).png().toBuffer();
  await page.getByLabel("Фотография профиля").setInputFiles({ name: "avatar.png", mimeType: "image/png", buffer: image });
  await expect(page.locator(".profile-card > .avatar img")).toHaveAttribute("src", /^data:image\/webp;base64,/);
  await page.reload();
  await expect(page.locator(".profile-card > .avatar img")).toBeVisible();
  await page.locator(".bottom-nav").getByRole("button", { name: "График", exact: true }).click();
  await expect(page.locator('.person-cell').filter({ hasText: "Анна Смирнова" })).toBeVisible();
  await expect(page.locator('.schedule-panel .avatar')).toHaveCount(0);
  await page.getByRole("button", { name: "Неделя", exact: true }).click();
  await expect(page.locator('.schedule-panel .avatar')).toHaveCount(0);
  await page.getByRole("button", { name: "Месяц", exact: true }).click();
  await expect(page.locator('.chip-owner').filter({ hasText: "Анна Смирнова" }).first()).toBeVisible();
  await expect(page.locator('.schedule-panel .avatar')).toHaveCount(0);
  await page.screenshot({ path: ".data/qa/compact-calendar-without-avatars.png", fullPage: true });
  await page.locator(".bottom-nav").getByRole("button", { name: "Профиль", exact: true }).click();
  await page.getByRole("button", { name: "Удалить аватарку", exact: true }).click();
  await expect(page.locator(".profile-card > .avatar img")).toHaveCount(0);
});

test("month calendar has continuous readable weeks, boundary shifts and fits a phone", async ({ page }) => {
  await page.context().addCookies([{
    name: "rcs_session", value: "calendar-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const headers = { "X-CSRF-Token": "calendar-csrf" };
  const employeeResponse = await page.request.post("/api/employees", { headers, data: {
    name: "Границы календаря", phone: "+375299999930", role: "barista", rate: "10.00", pay_type: "hourly", password: "CalendarBoundary!2026",
  } });
  expect(employeeResponse.ok(), await employeeResponse.text()).toBe(true);
  const employee = await employeeResponse.json();
  const types = await (await page.request.get("/api/shift-types")).json();
  for (const date of ["2026-10-26", "2026-12-06"]) {
    const response = await page.request.post("/api/shifts", { headers, data: {
      date, start_time: "10:00", end_time: "11:00", type_id: types[0].id,
      user_id: employee.id, status: "confirmed",
    } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await page.route("**/api/auth/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), server_now: "2026-11-01T12:00:00+03:00" } });
  });
  await page.goto("/#schedule");
  await page.getByRole("button", { name: "Месяц", exact: true }).click();
  async function checkMonth(month: string, days: number) {
    const column = (new Date(`${month}-01`).getUTCDay() + 6) % 7 + 1;
    const rows = Math.ceil((days + column - 1) / 7);
    const cells = page.locator(".month-cell"), current = page.locator(".month-cell.current-month");
    await expect(cells).toHaveCount(rows * 7);
    await expect(current).toHaveCount(days);
    expect(await current.evaluateAll((items) => items.map((item) => item.getAttribute("data-date")))).toEqual(
      Array.from({ length: days }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`),
    );
    await expect(current.locator(".month-day-number")).toHaveText(Array.from({ length: days }, (_, index) => String(index + 1)));
    await expect(page.locator(".month-add")).toHaveCount(days);
    await expect(page.locator(".month-placeholder")).toHaveCount(0);
    const dates = await cells.evaluateAll((items) => items.map((item) => item.getAttribute("data-date")!));
    expect(new Date(dates[0]).getUTCDay()).toBe(1);
    expect(new Date(dates.at(-1)!).getUTCDay()).toBe(0);
    for (let i = 1; i < dates.length; i++) expect(Date.parse(dates[i]) - Date.parse(dates[i - 1])).toBe(86400000);
    const bounds = await cells.evaluateAll((items) => items.map((item) => {
      const box = item.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, adjacent: item.classList.contains("adjacent-month"), background: getComputedStyle(item).backgroundColor };
    }));
    for (let row = 0; row < rows; row++) for (let col = 0; col < 7; col++) {
      const cell = bounds[row * 7 + col];
      expect(Math.abs(cell.x - bounds[col].x)).toBeLessThan(1);
      expect(Math.abs(cell.y - bounds[row * 7].y)).toBeLessThan(1);
      expect(Math.abs(cell.width - bounds[0].width)).toBeLessThan(1);
      expect(Math.abs(cell.height - bounds[row * 7].height)).toBeLessThan(1);
      expect(cell.background).toBe(bounds.find((other) => other.adjacent === cell.adjacent)!.background);
    }
    const first = await current.first().boundingBox();
    if (bounds.some((cell) => cell.adjacent)) expect(bounds.find((cell) => cell.adjacent)!.background).not.toBe(bounds.find((cell) => !cell.adjacent)!.background);
    expect(Math.abs(first!.x - bounds[column - 1].x)).toBeLessThan(1);
    await expect(cells.first().locator(".month-day-month")).toBeVisible();
    await expect(current.first().locator(".month-day-month")).toBeVisible();
    return rows;
  }
  expect(await checkMonth("2026-11", 30)).toBe(6);
  for (const date of ["2026-10-26", "2026-12-06"]) await expect(page.locator(`.month-cell[data-date="${date}"] .shift-chip`).filter({ hasText: employee.name })).toContainText("10:00");
  await page.screenshot({ path: ".data/qa/calendar-redesign-light.png", fullPage: true });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await checkMonth("2026-11", 30);
  await page.screenshot({ path: ".data/qa/calendar-redesign-dark.png", fullPage: true });
  await page.getByRole("button", { name: "Предыдущий период", exact: true }).click();
  expect(await checkMonth("2026-10", 31)).toBe(5);
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Следующий период", exact: true }).click();
  await checkMonth("2027-01", 31);
  await page.getByRole("button", { name: "Следующий период", exact: true }).click();
  expect(await checkMonth("2027-02", 28)).toBe(4);
  for (let i = 0; i < 12; i++) await page.getByRole("button", { name: "Следующий период", exact: true }).click();
  expect(await checkMonth("2028-02", 29)).toBe(5);
  await page.setViewportSize({ width: 390, height: 844 });
  await checkMonth("2028-02", 29);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: ".data/qa/calendar-redesign-mobile.png", fullPage: true });
  await page.locator('.current-month[data-date="2028-02-01"] .month-day').click();
  await expect(page.getByRole("button", { name: "День", exact: true })).toHaveClass("active");
});

test("mobile admin assigns several employees by type and resolves a group conflict without partial saves", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([{ name: "rcs_session", value: "admin-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  const headers = { "X-CSRF-Token": "admin-ui-test-csrf" };
  const created = await page.request.post("/api/shift-types", { headers, data: { name: "Закрытие для группы", start_time: "15:00", end_time: "22:00", pay_type: "hourly" } });
  expect(created.ok()).toBe(true);
  const closing = (await created.json()).id, types = await (await page.request.get("/api/shift-types")).json();
  const opening = types.find((type: any) => type.name === "Открытие").id;
  const me = await (await page.request.get("/api/auth/me")).json();
  const date = new Date(Date.parse(me.server_now.slice(0, 10)) + 9 * 86400000).toISOString().slice(0, 10);
  await page.goto("/#schedule");
  await page.getByRole("button", { name: "Добавить смену", exact: true }).click();
  const dialog = page.getByRole("dialog"), rows = dialog.getByTestId("assignment-row");
  await dialog.getByLabel("Дата", { exact: true }).fill(date);
  await rows.nth(0).getByLabel("Сотрудник", { exact: true }).selectOption({ label: "Анна Смирнова" });
  await rows.nth(0).getByLabel("Тип смены", { exact: true }).selectOption(opening);
  await dialog.getByRole("button", { name: "Добавить ещё сотрудника", exact: true }).click();
  await rows.nth(1).getByLabel("Сотрудник", { exact: true }).selectOption({ label: "Максим Ковалёв" });
  await rows.nth(1).getByLabel("Тип смены", { exact: true }).selectOption(closing);
  await expect(rows.nth(1).locator(".assignment-time")).toContainText("15:00–22:00");
  await expect(dialog.locator('input[type="time"]')).toHaveCount(0);
  await dialog.getByRole("button", { name: "Добавить ещё сотрудника", exact: true }).click();
  await dialog.getByRole("button", { name: "Убрать назначение 3", exact: true }).click();
  await expect(rows).toHaveCount(2);
  await page.screenshot({ path: ".data/qa/batch-shifts-mobile.png", fullPage: false });
  await dialog.getByRole("button", { name: "Назначить смены · 2", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Смены назначены");
  await expect(page.locator(".calendar-controls > strong")).toContainText(new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" }).format(new Date(date)));
  const schedule = async () => (await (await page.request.get(`/api/schedule?from=${date}&to=${date}`)).json());
  expect(await schedule()).toHaveLength(2);
  await page.getByRole("button", { name: "Добавить смену", exact: true }).click();
  await dialog.getByLabel("Дата", { exact: true }).fill(date);
  await rows.nth(0).getByLabel("Сотрудник", { exact: true }).selectOption({ label: "Максим Ковалёв" });
  await rows.nth(0).getByLabel("Тип смены", { exact: true }).selectOption(opening);
  await dialog.getByRole("button", { name: "Добавить ещё сотрудника", exact: true }).click();
  await rows.nth(1).getByLabel("Сотрудник", { exact: true }).selectOption({ label: "Анна Смирнова" });
  await rows.nth(1).getByLabel("Тип смены", { exact: true }).selectOption(opening);
  await dialog.getByRole("button", { name: "Назначить смены · 2", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Вся группа не сохранена");
  expect(await schedule()).toHaveLength(2);
  await expect(rows).toHaveCount(2);
  await rows.nth(1).getByLabel("Тип смены", { exact: true }).selectOption(closing);
  await dialog.getByRole("button", { name: "Назначить смены · 2", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await schedule()).toHaveLength(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("exchange allows quote previews outside 10–19 but disables taking", async ({ page }) => {
  await page.context().addCookies([{ name: "rcs_session", value: "admin-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  const headers = { "X-CSRF-Token": "admin-ui-test-csrf" }, team = await (await page.request.get("/api/team")).json(), types = await (await page.request.get("/api/shift-types")).json();
  const serverNow = (await (await page.request.get("/api/auth/me")).json()).server_now;
  const date = new Date(Date.parse(serverNow.slice(0, 10)) + 10 * 86400000).toISOString().slice(0, 10);
  const made = await page.request.post("/api/shifts", { headers, data: { date, start_time: "08:00", end_time: "15:00", type_id: types.find((type: any) => type.name === "Открытие").id, user_id: team.find((person: any) => person.name === "Анна Смирнова").id } });
  expect(made.ok()).toBe(true);
  const listed = await page.request.post(`/api/shifts/${(await made.json()).id}/exchange`, { headers });
  expect(listed.ok()).toBe(true);
  const listingId = (await listed.json()).id;
  const loginResponse = await page.request.post("/api/auth/login", { data: { phone: "+375290000002", password: "BrowserTests!2026" } });
  expect(loginResponse.ok()).toBe(true);
  await page.route("**/api/auth/me", async (route) => {
    const response = await route.fetch(), data = await response.json();
    await route.fulfill({ response, json: { ...data, server_now: `${data.server_now.slice(0, 10)}T09:00:00+03:00` } });
  });
  await page.goto("/#exchange");
  await expect(page.locator(".info-strip").first()).toContainText("с 10:00 до 19:00");
  await page.locator(`[data-listing-id="${listingId}"]`).getByRole("button", { name: "Посмотреть условия", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Подтвердить и забрать", exact: true })).toBeDisabled();
});

test("admin edits employee login data and their own phone and password", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([{
    name: "rcs_session", value: "credential-ui-test-session",
    url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict",
  }]);
  const response = await page.request.post("/api/employees", { headers: { "X-CSRF-Token": "credential-csrf" }, data: {
    name: "Сброс доступа", phone: "+375299999992", role: "barista", rate: "10.00", pay_type: "hourly", password: "InitialFixture!2026",
  } });
  expect(response.ok()).toBe(true);
  await page.goto("/#employees");
  const card = page.locator(".employee-card").filter({ has: page.getByRole("heading", { name: "Сброс доступа", exact: true }) });
  await card.getByRole("button", { name: "Редактировать профиль" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Телефон", { exact: true }).fill("+375299999993");
  await dialog.getByLabel("Новый пароль", { exact: true }).fill("ResetBarista!2026");
  await dialog.getByLabel("Текущий пароль администратора", { exact: true }).fill("BrowserTests!2026");
  await dialog.getByLabel("Причина изменения", { exact: true }).fill("Смена телефона и сброс пароля");
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(card).toContainText("+375299999993");
  await page.getByRole("button", { name: "Открыть меню", exact: true }).click();
  await page.locator(".sidebar").getByRole("button", { name: "Настройки", exact: true }).click();
  await page.getByRole("button", { name: "Изменить телефон и пароль", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Номер телефона", { exact: true }).fill("+375299999991");
  await dialog.getByLabel("Новый пароль", { exact: true }).fill("AdminMobile!2026");
  await dialog.getByLabel("Текущий пароль", { exact: true }).fill("BrowserTests!2026");
  // The old SSE connection must be revoked while the credential response is
  // still in flight, without logging out the newly authenticated browser.
  await page.route("**/api/employees/*", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await route.fulfill({ response });
  });
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Данные для входа обновлены");
  await expect(page.locator(".profile-card")).toContainText("+375299999991");
  const me = await page.request.get("/api/auth/me");
  expect(me.ok()).toBe(true);
  expect((await me.json()).user.phone).toBe("+375299999991");
});

async function regressionSession(page: Page, role = "admin") {
  await page.context().addCookies([{ name: "rcs_session", value: `regression-${role}-session`, url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
}
test("opening one notification decreases the bell count and keeps other notices unread", async ({ page }) => {
  await regressionSession(page, "barista");
  await page.goto("/#notifications");
  await expect(page.locator(".notice").filter({ hasText: "Проверка чтения" })).toBeVisible();
  const before = await page.locator(".notice.new").count();
  await expect(page.locator(".bell-btn")).toHaveAttribute("aria-label", `Уведомления: ${before}`);
  await page.locator(".notice").filter({ hasText: "Проверка чтения" }).click();
  await expect(page.locator(".month-pager")).toBeVisible();
  await expect(page.locator(".bell-btn")).toHaveAttribute("aria-label", `Уведомления: ${before - 1}`);
  await page.locator(".bell-btn").click();
  await expect(page.locator(".notice.new")).toHaveCount(before - 1);
  await expect(page.locator(".notice.new").filter({ hasText: "Второе уведомление" })).toBeVisible();
});
test("a throttled action does not leave an error in the next dialog", async ({ page }) => {
  await regressionSession(page);
  await page.goto("/#profile");
  await page.route("**/api/me/name", (route) => route.fulfill({ status: 429, json: { code: "RATE_LIMITED", message: "Слишком много попыток. Попробуйте позже" } }));
  await page.getByRole("button", { name: "Изменить имя и фамилию" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Слишком много попыток");
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  await page.getByRole("button", { name: "Изменить телефон и пароль" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});
test("four-character issued passwords open the app immediately and can be changed from the profile", async ({ page, browser }) => {
  await page.context().setExtraHTTPHeaders({ "X-Forwarded-For": "127.31.0.5" });
  await page.context().addCookies([{ name: "rcs_session", value: "password-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  await page.goto("/#employees");
  await page.getByRole("button", { name: "Добавить сотрудника", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Имя и фамилия", { exact: true }).fill("Новый вход");
  await dialog.getByLabel("Телефон", { exact: true }).fill("+375299999908");
  const issued = dialog.getByLabel("Пароль", { exact: true });
  await expect(issued).toHaveAttribute("minlength", "4");
  await expect(dialog.getByLabel("Временный пароль", { exact: true })).toHaveCount(0);
  await issued.fill("1234");
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сотрудник добавлен");
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, extraHTTPHeaders: { "X-Forwarded-For": "127.31.0.6" } });
  try {
    const employee = await context.newPage();
    await employee.goto("/");
    await employee.getByLabel("Телефон", { exact: true }).fill("+375299999908");
    await employee.getByLabel("Пароль", { exact: true }).fill("0000");
    await employee.getByRole("button", { name: "Войти в RCS" }).click();
    await expect(employee.getByRole("alert")).toContainText("Неверный телефон или пароль");
    await employee.getByLabel("Пароль", { exact: true }).fill("1234");
    await employee.getByRole("button", { name: "Войти в RCS" }).click();
    await expect(employee.getByRole("heading", { name: /Добр/ })).toBeVisible();
    await expect(employee.getByRole("heading", { name: "Задайте свой пароль" })).toHaveCount(0);
    // An older cached account payload must not restore the retired blocking screen.
    await employee.route("**/api/auth/me", async route => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, user: { ...body.user, must_change_password: true } } });
    });
    await employee.reload();
    await expect(employee.getByRole("heading", { name: /Добр/ })).toBeVisible();
    await employee.unrouteAll({ behavior: "wait" });
    await employee.goto("/#profile");
    await employee.locator(".password-details summary").click();
    await employee.getByLabel("Текущий пароль", { exact: true }).fill("1234");
    await expect(employee.getByLabel("Новый пароль", { exact: true })).toHaveAttribute("minlength", "4");
    await employee.getByLabel("Новый пароль", { exact: true }).fill("5678");
    await employee.locator(".password-details").getByRole("button", { name: "Сменить пароль", exact: true }).click();
    await expect(employee.getByRole("status")).toContainText("Пароль изменён");
    await employee.getByRole("button", { name: "Выйти из аккаунта", exact: true }).click();
    await expect(employee.getByRole("button", { name: "Войти в RCS" })).toBeVisible();
    await employee.getByLabel("Телефон", { exact: true }).fill("+375299999908");
    await employee.getByLabel("Пароль", { exact: true }).fill("5678");
    await employee.getByRole("button", { name: "Войти в RCS" }).click();
    await expect(employee.getByRole("heading", { name: /Добр/ })).toBeVisible();
  } finally { await closeContext(context); }
});

test("mobile menu keeps logout visible and permits another account after push cleanup fails", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.context().setExtraHTTPHeaders({ "X-Forwarded-For": "127.30.0.4" });
  await page.context().addCookies([{ name: "rcs_session", value: "mobile-logout-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  await page.goto("/#schedule");
  await expect(page.locator(".person-cell").first()).toBeVisible();
  await page.evaluate(() => { localStorage.setItem("rcs-push-device", "stale-device"); localStorage.setItem("rcs-push-user", "old-user"); });
  await page.route("**/api/me/push-devices", route => route.fulfill({ status: 500, json: { message: "Device cleanup unavailable" } }));
  await page.getByRole("button", { name: "Открыть меню", exact: true }).click();
  const logout = page.locator(".sidebar-logout");
  for (const height of [640, 480]) {
    await page.setViewportSize({ width: 390, height });
    for (const scrollTop of [0, 10000]) {
      await page.locator(".sidebar-scroll").evaluate((node, top) => { node.scrollTop = top; }, scrollTop);
      await expect(logout).toBeInViewport({ ratio: 1 });
      expect(await logout.evaluate(node => { const b = node.getBoundingClientRect(); return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest("button") === node; })).toBe(true);
    }
  }
  await logout.click();
  await expect(page.getByRole("button", { name: "Войти в RCS" })).toBeVisible();
  expect((await page.request.get("/api/auth/me")).status()).toBe(401);
  expect(await page.evaluate(() => sessionStorage.getItem("rcs-user"))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem("rcs-push-device"))).toBeNull();
  await page.getByLabel("Телефон", { exact: true }).fill("+375290000002");
  await page.getByLabel("Пароль", { exact: true }).fill("BrowserTests!2026");
  await page.getByRole("button", { name: "Войти в RCS" }).click();
  await expect(page.locator(".user-block")).toContainText("Максим Ковалёв");
});

test("month overflow labels fit, unassigned shifts are clear and cancelled shifts stay hidden", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await regressionSession(page);
  const types = await (await page.request.get("/api/shift-types")).json();
  const me = await (await page.request.get("/api/auth/me")).json();
  const day = new Date(Date.parse(me.server_now) + 3 * 86400000).toISOString().slice(0, 10);
  const created: string[] = [];
  for (const hour of [8, 10, 12, 14]) {
    const r = await page.request.post("/api/shifts", { headers: { "X-CSRF-Token": "regression-csrf" }, data: { date: day, start_time: `${hour.toString().padStart(2, "0")}:00`, end_time: `${(hour + 1).toString().padStart(2, "0")}:00`, type_id: types[0].id, user_id: null, status: hour === 10 ? "cancelled" : "confirmed" } });
    expect(r.ok(), await r.text()).toBe(true);
    created.push((await r.json()).id);
  }
  await page.goto(`/#shift:${created[0]}`);
  let dialog = page.getByRole("dialog");
  await expect(dialog.locator(".tag").first()).toHaveText("Не назначена");
  await expect(dialog.locator(".detail-person .avatar")).toHaveText("?");
  await dialog.getByRole("button", { name: "Закрыть диалог" }).click();
  await page.goto("/#schedule");
  await page.getByRole("button", { name: "Месяц", exact: true }).click();
  const cell = page.locator(`.month-cell[data-date="${day}"]`);
  const more = cell.locator(".month-more");
  await expect(more).toHaveText("Ещё 1");
  const dimensions = await more.evaluate((button) => {
    const range = document.createRange(); range.selectNodeContents(button);
    const text = range.getBoundingClientRect(), bounds = button.getBoundingClientRect(), cell = button.closest(".month-cell")!.getBoundingClientRect();
    return { textWidth: text.width, buttonWidth: bounds.width, textRight: text.right, cellRight: cell.right, textBottom: text.bottom, cellBottom: cell.bottom };
  });
  expect(dimensions.textWidth).toBeLessThanOrEqual(dimensions.buttonWidth);
  expect(dimensions.textRight).toBeLessThanOrEqual(dimensions.cellRight);
  expect(dimensions.textBottom).toBeLessThanOrEqual(dimensions.cellBottom);
  await expect(cell.locator(".shift-chip.cancelled")).toHaveCount(0);
  for (const mode of ["День", "Неделя"]) {
    await page.getByRole("button", { name: mode, exact: true }).click();
    await expect(page.locator(".shift-chip.cancelled")).toHaveCount(0);
  }
  await page.screenshot({ path: ".data/qa/regression-month-more.png", fullPage: true });
});
test("admin payroll shows only employee monthly hours and salary", async ({ page }) => {
  await regressionSession(page);
  await page.route("**/api/payroll?*", async (route) => {
    // Use dates inside the selected month, independent of its surrounding grid.
    const selected = new Date();
    const month = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Minsk", year: "numeric", month: "2-digit" }).format(selected);
    await route.fulfill({ json: [
      { user_id: "a", name: "Первый", date: `${month}-02`, minutes: 60, amount: "20.10", planned_minutes: 120, planned_amount: "40.00" },
      { user_id: "a", name: "Первый", date: `${month}-03`, minutes: 90, amount: "30.20", planned_minutes: 30, planned_amount: "10.00" },
      { user_id: "b", name: "Второй", date: `${month}-03`, minutes: 60, amount: "10.00", planned_minutes: 60, planned_amount: "15.00" },
    ] });
  });
  await page.goto("/#payroll");
  const employeeTable = page.locator(".payroll-totals").filter({ hasText: "Итоги по сотрудникам" });
  await expect(employeeTable.locator("thead th")).toHaveText(["Сотрудник", "Часы", "Зарплата"]);
  await expect(employeeTable.locator("tbody tr")).toHaveCount(2);
  await expect(employeeTable.locator("tbody tr").filter({ hasText: "Первый" }).locator("td")).toHaveText(["Первый", "2,5 ч", "50,30 Br"]);
  await expect(page.locator("main table")).toHaveCount(1);
  await expect(page.locator(".payroll-numbers")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Итоги по неделям" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Начисления по дням" })).toHaveCount(0);
  await expect(page.locator(".month-pager")).toBeVisible();
});
test("signing in as a different account starts at Today with the personal cards", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "X-Forwarded-For": "127.30.0.1" });
  await page.context().addCookies([{ name: "rcs_session", value: "logout-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  await page.goto("/#profile");
  await page.getByRole("button", { name: "Выйти из аккаунта" }).click();
  await page.getByLabel("Телефон", { exact: true }).fill("80 29 999 99 71");
  await page.getByLabel("Пароль", { exact: true }).fill("BrowserTests!2026");
  await page.getByRole("button", { name: "Войти в RCS" }).click();
  await expect(page.locator(".hero-card")).toBeVisible();
  await expect(page.locator(".stat-card").filter({ hasText: "Завтра" })).toBeVisible();
  await expect(page.locator(".stat-card").filter({ hasText: "Заработано сегодня" })).toBeVisible();
  await expect(page).toHaveURL(/#home$/);
});
test("Tomorrow includes the next month when the current calendar grid ends today", async ({ page }) => {
  await regressionSession(page, "barista");
  const me = await (await page.request.get("/api/auth/me")).json();
  await page.route("**/api/auth/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), server_now: "2027-02-28T12:00:00+03:00" } });
  });
  await page.route("**/api/me/shifts?*", async (route) => {
    const to = new URL(route.request().url()).searchParams.get("to")!;
    await route.fulfill({ json: to >= "2027-03-01" ? [{
      id: "00000000-0000-4000-8000-000000000001", date: "2027-03-01", user_id: me.user.id, user_name: me.user.name,
      start_time: "08:00", end_time: "12:00", start_at: "2027-03-01T08:00:00+03:00", end_at: "2027-03-01T12:00:00+03:00",
      type_name: "Открытие", status: "confirmed", amount: "60.00",
    }] : [] });
  });
  await page.goto("/#home");
  const tomorrow = page.locator(".stat-card").filter({ hasText: "Завтра" });
  await expect(tomorrow).toContainText("1смена");
  await expect(tomorrow).toContainText("08:00–12:00");
});
test("an admin can cancel or confirm audit cleanup without changing shifts", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "X-Forwarded-For": "127.30.0.2" });
  await page.context().addCookies([{ name: "rcs_session", value: "audit-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  await page.goto("/#audit");
  const before = (await (await page.request.get("/api/audit-logs")).json()).map((row: any) => row.id);
  await page.getByRole("button", { name: "Очистить журнал", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Сотрудники, смены и начисления сохранятся");
  await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
  expect((await (await page.request.get("/api/audit-logs")).json()).map((row: any) => row.id)).toEqual(before);
  const me = await (await page.request.get("/api/auth/me")).json();
  const date = me.server_now.slice(0, 10);
  const url = `/api/schedule?from=${date}&to=${date}`;
  const shifts = await (await page.request.get(url)).json();
  await page.getByRole("button", { name: "Очистить журнал", exact: true }).click();
  await dialog.getByLabel("Причина очистки", { exact: true }).fill("Очистка тестового журнала");
  await dialog.getByRole("button", { name: "Удалить записи", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Журнал очищен");
  await expect(page.locator("main table tbody tr")).toHaveCount(1);
  await expect(page.locator("main table tbody")).toContainText("Журнал действий очищен");
  expect(await (await page.request.get(url)).json()).toEqual(shifts);
});
test("schedule grid rows stay aligned with multiple and cancelled shifts in light and dark themes", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "X-Forwarded-For": "127.30.0.3" });
  await page.context().addCookies([{ name: "rcs_session", value: "grid-ui-test-session", url: "http://127.0.0.1:3181", httpOnly: true, sameSite: "Strict" }]);
  const team = await (await page.request.get("/api/team")).json();
  const me = await (await page.request.get("/api/auth/me")).json();
  const date = me.server_now.slice(0, 10);
  await page.route("**/api/schedule?*", (route) => route.fulfill({ json: [
    ...[0, 1, 2].map((i) => ({ id: `grid-${i}`, user_id: team[0].id, user_name: team[0].name, date, start_time: `${8 + i * 2}:00`, end_time: `${10 + i * 2}:00`, type_name: "Проверка границ", status: i === 0 ? "cancelled" : "confirmed" })),
    { id: "grid-vacant", user_id: null, user_name: null, date, start_time: "08:00", end_time: "15:00", type_name: "Без сотрудника", status: "cancelled" },
  ] }));
  await page.goto("/#schedule");
  await expect(page.locator(".shift-chip")).toHaveCount(2);
  await expect(page.locator(".shift-chip.cancelled")).toHaveCount(0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      for (const mode of ["День", "Неделя"]) {
        await page.getByRole("button", { name: mode, exact: true }).click();
        const rows = await page.locator(".schedule-table tbody tr").evaluateAll((items) => items.map((row) => [...row.children].map((cell) => {
          const box = cell.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, height: box.height };
        })));
        expect(rows.length).toBeGreaterThan(2);
        for (let i = 0; i < rows.length; i++) {
          for (const cell of rows[i]) {
            expect(Math.abs(cell.top - rows[i][0].top), `${width}/${theme}/${mode}: row ${i} top`).toBeLessThan(1);
            expect(Math.abs(cell.bottom - rows[i][0].bottom), `${width}/${theme}/${mode}: row ${i} bottom`).toBeLessThan(1);
          }
          if (i > 0) expect(Math.abs(rows[i][0].top - rows[i - 1][0].bottom)).toBeLessThan(1);
        }
        if (width === 390 && theme === "dark" && mode === "День")
          await page.screenshot({ path: ".data/qa/schedule-grid-aligned.png", fullPage: true });
      }
    }
  }
});
