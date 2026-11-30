import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { hash } from "@node-rs/argon2";
import sharp from "sharp";
import { openDatabase, type Database } from "../server/db";
import { createApp } from "../server/app";
import { uid, localDate, amount } from "../server/domain";
import { tick } from "../server/worker";
import type { FastifyInstance } from "fastify";
import type { PushSettings } from "../server/push";
let db: Database,
  app: FastifyInstance,
  ids: string[],
  typeId: string,
  passwordHash: string,
  clock: Date;
const day = new Date(Date.parse(localDate()) + 7 * 86400000)
  .toISOString()
  .slice(0, 10);
type Client = { cookie: string; csrf: string };
let admin: Client, a: Client, b: Client, c: Client;
let loginAttempt = 0;
async function login(i: number) {
  const r = await app.inject({
    remoteAddress: "127.0.1." + ++loginAttempt,
    method: "POST",
    url: "/api/auth/login",
    payload: { phone: `+37529000000${i}`, password: "TestPassword!2026" },
  });
  expect(r.statusCode).toBe(200);
  return {
    cookie: r.headers["set-cookie"]!.toString().split(";")[0],
    csrf: r.json().csrf,
  };
}
async function call(
  client: Client,
  method: any,
  path: string,
  body?: any,
  key?: string,
) {
  const response = await app.inject({
    method,
    remoteAddress: `127.0.2.${Math.floor(loginAttempt / 4) % 250 + 1}`,
    url: "/api" + path,
    headers: {
      cookie: client.cookie,
      "x-csrf-token": client.csrf,
      ...(key ? { "idempotency-key": key } : {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  if (response.headers["x-csrf-token"]) {
    client.cookie = response.headers["set-cookie"]!.toString().split(";")[0];
    client.csrf = String(response.headers["x-csrf-token"]);
  }
  return response;
}
async function shift(userId = ids[1], extra: any = {}) {
  const r = await call(admin, "POST", "/shifts", {
    date: day,
    start_time: "20:00",
    end_time: "22:00",
    type_id: typeId,
    user_id: userId,
    status: "confirmed",
    ...extra,
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().id as string;
}
async function list(id: string, client = a) {
  const r = await call(client, "POST", `/shifts/${id}/exchange`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json().id as string;
}
async function quote(id: string, client = b) {
  const r = await call(client, "GET", `/exchange/${id}/quote`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}
beforeAll(async () => {
  if (process.env.TEST_DATABASE_URL) {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!url.pathname.endsWith("_test"))
      throw new Error(
        "TEST_DATABASE_URL must name a dedicated database ending in _test: tests truncate its tables",
      );
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    db = await openDatabase();
  } else db = await openDatabase(":memory:");
  passwordHash = await hash("TestPassword!2026");
  app = await createApp(db, {
    clock: () => clock,
    push: {
      settings: async () =>
        ({
          ready: true,
          status: "ready",
          issues: [],
          config: null,
          vapidKey: null,
          origin: null,
        }) as PushSettings,
      send: async () => "test-message",
    },
  });
  await app.ready();
});
beforeEach(async () => {
  clock = new Date(`${day}T10:00:00+03:00`);
  ids = [uid(), uid(), uid(), uid()];
  typeId = uid();
  await db.tx(async (sql) => {
    await sql.query("TRUNCATE users,shift_types,request_limits CASCADE");
    for (let i = 0; i < 4; i++)
      await sql.query(
        "INSERT INTO users(id,name,phone,role,password_hash,rate) VALUES($1,$2,$3,$4,$5,$6)",
        [
          ids[i],
          ["Админ", "Анна", "Максим", "София"][i],
          `+37529000000${i}`,
          i === 0 ? "admin" : "barista",
          passwordHash,
          12 + i * 2,
        ],
      );
    await sql.query(
      "INSERT INTO shift_types(id,name,start_time,end_time,pay_type,rate) VALUES($1,'Закрытие','20:00','22:00','hourly',12)",
      [typeId],
    );
  });
  [admin, a, b, c] = await Promise.all([
    login(0),
    login(1),
    login(2),
    login(3),
  ]);
});
afterAll(async () => {
  await app?.close();
  await db?.close();
});
describe("Reported logic regressions", () => {
  it("assigns and transfers employee-rate shifts to a fixed-pay employee without treating their rate as hourly", async () => {
    await db.query("UPDATE users SET rate=90,pay_type='shift' WHERE id=$1", [ids[2]]);
    const assigned = await shift(ids[2], { start_time: "08:00", end_time: "10:00" });
    expect((await call(b, "GET", `/shifts/${assigned}`)).json()).toMatchObject({ rate: "90.00", pay_type: "shift", amount: "90.00" });
    const id = await shift(), listing = await list(id), q = await quote(listing);
    expect(q).toMatchObject({ rate: "90.00", pay_type: "shift", amount: "90.00" });
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).statusCode).toBe(200);
    expect((await call(b, "GET", `/shifts/${id}`)).json().amount).toBe("90.00");
  });
  it("rejects zero adjustments without side effects and ignores legacy zero adjustments for transfer", async () => {
    const id = await shift(), listing = await list(id);
    const before = (await call(a, "GET", "/notifications")).json().length;
    const rejected = await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 0, amount: "-0.00", reason: "Пустая корректировка" });
    expect(rejected.json().code).toBe("EMPTY_ADJUSTMENT");
    expect(await db.query("SELECT id FROM adjustments WHERE shift_id=$1", [id])).toHaveLength(0);
    expect((await call(a, "GET", "/notifications")).json()).toHaveLength(before);
    await db.query("INSERT INTO adjustments(id,shift_id,user_id,minutes,amount,reason,created_by) VALUES($1,$2,$3,0,0,'Старая пустая запись',$4)", [uid(), id, ids[1], ids[0]]);
    expect((await call(a, "GET", `/shifts/${id}`)).json().exchange_allowed).toBe(true);
    expect((await call(b, "GET", "/exchange")).json().some((l: any) => l.id === listing)).toBe(true);
    const q = await quote(listing);
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).statusCode).toBe(200);
  });
  it("rejects blank and unchanged passwords in password and employee editors", async () => {
    for (const password of ["          ", "TestPassword!2026"]) {
      const r = await call(a, "POST", "/auth/password", { current: "TestPassword!2026", password });
      expect(r.statusCode).toBe(422);
      const edited = await call(admin, "PATCH", `/employees/${ids[1]}`, { name: "Анна", phone: "+375290000001", rate: "14.00", pay_type: "hourly", active: true, version: 1, reason: "Проверка пароля", current_password: "TestPassword!2026", password });
      expect(edited.statusCode, edited.body).toBe(422);
    }
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(200);
    const created = await call(admin, "POST", "/employees", { name: "Новый", phone: "+375299999998", password: "          " });
    expect(created.statusCode).toBe(422);
    await db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await hash("          "), ids[1]]);
    const legacyLogin = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "192.0.2.198", payload: { phone: "+375290000001", password: "          " } });
    expect(legacyLogin.statusCode).toBe(401);
  });
  it("rejects rollback after the received shift has been cancelled and sends no success notification", async () => {
    const id = await shift(), listing = await list(id), q = await quote(listing);
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).statusCode).toBe(200);
    const dismissed = await call(admin, "PATCH", `/employees/${ids[2]}`, { name: "Максим", phone: "+375290000002", rate: "16.00", pay_type: "hourly", active: false, version: 1, reason: "Увольнение" });
    expect(dismissed.statusCode, dismissed.body).toBe(200);
    const rollback = await call(admin, "POST", `/exchange/${listing}/rollback`, { reason: "Вернуть назначение" });
    expect(rollback.json().code).toBe("ROLLBACK_CONFLICT");
    expect((await db.query("SELECT status,user_id FROM shifts WHERE id=$1", [id]))[0]).toMatchObject({ status: "cancelled", user_id: ids[2] });
    expect(await db.query("SELECT id FROM notifications WHERE title='Обмен отменён'")).toHaveLength(0);
  });
  it("distinguishes automatic closure and withdrawal from taken listings and notifies the owner", async () => {
    const id = await shift(), listing = await list(id), q = await quote(listing);
    const changed = await call(admin, "PATCH", `/shift-types/${typeId}`, { name: "Закрытие", start_time: "20:00", end_time: "22:00", pay_type: "hourly", allow_exchange: false, active: true, version: 1 });
    expect(changed.statusCode).toBe(200);
    expect((await call(a, "GET", "/exchange?history=true")).json().find((l: any) => l.id === listing).status).toBe("closed");
    expect((await call(a, "GET", "/notifications")).json().some((n: any) => n.title === "Объявление закрыто")).toBe(true);
    expect((await call(b, "GET", `/exchange/${listing}/quote`)).json().code).toBe("LISTING_CLOSED");
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).json().code).toBe("LISTING_CLOSED");
    await db.query("UPDATE shift_types SET allow_exchange=true WHERE id=$1", [typeId]);
    const other = await shift(ids[3]), withdrawn = await list(other, c);
    expect((await call(c, "POST", `/exchange/${withdrawn}/withdraw`)).statusCode).toBe(200);
    expect((await call(b, "GET", `/exchange/${withdrawn}/quote`)).json().code).toBe("LISTING_WITHDRAWN");
  });
  it("uses the preceding 19:00 for an early shift in detail, listing, quote and publication checks", async () => {
    const previous = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    clock = new Date(`${previous}T18:00:00+03:00`);
    const id = await shift(ids[1], { start_time: "08:00", end_time: "10:00" }), listing = await list(id);
    const deadline = new Date(`${previous}T19:00:00+03:00`).toISOString();
    expect(new Date((await call(a, "GET", `/shifts/${id}`)).json().closes_at).toISOString()).toBe(deadline);
    expect(new Date((await call(b, "GET", "/exchange")).json().find((l: any) => l.id === listing).closes_at).toISOString()).toBe(deadline);
    clock = new Date(`${previous}T19:00:00+03:00`);
    expect((await call(b, "GET", `/exchange/${listing}/quote`)).json().code).toBe("LISTING_CLOSED");
    const other = await shift(ids[3], { start_time: "08:00", end_time: "10:00" });
    expect((await call(c, "POST", `/shifts/${other}/exchange`)).json().code).toBe("EXCHANGE_DEADLINE_PASSED");
  });
  it("marks only the selected owner's notification as read", async () => {
    await shift();
    const notice = (await call(a, "GET", "/notifications")).json()[0];
    expect(notice.read_at).toBeNull();
    expect((await call(b, "POST", `/notifications/${notice.id}/read`)).statusCode).toBe(200);
    expect((await call(a, "GET", "/notifications")).json()[0].read_at).toBeNull();
    await call(a, "POST", `/notifications/${notice.id}/read`);
    expect((await call(a, "GET", "/notifications")).json()[0].read_at).not.toBeNull();
  });
  it("validates phone length, accepts domestic login, and explains duplicate phones and empty names in Russian", async () => {
    const body = { name: "Новый", phone: "+3752912345678", password: "NewPassword!2026" };
    expect((await call(admin, "POST", "/employees", body)).json().code).toBe("INVALID_PHONE");
    expect((await call(admin, "POST", "/employees", { ...body, phone: "80 29 000 00 01" })).json()).toMatchObject({ code: "PHONE_TAKEN", message: "Этот телефон уже занят" });
    expect((await call(admin, "POST", "/employees", { ...body, name: "  " })).json().message).toBe("Заполните поле");
    const loggedIn = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "192.0.2.199", payload: { phone: "80 (29) 000-00-01", password: "TestPassword!2026" } });
    expect(loggedIn.statusCode, loggedIn.body).toBe(200);
  });
  it("automatically applies profile rate changes to worked shifts and rejects zero rates through both editors", async () => {
    const id = await shift(ids[1], { date: new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10) });
    const body = { name: "Анна", phone: "+375290000001", rate: "21.00", pay_type: "hourly", active: true, version: 1, reason: "Повышение ставки" };
    expect((await call(admin, "PATCH", `/employees/${ids[1]}`, { ...body, rate: "0" })).json().code).toBe("INVALID_RATE");
    expect((await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, { rate: "0.00", version: 1, reason: "Проверка ставки" })).json().code).toBe("INVALID_RATE");
    expect((await call(admin, "PATCH", `/employees/${ids[1]}`, body)).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json().rate).toBe("21.00");
    expect((await call(a, "GET", "/notifications")).json().find((n: any) => n.title === "Ваша ставка изменена").body).toContain("пересчитаны");
  });
  it("does not send an admin their own adjustment notice and records shift context in audit", async () => {
    const id = await shift();
    expect((await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 10, amount: "0", reason: "Дополнительная работа" })).statusCode).toBe(200);
    expect((await call(admin, "GET", "/notifications")).json().some((n: any) => n.title === "Корректировка начислений")).toBe(false);
    const log = (await db.query("SELECT after_value FROM audit_logs WHERE entity_id=$1 AND action='Смена создана'", [id]))[0];
    expect(log.after_value).toMatchObject({ user_name: "Анна", type_name: "Закрытие", start_time: "20:00", end_time: "22:00", date: day });
  });
});
describe("Administrative audit cleanup", () => {
  it("deletes through the selected Minsk day, preserves newer logs and business records, and records the cleanup", async () => {
    const id = await shift();
    const rows = [
      [uid(), "2026-01-02T23:59:59.999999+03:00"],
      [uid(), "2026-01-03T00:00:00+03:00"],
    ];
    for (const [logId, at] of rows)
      await db.query("INSERT INTO audit_logs(id,actor_id,action,entity,created_at) VALUES($1,$2,'Проверка границы','maintenance',$3)", [logId, ids[0], at]);
    const response = await call(admin, "DELETE", "/audit-logs", { through: "2026-01-02", reason: "Очистка старых записей" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ deleted: 1, through: "2026-01-02" });
    expect(await db.query("SELECT id FROM audit_logs WHERE id=$1", [rows[0][0]])).toHaveLength(0);
    expect(await db.query("SELECT id FROM audit_logs WHERE id=$1", [rows[1][0]])).toHaveLength(1);
    expect((await call(admin, "GET", `/shifts/${id}`)).statusCode).toBe(200);
    expect((await call(admin, "GET", "/employees")).json()).toHaveLength(4);
    const log = (await db.query("SELECT actor_id,reason,before_value FROM audit_logs WHERE action='Журнал действий очищен'"))[0];
    expect(log).toMatchObject({ actor_id: ids[0], reason: "Очистка старых записей", before_value: { through: "2026-01-02", deleted_records: 1 } });
  });
  it("requires an administrator, a valid past date, a reason, and CSRF protection", async () => {
    const body = { through: "2026-01-02", reason: "Очистка журнала" };
    expect((await call(a, "DELETE", "/audit-logs", body)).statusCode).toBe(403);
    expect((await call(admin, "DELETE", "/audit-logs", { ...body, through: "2026-02-30" })).statusCode).toBe(422);
    expect((await call(admin, "DELETE", "/audit-logs", { ...body, through: "2099-01-01" })).json().code).toBe("FUTURE_DATE");
    expect((await call(admin, "DELETE", "/audit-logs", { ...body, reason: " " })).statusCode).toBe(422);
    const response = await app.inject({ method: "DELETE", url: "/api/audit-logs", headers: { cookie: admin.cookie }, payload: body });
    expect(response.statusCode).toBe(403);
    expect(await db.query("SELECT id FROM audit_logs WHERE action='Журнал действий очищен'")).toHaveLength(0);
  });
});
describe("Server permissions and privacy", () => {
  it("serves all administrative read models", async () => {
    for (const path of [
      `/schedule?from=${day}&to=${day}`,
      "/shift-types",
      "/employees",
      `/payroll?from=${day}&to=${day}`,
      "/audit-logs",
    ]) {
      const r = await call(admin, "GET", path);
      expect(r.statusCode, r.body).toBe(200);
    }
  });
  it("denies admin routes and spoofed role", async () => {
    for (const path of ["/employees", "/payroll", "/audit-logs"])
      expect((await call(a, "GET", path)).statusCode).toBe(403);
    expect(
      (await call(a, "POST", "/shifts", { role: "admin" })).statusCode,
    ).toBe(403);
    expect((await call(a, "POST", "/shift-types", {})).statusCode).toBe(403);
  });
  it("does not expose salary in common schedule, foreign detail, type list or user_id override", async () => {
    const id = await shift();
    const schedule = (
      await call(b, "GET", `/schedule?from=${day}&to=${day}`)
    ).json();
    expect(schedule[0]).not.toHaveProperty("rate");
    expect(schedule[0]).not.toHaveProperty("minutes");
    expect((await call(b, "GET", `/shifts/${id}`)).json()).not.toHaveProperty(
      "amount",
    );
    expect((await call(b, "GET", "/shift-types")).json()[0]).not.toHaveProperty(
      "rate",
    );
    expect(
      (
        await call(
          b,
          "GET",
          `/me/payroll?from=${day}&to=${day}&user_id=${ids[1]}`,
        )
      ).json(),
    ).toEqual([]);
    expect((await call(a, "GET", `/shifts/${id}`)).json().rate).toBe("14.00");
  });
  it("requires CSRF on mutations and disallows untrusted origins on login", async () => {
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/logout",
          headers: { cookie: a.cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/login",
          headers: { origin: "https://attacker.example" },
          payload: { phone: "+375290000001", password: "TestPassword!2026" },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("revokes an inactive user session immediately", async () => {
    await db.query("UPDATE users SET active=false WHERE id=$1", [ids[1]]);
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(401);
  });
});
describe("Archiving employees and shift types", () => {
  it("keeps team and shift-type edits in audit without sending service notifications", async () => {
    const created = await call(admin, "POST", "/employees", { name: "Новый бариста", phone: "+375299999771", rate: "14.00", password: "EmployeePassword!2026" });
    expect(created.statusCode).toBe(200);
    const current = (await db.query("SELECT name,phone,rate::text,pay_type,active,version FROM users WHERE id=$1", [ids[1]]))[0];
    expect((await call(admin, "PATCH", `/employees/${ids[1]}`, { ...current, name: "Анна Новая", reason: "Изменение фамилии" })).statusCode).toBe(200);
    expect((await call(admin, "POST", "/shift-types", { name: "Новый тип", start_time: "09:00", end_time: "12:00", pay_type: "hourly" })).statusCode).toBe(200);
    expect((await call(admin, "PATCH", `/shift-types/${typeId}`, { name: "Вечерняя", start_time: "20:00", end_time: "22:00", pay_type: "hourly", active: true, version: 1 })).statusCode).toBe(200);
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(0);
    expect(await db.query("SELECT * FROM audit_logs")).toHaveLength(4);
  });
  async function archiveEmployee(index: number, client = admin, version = 1) {
    const employee = (await db.query("SELECT name,phone,rate::text,pay_type FROM users WHERE id=$1", [ids[index]]))[0];
    return call(client, "PATCH", `/employees/${ids[index]}`, {
      ...employee, active: false, version, reason: "Сотрудник уволился",
    });
  }
  it("revokes access while keeping past shifts, adjustments and payroll", async () => {
    const yesterday = new Date(Date.parse(localDate()) - 86400000).toISOString().slice(0, 10);
    const id = await shift(ids[1], { date: yesterday, start_time: "08:00", end_time: "10:00", status: "worked" });
    await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "3.00", reason: "Дополнительная работа" });
    await call(a, "POST", "/me/push-devices", { token: "archive-test-device-registration-token", platform: "android" });
    const payroll = (await call(admin, "GET", `/payroll?from=${yesterday}&to=${yesterday}`)).json();
    const result = await archiveEmployee(1);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().active).toBe(false);
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(401);
    expect((await call(admin, "GET", "/team")).json().some((u: any) => u.id === ids[1])).toBe(false);
    expect((await call(admin, "GET", `/schedule?from=${yesterday}&to=${yesterday}`)).json().some((s: any) => s.id === id)).toBe(false);
    expect((await call(admin, "GET", "/employees")).json().some((u: any) => u.id === ids[1])).toBe(false);
    expect((await db.query("SELECT * FROM users WHERE id=$1", [ids[1]]))).toHaveLength(1);
    expect((await db.query("SELECT * FROM adjustments WHERE shift_id=$1", [id]))).toHaveLength(1);
    expect((await db.query("SELECT * FROM sessions WHERE user_id=$1", [ids[1]]))).toHaveLength(0);
    expect((await db.query("SELECT * FROM push_devices WHERE user_id=$1", [ids[1]]))).toHaveLength(0);
    expect((await call(admin, "GET", `/payroll?from=${yesterday}&to=${yesterday}`)).json()).toEqual(payroll);
    expect((await db.query("SELECT action,reason FROM audit_logs WHERE entity_id=$1 ORDER BY created_at DESC", [ids[1]]))[0]).toMatchObject({ action: "Сотрудник удалён из команды", reason: "Сотрудник уволился" });
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { phone: "+375290000001", password: "TestPassword!2026" } });
    expect(login.statusCode).toBe(401);
  });
  it("checks admin rights, version and the last administrator", async () => {
    expect((await archiveEmployee(1, a)).statusCode).toBe(403);
    expect((await archiveEmployee(1, admin, 99)).statusCode).toBe(409);
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(200);
    expect((await archiveEmployee(0)).json().code).toBe("LAST_ADMIN");
    await db.query("UPDATE users SET role='admin' WHERE id=$1", [ids[2]]);
    expect((await archiveEmployee(0)).json().code).toBe("SELF_DELETE");
  });
  it("finishes the current shift at dismissal, cancels only future shifts and keeps worked history visible", async () => {
    const current = await shift(ids[1], { start_time: "08:00", end_time: "12:00" });
    const future = await shift(), listing = await list(future);
    const unaffected = await shift(ids[2]);
    clock = new Date(`${day}T10:37:45+03:00`);
    const result = await archiveEmployee(1);
    expect(result.statusCode, result.body).toBe(200);
    for (const id of [future]) {
      const saved = (await db.query("SELECT status,version FROM shifts WHERE id=$1", [id]))[0];
      expect(saved.status).toBe("cancelled");
      expect(saved.version).toBeGreaterThan(1);
      expect((await db.query("SELECT * FROM audit_logs WHERE entity_id=$1 AND action='Смена отменена при удалении сотрудника'", [id]))).toHaveLength(1);
    }
    const shortened = (await db.query("SELECT status,end_at FROM shifts WHERE id=$1", [current]))[0];
    expect(shortened.status).toBe("confirmed");
    expect(new Date(shortened.end_at).toISOString()).toBe(new Date(`${day}T10:37:00+03:00`).toISOString());
    expect((await db.query("SELECT id FROM audit_logs WHERE entity_id=$1 AND action='Смена завершена досрочно при удалении сотрудника'", [current]))).toHaveLength(1);
    const pay = (await call(admin, "GET", `/payroll?from=${day}&to=${day}&user_id=${ids[1]}`)).json()[0];
    expect(pay).toMatchObject({ minutes: 157, amount: "36.63", planned_minutes: 0 });
    expect((await db.query("SELECT status FROM exchange_listings WHERE id=$1", [listing]))[0].status).toBe("closed");
    for (const client of [admin, b]) {
      const schedule = (await call(client, "GET", `/schedule?from=${day}&to=${day}`)).json();
      expect(schedule.map((shift: any) => shift.id)).toEqual([unaffected]);
      expect((await call(client, "GET", "/exchange")).json().some((entry: any) => entry.id === listing)).toBe(false);
    }
  });
  it("archives a shift type, closes its listings and keeps existing shift pay", async () => {
    const id = await shift(), listing = await list(id);
    const original = (await call(a, "GET", `/shifts/${id}`)).json();
    const body = { name: "Закрытие", start_time: "20:00", end_time: "22:00", pay_type: "hourly", rate: "12.00", allow_exchange: true, active: false, version: 1 };
    expect((await call(a, "PATCH", `/shift-types/${typeId}`, body)).statusCode).toBe(403);
    const result = await call(admin, "PATCH", `/shift-types/${typeId}`, body);
    expect(result.statusCode, result.body).toBe(200);
    expect((await call(a, "GET", "/shift-types")).json()).toEqual([]);
    expect((await call(admin, "GET", "/shift-types")).json()[0].active).toBe(false);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ amount: original.amount, rate: original.rate, user_id: original.user_id, type_name: "Закрытие" });
    expect((await db.query("SELECT status FROM exchange_listings WHERE id=$1", [listing]))[0].status).toBe("closed");
    expect((await call(admin, "PATCH", `/shift-types/${typeId}`, body)).statusCode).toBe(409);
    const attempt = await call(admin, "POST", "/shifts", { date: day, start_time: "08:00", end_time: "10:00", type_id: typeId, user_id: ids[2] });
    expect(attempt.json().code).toBe("INACTIVE_TYPE");
  });
});

describe("Account credentials and shared avatars", () => {
  it("lets a barista change only their own full name and updates the calendar without changing pay", async () => {
    const id = await shift();
    const before = (await call(a, "GET", `/shifts/${id}`)).json();
    const result = await call(a, "PATCH", "/me/name", { name: "  Анна   Новая  ", version: 1, user_id: ids[2], role: "admin", rate: "999.00" });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ name: "Анна Новая", role: "barista", rate: "14.00" });
    expect((await db.query("SELECT name FROM users WHERE id=$1", [ids[2]]))[0].name).toBe("Максим");
    expect((await call(b, "GET", "/team")).json().find((u: any) => u.id === ids[1]).name).toBe("Анна Новая");
    expect((await call(b, "GET", `/schedule?from=${day}&to=${day}`)).json()[0].user_name).toBe("Анна Новая");
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: before.rate, amount: before.amount });
    expect((await call(a, "PATCH", "/me/name", { name: "Другой", version: 1 })).statusCode).toBe(409);
    expect((await call(a, "PATCH", "/me/name", { name: "   ", version: 2 })).statusCode).toBe(422);
  });
  async function edit(index: number, client: Client, extra: Record<string, unknown> = {}) {
    const record = (await db.query("SELECT name,phone,rate::text,pay_type,active,version FROM users WHERE id=$1", [ids[index]]))[0];
    return call(client, "PATCH", `/employees/${ids[index]}`, { ...record, reason: "Обновление данных для входа", ...extra });
  }
  async function signIn(phone: string, password: string) {
    return app.inject({ method: "POST", url: "/api/auth/login", payload: { phone, password } });
  }
  it("rotates admin credentials and revokes every copied old session", async () => {
    const otherSession = await login(0);
    const stolen = { ...admin };
    const result = await edit(0, admin, { phone: "+375299999901", password: "OwnNewPassword!2026", current_password: "TestPassword!2026" });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ phone: "+375299999901", must_change_password: false });
    expect((await call(admin, "GET", "/auth/me")).statusCode).toBe(200);
    expect(admin.cookie).not.toBe(stolen.cookie);
    expect((await call(stolen, "GET", "/auth/me")).statusCode).toBe(401);
    expect((await call(otherSession, "GET", "/auth/me")).statusCode).toBe(401);
    expect((await signIn("+375290000000", "TestPassword!2026")).statusCode).toBe(401);
    expect((await signIn("+375299999901", "TestPassword!2026")).statusCode).toBe(401);
    expect((await signIn("+375299999901", "OwnNewPassword!2026")).statusCode).toBe(200);
  });
  it("lets an admin reset employee credentials and rejects a barista reset", async () => {
    expect((await edit(1, a, { password: "SpoofedPassword!2026" })).statusCode).toBe(403);
    const result = await edit(1, admin, { phone: "+375299999902", password: "ResetEmployee!2026", current_password: "TestPassword!2026" });
    expect(result.statusCode, result.body).toBe(200);
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(401);
    const session = await signIn("+375299999902", "ResetEmployee!2026");
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json().user.must_change_password).toBe(false);
    const resetClient = { cookie: session.headers["set-cookie"]!.toString().split(";")[0], csrf: session.json().csrf };
    expect((await call(resetClient, "GET", "/schedule")).statusCode).toBe(200);
    const logs = JSON.stringify(await db.query("SELECT before_value,after_value FROM audit_logs"));
    expect(logs).not.toContain("ResetEmployee!2026");
    expect(logs).not.toContain("password_hash");
  });
  it("accepts four-character passwords for creation, reset and voluntary changes without a first-login gate", async () => {
    const created = await call(admin, "POST", "/employees", { name: "Первый вход", phone: "+375299999905", password: "1234", rate: "9.00" });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().must_change_password).toBe(false);
    const session = await signIn("+375299999905", "1234");
    expect(session.statusCode, session.body).toBe(200);
    const employee = { cookie: session.headers["set-cookie"]!.toString().split(";")[0], csrf: session.json().csrf };
    expect((await call(employee, "GET", "/schedule")).statusCode).toBe(200);
    // Legacy flags cannot block access, including sessions created by older builds.
    await db.query("UPDATE users SET must_change_password=true WHERE id=$1", [created.json().id]);
    expect((await call(employee, "GET", "/auth/me")).json().user.must_change_password).toBe(false);
    expect((await call(employee, "GET", "/team")).statusCode).toBe(200);
    expect((await call(employee, "POST", "/auth/password", { current: "1234", password: "5678" })).statusCode).toBe(200);
    expect((await signIn("+375299999905", "1234")).statusCode).toBe(401);
    expect((await signIn("+375299999905", "5678")).statusCode).toBe(200);
    expect((await edit(1, admin, { password: "4321", current_password: "TestPassword!2026" })).statusCode).toBe(200);
    const reset = await signIn("+375290000001", "4321");
    expect(reset.statusCode, reset.body).toBe(200);
    expect(reset.json().user.must_change_password).toBe(false);
    expect((await call(admin, "POST", "/employees", { name: "Короткий", phone: "+375299999906", password: "123" })).statusCode).toBe(422);
    expect((await call(admin, "POST", "/employees", { name: "Пробелы", phone: "+375299999907", password: "    " })).statusCode).toBe(422);
  });
  it("stores an avatar on the server and exposes it in the team and all calendar views", async () => {
    const id = await shift();
    const png = await sharp({ create: { width: 48, height: 80, channels: 3, background: "#e10600" } }).png().toBuffer();
    const result = await call(a, "PUT", "/me/avatar", { image: `data:image/png;base64,${png.toString("base64")}`, user_id: ids[2] });
    expect(result.statusCode, result.body).toBe(200);
    const avatar = result.json().avatar_url;
    expect(avatar).toMatch(/^data:image\/webp;base64,/);
    const metadata = await sharp(Buffer.from(avatar.split(",")[1], "base64")).metadata();
    expect(metadata).toMatchObject({ width: 256, height: 256, format: "webp" });
    expect((await db.query("SELECT avatar_url FROM users WHERE id=$1", [ids[2]]))[0].avatar_url).toBeNull();
    expect((await call(b, "GET", "/team")).json().find((u: any) => u.id === ids[1]).avatar_url).toBe(avatar);
    expect((await call(b, "GET", `/schedule?from=${day}&to=${day}`)).json()[0]).not.toHaveProperty("user_avatar_url");
    expect((await call(a, "GET", `/shifts/${id}`)).json()).not.toHaveProperty("user_avatar_url");
    const logs = JSON.stringify(await db.query("SELECT before_value,after_value FROM audit_logs"));
    expect(logs).not.toContain(avatar);
    expect((await call(a, "PUT", "/me/avatar", { image: null })).json().avatar_url).toBeNull();
    expect((await call(b, "GET", "/team")).json().find((u: any) => u.id === ids[1]).avatar_url).toBeNull();
  });
  it("rejects unsafe, corrupt and oversized avatar payloads", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>').toString("base64");
    for (const image of ["https://example.com/avatar.png", "data:image/png;base64,bm90IGFuIGltYWdl", `data:image/png;base64,${svg}`]) {
      expect((await call(a, "PUT", "/me/avatar", { image })).statusCode).toBe(422);
    }
    expect((await call(a, "PUT", "/me/avatar", { image: "A".repeat(410000) })).statusCode).toBe(413);
    expect((await db.query("SELECT avatar_url FROM users WHERE id=$1", [ids[1]]))[0].avatar_url).toBeNull();
  });
});

describe("Security regressions", () => {
  async function edit(index: number, extra: Record<string, unknown> = {}) {
    const record = (await db.query("SELECT name,phone,rate::text,pay_type,active,version FROM users WHERE id=$1", [ids[index]]))[0];
    return call(admin, "PATCH", `/employees/${ids[index]}`, { ...record, reason: "Проверка защиты доступа", ...extra });
  }
  it("requires the current password for credential changes and cannot reset another administrator", async () => {
    expect((await edit(0, { password: "DifferentPassword!2026" })).json().code).toBe("REAUTH_REQUIRED");
    expect((await edit(0, { password: "DifferentPassword!2026", current_password: "wrong" })).json().code).toBe("REAUTH_FAILED");
    await db.query("UPDATE users SET role='admin' WHERE id=$1", [ids[2]]);
    expect((await edit(2, { password: "DifferentPassword!2026", current_password: "TestPassword!2026" })).json().code).toBe("ADMIN_CREDENTIALS_FORBIDDEN");
    expect((await edit(2, { phone: "+375299999777", current_password: "TestPassword!2026" })).statusCode).toBe(403);
    expect((await call(admin, "POST", "/employees", { name: "Второй админ", phone: "+375299999778", role: "admin", password: "DifferentPassword!2026" })).json().code).toBe("REAUTH_REQUIRED");
  });
  it("limits an account across changing client IPs and retains the block after an API restart", async () => {
    for (let i = 0; i < 8; i++) {
      const response = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: `192.0.2.${i + 1}`, headers: { "x-forwarded-for": `203.0.113.${i + 1}` }, payload: { phone: "+375290000001", password: "wrong" } });
      expect(response.statusCode).toBe(401);
    }
    const restarted = await createApp(db);
    try {
      const response = await restarted.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "192.0.2.99", payload: { phone: "+375290000001", password: "TestPassword!2026" } });
      expect(response.statusCode).toBe(429);
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    } finally { await restarted.close(); }
  });
  it("ignores spoofed forwarded IPs by default", async () => {
    for (let i = 0; i < 21; i++) {
      const response = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "192.0.2.200", headers: { "x-forwarded-for": `203.0.113.${i + 1}` }, payload: { phone: `+37529999${String(i).padStart(4, "0")}`, password: "wrong" } });
      expect(response.statusCode).toBe(i < 20 ? 401 : 429);
    }
  });
  it("bounds expensive avatar and password work per account", async () => {
    for (let i = 0; i < 4; i++) expect((await call(a, "PUT", "/me/avatar", { image: "data:image/png;base64,bm90YW5pbWFnZQ==" })).statusCode).toBe(i < 3 ? 422 : 429);
    for (let i = 0; i < 6; i++) expect((await call(b, "POST", "/auth/password", { current: "wrong", password: "NewPassword!2026" })).statusCode).toBe(i < 5 ? 403 : 429);
  });
  it("finishes concurrent account creation and login without holding CPU slots while waiting for the database", async () => {
    const create = call(admin, "POST", "/employees", { name: "Параллельный вход", phone: "+375299999770", password: "ConcurrentPassword!2026" });
    const logins = [1, 2, 3].map((index) => login(index));
    expect((await create).statusCode).toBe(200);
    await Promise.all(logins);
    expect((await app.inject("/api/health")).statusCode).toBe(200);
  });
  it("revokes all push devices and stolen cookies on a password change", async () => {
    const other = await login(1), stolen = { ...a };
    for (const [client, token] of [[a, "x".repeat(40)], [other, "y".repeat(40)]] as const) {
      expect((await call(client, "POST", "/me/push-devices", { token })).statusCode).toBe(200);
    }
    expect((await call(a, "POST", "/auth/password", { current: "TestPassword!2026", password: "ChangedPassword!2026" })).statusCode).toBe(200);
    expect((await call(a, "GET", "/auth/me")).statusCode).toBe(200);
    expect((await call(stolen, "GET", "/auth/me")).statusCode).toBe(401);
    expect((await call(other, "GET", "/auth/me")).statusCode).toBe(401);
    expect(await db.query("SELECT * FROM push_devices WHERE user_id=$1", [ids[1]])).toHaveLength(0);
  });
  it("does not deliver queued push to an expired session", async () => {
    await call(a, "POST", "/me/push-devices", { token: "expired-device-token".repeat(2) });
    await call(admin, "POST", "/admin/notifications", { title: "Конфиденциально", body: "Текст только для действующей сессии", user_id: ids[1] });
    expect(await db.query("SELECT * FROM deliveries")).toHaveLength(1);
    await db.query("UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [ids[1]]);
    const sent: unknown[] = [];
    await tick(db, { settings: async () => ({ ready: true }) as PushSettings, send: async (message) => { sent.push(message); return "fake"; } });
    expect(sent).toEqual([]);
    expect(await db.query("SELECT * FROM push_devices")).toHaveLength(0);
    expect(await db.query("SELECT * FROM deliveries")).toHaveLength(0);
  });
});

describe("Personal adjustments and exchange notifications", () => {
  it("keeps a future personal bonus with its beneficiary and blocks every owner-transfer path", async () => {
    const id = await shift(), listing = await list(id), before = await quote(listing);
    expect((await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 0, amount: "50.00", reason: "Премия Анне" })).statusCode).toBe(200);
    expect((await db.query("SELECT status FROM exchange_listings WHERE id=$1", [listing]))[0].status).toBe("closed");
    expect((await call(a, "POST", `/shifts/${id}/exchange`)).json().code).toBe("ADJUSTED_OWNER");
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: before.version }, uid())).statusCode).toBe(409);
    const saved = (await call(admin, "GET", `/shifts/${id}`)).json();
    expect((await call(admin, "PATCH", `/shifts/${id}`, { date: day, start_time: saved.start_time, end_time: saved.end_time, type_id: typeId, user_id: ids[2], version: saved.version, reason: "Переназначить смену" })).json().code).toBe("ADJUSTED_OWNER");
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("78.00");
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()).toEqual([]);
  });
  it("blocks rollback after the recipient receives a correction", async () => {
    const id = await shift(), listing = await list(id), q = await quote(listing);
    await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid());
    await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "5.00", reason: "Доплата Максиму" });
    const response = await call(admin, "POST", `/exchange/${listing}/rollback`, { reason: "Откат назначения" });
    expect(response.json().code).toBe("ADJUSTED_OWNER");
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("45.00");
  });
  it("credits already-transferred legacy money to the original employee, never to the current owner", async () => {
    const id = await shift();
    await db.query("INSERT INTO adjustments(id,shift_id,user_id,amount,reason,created_by) VALUES($1,$2,$3,50,'Старая премия',$4)", [uid(), id, ids[1], ids[0]]);
    await db.query("UPDATE shifts SET user_id=$1,rate=16 WHERE id=$2", [ids[2], id]);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("50.00");
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("32.00");
    expect((await call(a, "GET", `/adjustments?shift_id=${id}`)).json()).toHaveLength(1);
    expect((await call(b, "GET", `/adjustments?shift_id=${id}`)).json()).toHaveLength(0);
    expect((await call(b, "GET", `/shifts/${id}`)).json().amount).toBe("32.00");
  });
  it("requires explicit reconciliation when the old hourly rate is unknown", async () => {
    const id = await shift(ids[2]), correction = uid();
    await db.query("UPDATE users SET rate=NULL WHERE id=$1", [ids[1]]);
    await db.query("INSERT INTO adjustments(id,shift_id,user_id,minutes,reason,created_by) VALUES($1,$2,$3,30,'Старые часы',$4)", [correction, id, ids[1], ids[0]]);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json().code).toBe("ADJUSTMENT_REVIEW_REQUIRED");
    expect((await call(a, "PATCH", `/adjustments/${correction}/credit`, { amount: "7.00", reason: "Проверенная ставка 14 Br" })).statusCode).toBe(403);
    expect((await call(admin, "PATCH", `/adjustments/${correction}/credit`, { amount: "7.00", reason: "Проверенная ставка 14 Br" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("7.00");
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("32.00");
  });
  it("suppresses self notices, deduplicates republishing, and limits publication bursts", async () => {
    const id = await shift(), listing = await list(id);
    expect((await db.query("SELECT * FROM notifications WHERE user_id=$1 AND title='Новая смена на бирже'", [ids[1]]))).toHaveLength(0);
    await call(a, "POST", `/exchange/${listing}/withdraw`);
    expect((await call(a, "POST", `/shifts/${id}/exchange`)).statusCode).toBe(429);
    await db.query("UPDATE exchange_listings SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [listing]);
    const again = await list(id);
    expect((await db.query("SELECT * FROM notifications WHERE user_id=$1 AND title='Новая смена на бирже'", [ids[2]]))).toHaveLength(1);
    await call(a, "POST", `/exchange/${again}/withdraw`);
    for (let i = 1; i <= 4; i++) {
      const nextDay = new Date(Date.parse(day) + i * 86400000).toISOString().slice(0, 10), next = await shift(ids[1], { date: nextDay });
      expect((await call(a, "POST", `/shifts/${next}/exchange`)).statusCode).toBe(i < 4 ? 200 : 429);
    }
  });
  it("sends a removal message to the old owner when an admin reassigns a shift", async () => {
    const id = await shift(), saved = (await call(admin, "GET", `/shifts/${id}`)).json();
    await db.query("DELETE FROM deliveries");
    await db.query("DELETE FROM notifications");
    expect((await call(admin, "PATCH", `/shifts/${id}`, { date: day, start_time: saved.start_time, end_time: saved.end_time, type_id: typeId, user_id: ids[2], version: saved.version, reason: "Переназначение" })).statusCode).toBe(200);
    const notices = await db.query("SELECT user_id,title FROM notifications ORDER BY user_id");
    expect(notices).toContainEqual({ user_id: ids[1], title: "Смена снята с вашего графика" });
    expect(notices).toContainEqual({ user_id: ids[2], title: "Вам назначена смена" });
    expect(notices.some((row) => row.title === "Ваша смена изменена")).toBe(false);
  });
  it("uses the Minsk day for requests without an explicit period after midnight", async () => {
    const id = await shift();
    clock = new Date(`${day}T00:30:00+03:00`);
    expect((await call(admin, "GET", "/schedule")).json().map((row: any) => row.id)).toContain(id);
    expect((await call(a, "GET", "/me/payroll")).json()[0].date).toBe(day);
  });
});

describe("Calendar and pay", () => {
  it("assigns multiple dates and special rates atomically with idempotent retries", async () => {
    const nextDay = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
    const assignment = { user_id: ids[1], type_id: typeId, type_version: 1 };
    const body = { date: day, assignments: [{ ...assignment, rate_override: "20.00" }, { ...assignment, date: nextDay }] }, key = uid();
    const response = await call(admin, "POST", "/shifts/batch", body, key);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().count).toBe(2);
    const schedule = (await call(admin, "GET", `/schedule?from=${day}&to=${nextDay}`)).json();
    expect(schedule).toEqual([
      expect.objectContaining({ date: day, rate: "20.00", rate_override: true, amount: "40.00" }),
      expect.objectContaining({ date: nextDay, rate: "14.00", rate_override: false, amount: "28.00" }),
    ]);
    expect((await call(admin, "POST", "/shifts/batch", body, key)).json()).toEqual(response.json());
    expect(await db.query("SELECT id FROM shifts")).toHaveLength(2);
  });
  it("rolls back every date when a later assignment overlaps", async () => {
    const nextDay = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
    await shift(ids[2], { date: nextDay });
    const notices = await db.query("SELECT * FROM notifications"), audits = await db.query("SELECT * FROM audit_logs"), events = await db.query("SELECT * FROM events");
    const assignment = { type_id: typeId, type_version: 1 };
    const response = await call(admin, "POST", "/shifts/batch", { date: day, assignments: [{ ...assignment, user_id: ids[1], rate_override: "25.00" }, { ...assignment, user_id: ids[2], date: nextDay }] }, uid());
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("BATCH_SHIFT_OVERLAP");
    expect((await db.query("SELECT date::text FROM shifts"))).toEqual([{ date: nextDay }]);
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(notices.length);
    expect(await db.query("SELECT * FROM audit_logs")).toHaveLength(audits.length);
    expect(await db.query("SELECT * FROM events")).toHaveLength(events.length);
    expect(await db.query("SELECT * FROM idempotency")).toHaveLength(0);
  });
  it("assigns a group using server-side type hours and each employee rate, with idempotent retries", async () => {
    const morning = (await call(admin, "POST", "/shift-types", { name: "Утро", start_time: "08:00", end_time: "15:00", pay_type: "hourly" })).json().id;
    const payload = { date: day, assignments: [{ user_id: ids[1], type_id: typeId, type_version: 1, start_time: "00:01" }, { user_id: ids[2], type_id: morning, type_version: 1 }], status: "confirmed" };
    const key = uid(), response = await call(admin, "POST", "/shifts/batch", payload, key);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().count).toBe(2);
    const schedule = (await call(admin, "GET", `/schedule?from=${day}&to=${day}`)).json();
    expect(schedule.find((item: any) => item.user_id === ids[1])).toMatchObject({ start_time: "20:00", end_time: "22:00", rate: "14.00", amount: "28.00" });
    expect(schedule.find((item: any) => item.user_id === ids[2])).toMatchObject({ start_time: "08:00", end_time: "15:00", rate: "16.00", amount: "112.00" });
    expect((await call(admin, "POST", "/shifts/batch", payload, key)).json()).toEqual(response.json());
    expect(await db.query("SELECT * FROM shifts")).toHaveLength(2);
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(2);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, comment: "Другой запрос" }, key)).json().code).toBe("IDEMPOTENCY_MISMATCH");
  });
  it("rolls back the whole group, its audit and notifications when any employee overlaps", async () => {
    await shift(ids[2]);
    const notices = (await db.query("SELECT * FROM notifications")).length, audits = (await db.query("SELECT * FROM audit_logs")).length;
    const response = await call(admin, "POST", "/shifts/batch", { date: day, assignments: [ids[1], ids[2]].map((user_id) => ({ user_id, type_id: typeId, type_version: 1 })) }, uid());
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "BATCH_SHIFT_OVERLAP" });
    expect(response.json().message).toContain("Максим");
    expect(await db.query("SELECT * FROM shifts")).toHaveLength(1);
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(notices);
    expect(await db.query("SELECT * FROM audit_logs")).toHaveLength(audits);
    expect(await db.query("SELECT * FROM idempotency")).toHaveLength(0);
  });
  it("rejects stale types, inactive employees, missing keys and oversized groups", async () => {
    const payload = { date: day, assignments: [{ user_id: ids[1], type_id: typeId, type_version: 1 }] };
    expect((await call(a, "POST", "/shifts/batch", payload, uid())).statusCode).toBe(403);
    expect((await call(admin, "POST", "/shifts/batch", payload)).statusCode).toBe(422);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, date: "2026-02-30" }, uid())).statusCode).toBe(422);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, assignments: Array(51).fill(payload.assignments[0]) }, uid())).statusCode).toBe(422);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, assignments: [{ ...payload.assignments[0], date: "2026-02-30" }] }, uid())).statusCode).toBe(422);
    const distant = new Date(Date.parse(day) + 94 * 86400000).toISOString().slice(0, 10);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, assignments: [payload.assignments[0], { ...payload.assignments[0], date: distant }] }, uid())).json().code).toBe("INVALID_PERIOD");
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, assignments: [payload.assignments[0], { ...payload.assignments[0], user_id: ids[2], rate_override: "-5" }] }, uid())).statusCode).toBe(422);
    await db.query("UPDATE shift_types SET version=2 WHERE id=$1", [typeId]);
    expect((await call(admin, "POST", "/shifts/batch", payload, uid())).json().code).toBe("STALE_VERSION");
    await db.query("UPDATE users SET active=false WHERE id=$1", [ids[1]]);
    expect((await call(admin, "POST", "/shifts/batch", { ...payload, assignments: [{ ...payload.assignments[0], type_version: 2 }] }, uid())).json().code).toBe("INACTIVE_USER");
    expect(await db.query("SELECT * FROM shifts")).toHaveLength(0);
  });
  it("allows two nonoverlapping types for the same employee but rejects duplicates atomically", async () => {
    const item = { user_id: ids[1], type_id: typeId, type_version: 1 };
    expect((await call(admin, "POST", "/shifts/batch", { date: day, assignments: [item, item] }, uid())).json().code).toBe("BATCH_SHIFT_OVERLAP");
    expect(await db.query("SELECT * FROM shifts")).toHaveLength(0);
    const morning = (await call(admin, "POST", "/shift-types", { name: "Утро", start_time: "08:00", end_time: "15:00", pay_type: "hourly" })).json().id;
    const result = await call(admin, "POST", "/shifts/batch", { date: day, assignments: [item, { ...item, type_id: morning }] }, uid());
    expect(result.statusCode, result.body).toBe(200);
    expect(await db.query("SELECT * FROM shifts")).toHaveLength(2);
  });
  it("rejects overnight shifts, invalid dates and overlap; allows adjacent shifts", async () => {
    for (const extra of [
      { start_time: "22:00", end_time: "02:00" },
      { date: "2026-02-30" },
      { start_time: "20:00", end_time: "20:00" },
    ]) {
      const r = await call(admin, "POST", "/shifts", {
        date: day,
        start_time: "20:00",
        end_time: "22:00",
        type_id: typeId,
        user_id: ids[1],
        ...extra,
      });
      expect(r.statusCode).toBe(422);
    }
    await shift();
    expect(
      (
        await call(admin, "POST", "/shifts", {
          date: day,
          start_time: "21:00",
          end_time: "23:00",
          type_id: typeId,
          user_id: ids[1],
        })
      ).statusCode,
    ).toBe(409);
    await shift(ids[1], { start_time: "18:00", end_time: "20:00" });
  });
  it("calculates decimal hours without breaks and money with cent precision", () => {
    expect(amount(540, "12.00", "hourly")).toBe("108.00");
    expect(amount(525, "12.00", "hourly")).toBe("105.00");
    expect(amount(525, "85.00", "shift")).toBe("85.00");
    expect(amount(1, "0.30", "hourly")).toBe("0.01");
  });
  it("separates future plan from worked totals and sums multiple shifts", async () => {
    const yesterday = new Date(Date.parse(localDate()) - 86400000)
      .toISOString()
      .slice(0, 10);
    await shift(ids[1], {
      date: yesterday,
      start_time: "08:30",
      end_time: "17:15",
    });
    await shift(ids[1], {
      date: yesterday,
      start_time: "18:00",
      end_time: "19:00",
    });
    await shift();
    const past = (
      await call(a, "GET", `/me/payroll?from=${yesterday}&to=${yesterday}`)
    ).json()[0];
    expect(past.minutes).toBe(585);
    expect(past.amount).toBe("136.50");
    const planned = (
      await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)
    ).json()[0];
    expect(planned.minutes).toBe(0);
    expect(planned.planned_amount).toBe("28.00");
  });
  it("requires adjustment reason and recalculates hourly amount", async () => {
    const id = await shift();
    expect(
      (
        await call(admin, "POST", `/shifts/${id}/adjustments`, {
          minutes: 30,
          amount: "5.00",
          reason: "",
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(admin, "POST", `/shifts/${id}/adjustments`, {
          minutes: 30,
          amount: "5.00",
          reason: "Дополнительная работа",
        })
      ).statusCode,
    ).toBe(200);
    const row = (await call(a, "GET", `/shifts/${id}`)).json();
    expect(row.amount).toBe("40.00");
    expect(row.adjustment_minutes).toBe(30);
  });
  it("preserves saved pay when type rate or model changes", async () => {
    const id = await shift();
    await db.query(
      "UPDATE shift_types SET rate=100,pay_type='shift',version=version+1 WHERE id=$1",
      [typeId],
    );
    const s = (await call(admin, "GET", `/shifts/${id}`)).json();
    expect(
      (
        await call(admin, "PATCH", `/shifts/${id}`, {
          date: day,
          start_time: s.start_time,
          end_time: s.end_time,
          type_id: typeId,
          user_id: ids[1],
          status: "confirmed",
          version: s.version,
          reason: "Текст обновлён",
        })
      ).statusCode,
    ).toBe(200);
    const result = (await call(a, "GET", `/shifts/${id}`)).json();
    expect(result.rate).toBe("14.00");
    expect(result.pay_type).toBe("hourly");
  });
});
describe("Atomic exchange", () => {
  it("allows taking only from 10:00 inclusive until 19:00 Minsk, including future-day shifts", async () => {
    const id = await shift(), listing = await list(id), q = await quote(listing);
    for (const localTime of ["00:00:00", "09:59:59", "19:00:00", "23:59:59"]) {
      // The listing remains in the future so its own deadline does not mask
      // the daily trading-hours rule.
      clock = new Date(`${new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10)}T${localTime}+03:00`);
      expect((await call(b, "GET", `/exchange/${listing}/quote`)).statusCode).toBe(200);
      const response = await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid());
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("EXCHANGE_HOURS");
    }
    clock = new Date(`${day}T07:00:00Z`); // 10:00 Minsk, not the execution host's zone.
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).statusCode).toBe(200);
  });
  it("allows 18:59:59 and permits an idempotent retry after closing without another transfer", async () => {
    const id = await shift(), listing = await list(id), q = await quote(listing), key = uid();
    clock = new Date(`${day}T18:59:59+03:00`);
    const response = await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, key);
    expect(response.statusCode).toBe(200);
    clock = new Date(`${day}T19:00:00+03:00`);
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, key)).json()).toEqual(response.json());
    expect(await db.query("SELECT * FROM audit_logs WHERE action='Смена забрана с биржи'")).toHaveLength(1);
  });
  it("accepts Android's empty form POST for listing and withdrawing a shift", async () => {
    const id = await shift();
    const post = (path: string, client = a, payload = "") => app.inject({
      method: "POST",
      url: `/api${path}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: client.cookie,
        "x-csrf-token": client.csrf,
      },
      payload,
    });
    const listed = await post(`/shifts/${id}/exchange`);
    expect(listed.statusCode, listed.body).toBe(200);
    const withdrawn = await post(`/exchange/${listed.json().id}/withdraw`);
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json().exchange_id).toBeNull();
    expect((await post(`/shifts/${id}/exchange`, b)).statusCode).toBe(403);
    expect((await post(`/shifts/${id}/exchange`, { ...a, csrf: "wrong" })).statusCode).toBe(403);
    expect((await post(`/shifts/${id}/exchange`, a, "unexpected=value")).statusCode).toBe(415);
  });
  it("transfers immediately, recalculates recipient rate, prevents repeat listing and deduplicates retry", async () => {
    const id = await shift(),
      l = await list(id),
      q = await quote(l),
      key = uid();
    expect(q.rate).toBe("16.00");
    const r = await call(
      b,
      "POST",
      `/exchange/${l}/take`,
      { version: q.version },
      key,
    );
    expect(r.statusCode, r.body).toBe(200);
    expect(
      (
        await call(
          b,
          "POST",
          `/exchange/${l}/take`,
          { version: q.version },
          key,
        )
      ).json(),
    ).toEqual(r.json());
    const s = (await call(b, "GET", `/shifts/${id}`)).json();
    expect(s.user_id).toBe(ids[2]);
    expect(s.amount).toBe("32.00");
    expect((await call(b, "POST", `/shifts/${id}/exchange`)).statusCode).toBe(
      409,
    );
    expect(
      (
        await db.query(
          "SELECT count(*)::integer AS n FROM audit_logs WHERE action='Смена забрана с биржи'",
        )
      )[0].n,
    ).toBe(1);
  });
  it("only one of two simultaneous takers wins", async () => {
    const id = await shift(),
      l = await list(id),
      qb = await quote(l, b),
      qc = await quote(l, c);
    const results = await Promise.all([
      call(b, "POST", `/exchange/${l}/take`, { version: qb.version }, uid()),
      call(c, "POST", `/exchange/${l}/take`, { version: qc.version }, uid()),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 409)!.json().code).toBe(
      "EXCHANGE_ALREADY_TAKEN",
    );
  });
  it("prevents a taker from receiving overlapping shifts even across two listings", async () => {
    const s1 = await shift(ids[1]),
      s2 = await shift(ids[3]);
    const l1 = await list(s1, a),
      l2 = await list(s2, c),
      q1 = await quote(l1, b),
      q2 = await quote(l2, b);
    const results = await Promise.all([
      call(b, "POST", `/exchange/${l1}/take`, { version: q1.version }, uid()),
      call(b, "POST", `/exchange/${l2}/take`, { version: q2.version }, uid()),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 409)!.json().code).toBe(
      "SHIFT_OVERLAP",
    );
  });
  it("uses the shift day deadline, rejecting exactly 19:00 and exactly start", async () => {
    const id = await shift(),
      l = await list(id),
      q = await quote(l);
    clock = new Date(`${day}T18:59:59+03:00`);
    expect((await call(b, "GET", `/exchange/${l}/quote`)).statusCode).toBe(200);
    clock = new Date(`${day}T19:00:00+03:00`);
    const late = await call(
      b,
      "POST",
      `/exchange/${l}/take`,
      { version: q.version },
      uid(),
    );
    expect(late.json().code).toBe("LISTING_CLOSED");
    const early = await shift(ids[3], {
      start_time: "11:00",
      end_time: "13:00",
    });
    clock = new Date(`${day}T11:00:00+03:00`);
    expect(
      (await call(c, "POST", `/shifts/${early}/exchange`)).json().code,
    ).toBe("SHIFT_STARTED");
  });
  it("rejects stale pay quote after individual rate changes", async () => {
    const id = await shift(),
      l = await list(id),
      q = await quote(l);
    await db.query("UPDATE users SET rate=25,version=version+1 WHERE id=$1", [
      ids[2],
    ]);
    expect(
      (
        await call(
          b,
          "POST",
          `/exchange/${l}/take`,
          { version: q.version },
          uid(),
        )
      ).json().code,
    ).toBe("QUOTE_CHANGED");
  });
  it("requires owner, rejects self-take and supports audited rollback", async () => {
    const id = await shift();
    expect((await call(b, "POST", `/shifts/${id}/exchange`)).statusCode).toBe(
      403,
    );
    const l = await list(id),
      qOwn = await quote(l, a);
    expect(
      (
        await call(
          a,
          "POST",
          `/exchange/${l}/take`,
          { version: qOwn.version },
          uid(),
        )
      ).json().code,
    ).toBe("OWN_SHIFT");
    const q = await quote(l);
    await call(b, "POST", `/exchange/${l}/take`, { version: q.version }, uid());
    expect(
      (
        await call(admin, "POST", `/exchange/${l}/rollback`, {
          reason: "Ошибка при выборе смены",
        })
      ).statusCode,
    ).toBe(200);
    const s = (await call(a, "GET", `/shifts/${id}`)).json();
    expect(s.user_id).toBe(ids[1]);
    expect(s.rate).toBe("14.00");
    expect(s.exchanged).toBe(true);
  });
  it("type disabling closes listings without rewriting shifts", async () => {
    const id = await shift(),
      l = await list(id);
    expect(
      (
        await call(admin, "PATCH", `/shift-types/${typeId}`, {
          name: "Закрытие",
          start_time: "20:00",
          end_time: "22:00",
          pay_type: "hourly",
          rate: "30.00",
          allow_exchange: false,
          active: true,
          version: 1,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await db.query("SELECT status FROM exchange_listings WHERE id=$1", [l])
      )[0].status,
    ).toBe("closed");
    expect((await call(a, "GET", `/shifts/${id}`)).json().rate).toBe("14.00");
  });
});
describe("Individual hourly rates", () => {
  it("immediately pays 400 for 40 worked hours at the current rate of 10 despite old shifts saved at 9", async () => {
    const dates: string[] = [], shifts: string[] = [];
    await db.query("UPDATE users SET rate=9 WHERE id=$1", [ids[1]]);
    for (let n = 5; n >= 1; n--) {
      const date = new Date(Date.parse(day) - n * 86400000).toISOString().slice(0, 10);
      dates.push(date);
      shifts.push(await shift(ids[1], { date, start_time: "08:00", end_time: "16:00", status: "closed" }));
    }
    // This is existing production data: the profile already changed before
    // deployment, so no rate-edit request will trigger a snapshot rewrite.
    await db.query("UPDATE users SET rate=10 WHERE id=$1", [ids[1]]);
    for (const path of ["/me/payroll", `/payroll?user_id=${ids[1]}`]) {
      const response = await call(path.startsWith("/me/") ? a : admin, "GET", `${path}${path.includes("?") ? "&" : "?"}from=${dates[0]}&to=${dates[4]}`);
      expect(response.statusCode, response.body).toBe(200);
      const rows = response.json();
      expect(rows.reduce((sum: number, row: any) => sum + row.minutes, 0)).toBe(2400);
      expect(rows.reduce((sum: number, row: any) => sum + Number(row.amount), 0)).toBe(400);
    }
    for (const id of shifts)
      expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "10.00", amount: "80.00" });
    expect((await call(a, "GET", `/me/shifts?from=${dates[0]}&to=${dates[4]}`)).json().map((s: any) => s.amount)).toEqual(Array(5).fill("80.00"));
    await db.query("UPDATE users SET rate=8 WHERE id=$1", [ids[1]]);
    const reduced = (await call(a, "GET", `/me/payroll?from=${dates[0]}&to=${dates[4]}`)).json();
    expect(reduced.reduce((sum: number, row: any) => sum + Number(row.amount), 0)).toBe(320);
  });
  it("creates hourly types without a type rate and calculates pay only from the employee rate", async () => {
    const result = await call(admin, "POST", "/shift-types", { name: "Без ставки типа", start_time: "20:00", end_time: "22:00" });
    expect(result.statusCode, result.body).toBe(200);
    const newType = result.json().id;
    expect((await db.query("SELECT pay_type,rate::text FROM shift_types WHERE id=$1", [newType]))[0]).toMatchObject({ pay_type: "hourly", rate: "0.00" });
    await db.query("UPDATE shift_types SET rate=999 WHERE id=$1", [newType]);
    const id = await shift(ids[1], { type_id: newType });
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "14.00", amount: "28.00" });
    await db.query("UPDATE users SET rate=NULL WHERE id=$1", [ids[2]]);
    const failed = await call(admin, "POST", "/shifts", { date: day, start_time: "20:00", end_time: "22:00", type_id: newType, user_id: ids[2] });
    expect(failed.statusCode).toBe(422);
    expect(failed.json().code).toBe("EMPLOYEE_RATE_REQUIRED");
    expect((await call(a, "GET", `/shifts/${id}`)).json().amount).toBe("28.00");
    expect((await call(admin, "POST", "/shift-types", { name: "Фиксированная", start_time: "08:00", end_time: "10:00", pay_type: "shift" })).json().code).toBe("FIXED_RATE_REQUIRED");
  });
  it("reprices ordinary past, ongoing, future and fixed shifts while preserving special shift rates", async () => {
    const offset = (n: number) =>
      new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
    const past = await shift(ids[1], { date: offset(-1) });
    const worked = await shift(ids[1], { date: offset(-2), status: "worked" });
    const closed = await shift(ids[1], { date: offset(-3), status: "closed" });
    const ongoing = await shift(ids[1], { start_time: "08:00", end_time: "12:00" });
    const future = await shift(),
      listing = await list(future);
    const manual = await shift(ids[1], {
      date: offset(1),
      rate_override: "27.00",
    });
    const fixedType = uid();
    await db.query(
      "INSERT INTO shift_types(id,name,start_time,end_time,pay_type,rate) VALUES($1,'Фиксированная','20:00','22:00','shift',80)",
      [fixedType],
    );
    const fixed = await shift(ids[1], { date: offset(2), type_id: fixedType });
    // Simulate a fixed payment saved before employee rates took precedence.
    await db.query("UPDATE shifts SET rate=80,pay_type='shift' WHERE id=$1", [fixed]);
    const cancelled = await shift(ids[1], { date: offset(3), status: "cancelled" });
    const foreign = await shift(ids[2]);
    const r = await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, {
      rate: "22.50",
      version: 1,
      reason: "Повышение квалификации",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().updated_shifts).toBe(6);
    for (const [id, rate] of [
      [past, "22.50"],
      [worked, "22.50"],
      [closed, "22.50"],
      [ongoing, "22.50"],
      [future, "22.50"],
      [manual, "27.00"],
      [fixed, "22.50"],
      [cancelled, "22.50"],
    ])
      expect((await call(a, "GET", `/shifts/${id}`)).json().rate).toBe(rate);
    expect((await call(b, "GET", `/shifts/${foreign}`)).json().rate).toBe("16.00");
    expect((await db.query("SELECT rate_override FROM shifts WHERE id=$1", [manual]))[0].rate_override).toBe(true);
    const payroll = (await call(a, "GET", `/me/payroll?from=${offset(-3)}&to=${offset(3)}`)).json();
    for (const row of payroll) {
      const rate = row.date === offset(1) ? 27 : 22.5;
      expect(Number(row.amount)).toBe(row.minutes / 60 * rate);
      expect(Number(row.planned_amount)).toBe(row.planned_minutes / 60 * rate);
    }
    expect(payroll.filter((row: any) => row.minutes > 0)).toHaveLength(3);
    expect(
      (
        await db.query("SELECT status FROM exchange_listings WHERE id=$1", [
          listing,
        ])
      )[0].status,
    ).toBe("closed");
    const created = await shift(ids[1], { date: offset(3), type_id: fixedType });
    expect((await call(a, "GET", `/shifts/${created}`)).json().amount).toBe(
      "45.00",
    );
    expect(
      (
        await db.query(
          "SELECT reason FROM audit_logs WHERE action='Почасовая ставка сотрудника изменена'",
        )
      )[0].reason,
    ).toBe("Повышение квалификации");
  });
  it("ignores the retired opt-out and denies barista changes, negative values and stale versions", async () => {
    const id = await shift(),
      body = {
        rate: "19.75",
        version: 1,
        apply_to_future: false,
        reason: "Изменение ставки",
      };
    expect(
      (await call(a, "PATCH", `/employees/${ids[1]}/hourly-rate`, body))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, {
          ...body,
          rate: "-1",
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, body))
        .statusCode,
    ).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json().rate).toBe("19.75");
    expect(
      (await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, body))
        .statusCode,
    ).toBe(409);
    const fresh = await shift(ids[1], {
      start_time: "17:00",
      end_time: "19:00",
    });
    expect((await call(a, "GET", `/shifts/${fresh}`)).json().rate).toBe(
      "19.75",
    );
  });
  it.each(["profile", "hourly"])("recalculates earned salary and corrected hours on raises and cuts through the %s editor", async (editor) => {
    const date = new Date(Date.parse(day) - 40 * 86400000).toISOString().slice(0, 10);
    const id = await shift(ids[1], { date, status: "closed" });
    expect((await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "5.00", reason: "Дополнительные часы и премия" })).statusCode).toBe(200);
    for (const [version, rate, expected] of [[1, "22.50", "61.25"], [2, "10.00", "30.00"]] as const) {
      const body = { rate, version, reason: "Пересчёт всей зарплаты", ...(editor === "profile" ? { name: "Анна", phone: "+375290000001", pay_type: "hourly", active: true, apply_to_future: false } : {}) };
      const result = await call(admin, "PATCH", `/employees/${ids[1]}${editor === "hourly" ? "/hourly-rate" : ""}`, body);
      expect(result.statusCode, result.body).toBe(200);
      expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate, amount: expected, adjustment_minutes: 30, adjustment_amount: "5.00" });
      const personal = (await call(a, "GET", `/me/payroll?from=${date}&to=${date}`)).json();
      expect(personal).toEqual([expect.objectContaining({ minutes: 150, amount: expected, planned_amount: "0" })]);
      expect((await call(admin, "GET", `/payroll?from=${date}&to=${date}&user_id=${ids[1]}`)).json()).toEqual(personal);
    }
  });
  it("reprices legacy personal minutes without changing another employee's shift or cash bonus", async () => {
    const id = await shift(ids[2]), correction = uid();
    await db.query("INSERT INTO adjustments(id,shift_id,user_id,minutes,amount,credit_amount,reason,created_by) VALUES($1,$2,$3,30,5,12,'Старые часы и премия',$4)", [correction, id, ids[1], ids[0]]);
    const result = await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, { rate: "22.50", version: 1, reason: "Пересчёт личных часов" });
    expect(result.statusCode, result.body).toBe(200);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0]).toMatchObject({ planned_minutes: 30, planned_amount: "16.25" });
    expect((await call(b, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "16.00", amount: "32.00", version: 1 });
    expect((await db.query("SELECT amount::text,credit_amount::text FROM adjustments WHERE id=$1", [correction]))[0]).toEqual({ amount: "5.00", credit_amount: "16.25" });
  });
  it("recalculates all existing shifts when switching the employee payment model", async () => {
    const date = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    const id = await shift(ids[1], { date, status: "worked" });
    const result = await call(admin, "PATCH", `/employees/${ids[1]}`, { name: "Анна", phone: "+375290000001", rate: "90.00", pay_type: "shift", active: true, version: 1, reason: "Оплата за смену" });
    expect(result.statusCode, result.body).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "90.00", pay_type: "shift", amount: "90.00" });
    expect((await call(a, "GET", `/me/payroll?from=${date}&to=${date}`)).json()[0].amount).toBe("90.00");
  });
});

describe("Special shift rates", () => {
  it("uses a shift's hourly rate in every pay view and its extra minutes without exposing colleagues' finances", async () => {
    const id = await shift(ids[1], { rate_override: "20.00" });
    await shift(ids[1], { start_time: "17:00", end_time: "19:00" });
    for (const client of [admin, a])
      expect((await call(client, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "20.00", pay_type: "hourly", rate_override: true, amount: "40.00" });
    expect((await call(admin, "GET", `/schedule?from=${day}&to=${day}`)).json().find((s: any) => s.id === id)).toMatchObject({ rate_override: true, amount: "40.00" });
    expect((await call(a, "GET", `/me/shifts?from=${day}&to=${day}`)).json().find((s: any) => s.id === id)).toMatchObject({ rate_override: true, amount: "40.00" });
    for (const path of [`/shifts/${id}`, `/schedule?from=${day}&to=${day}`]) {
      const response = (await call(b, "GET", path)).json(), row = Array.isArray(response) ? response.find((s: any) => s.id === id) : response;
      for (const property of ["rate", "pay_type", "rate_override", "amount"]) expect(row).not.toHaveProperty(property);
    }
    for (const [client, path] of [[a, "/me/payroll"], [admin, `/payroll?user_id=${ids[1]}`]] as const) {
      const rows = (await call(client, "GET", `${path}${path.includes("?") ? "&" : "?"}from=${day}&to=${day}`)).json();
      expect(rows).toEqual([expect.objectContaining({ planned_minutes: 240, planned_amount: "68.00" })]);
    }
    const date = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    const worked = await shift(ids[1], { date, status: "closed", rate_override: "20.00" });
    const adjustment = await call(admin, "POST", `/shifts/${worked}/adjustments`, { minutes: 30, amount: "5.00", reason: "Дополнительные часы" });
    expect(adjustment.statusCode, adjustment.body).toBe(200);
    expect((await call(a, "GET", `/shifts/${worked}`)).json()).toMatchObject({ rate: "20.00", amount: "55.00", adjustment_minutes: 30, adjustment_amount: "5.00" });
    expect((await call(a, "GET", `/adjustments?shift_id=${worked}`)).json()[0].credit_amount).toBe("15.00");
    expect((await call(a, "GET", `/me/payroll?from=${date}&to=${date}`)).json()).toEqual([expect.objectContaining({ minutes: 150, amount: "55.00" })]);
    expect((await call(admin, "GET", `/payroll?from=${date}&to=${date}&user_id=${ids[1]}`)).json()).toEqual((await call(a, "GET", `/me/payroll?from=${date}&to=${date}`)).json());
    // Negative adjustments must be checked against the effective special rate.
    expect((await call(admin, "POST", `/shifts/${worked}/adjustments`, { minutes: 0, amount: "-54.00", reason: "Уточнение начисления" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${worked}`)).json().amount).toBe("1.00");
  });
  it("preserves an omitted rate, allows an explicit reset, audits changes and validates permissions and versions", async () => {
    const id = await shift(ids[1], { rate_override: "25.00" });
    const body = { date: day, start_time: "20:00", end_time: "22:00", type_id: typeId, user_id: ids[1], status: "confirmed", version: 1 };
    expect((await call(a, "PATCH", `/shifts/${id}`, { ...body, rate_override: "100.00" })).statusCode).toBe(403);
    for (const rate_override of ["0", "-5", "20.123", "abc", false])
      expect((await call(admin, "PATCH", `/shifts/${id}`, { ...body, rate_override })).statusCode).toBe(422);
    expect((await call(admin, "PATCH", `/shifts/${id}`, { ...body, comment: "Другие поля" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "25.00", rate_override: true, amount: "50.00", version: 2 });
    expect((await call(admin, "PATCH", `/shifts/${id}`, { ...body, rate_override: "30.00" })).statusCode).toBe(409);
    expect((await call(admin, "PATCH", `/shifts/${id}`, { ...body, version: 2, rate_override: "30.00" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "30.00", rate_override: true, amount: "60.00" });
    const logs = await db.query("SELECT before_value,after_value FROM audit_logs WHERE entity_id=$1 AND action='Смена изменена' ORDER BY created_at", [id]);
    expect(logs.at(-1)).toMatchObject({ before_value: { rate: "25.00", rate_override: true }, after_value: { rate: "30.00", pay_type: "hourly", rate_override: true } });
    expect((await call(a, "GET", "/notifications")).json()[0].title).toBe("Ваша смена изменена");
    expect((await call(admin, "PATCH", `/shifts/${id}`, { ...body, version: 3, rate_override: null })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "14.00", rate_override: false, amount: "28.00" });
  });
  it.each(["profile", "hourly"])("keeps special pay and correction credits through the %s employee rate editor", async editor => {
    const date = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    const id = await shift(ids[1], { date, status: "closed", rate_override: "25.00" });
    await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "5.00", reason: "Дополнительная работа" });
    const body = { rate: "10.00", version: 1, reason: "Обновление общей ставки", ...(editor === "profile" ? { name: "Анна", phone: "+375290000001", pay_type: "shift", active: true } : {}) };
    expect((await call(admin, "PATCH", `/employees/${ids[1]}${editor === "hourly" ? "/hourly-rate" : ""}`, body)).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "25.00", pay_type: "hourly", rate_override: true, amount: "67.50", version: 2 });
    expect((await call(a, "GET", `/me/payroll?from=${date}&to=${date}`)).json()).toEqual([expect.objectContaining({ minutes: 150, amount: "67.50" })]);
    expect((await call(a, "GET", `/adjustments?shift_id=${id}`)).json()[0].credit_amount).toBe("17.50");
    expect(await db.query("SELECT id FROM audit_logs WHERE entity_id=$1 AND action='Ставка смены пересчитана'", [id])).toHaveLength(0);
  });
  it("retains the shift's special rate and payment model through quote, transfer and rollback", async () => {
    await db.query("UPDATE users SET rate=90,pay_type='shift' WHERE id=$1", [ids[2]]);
    const id = await shift(ids[1], { rate_override: "25.00" }), listing = await list(id), q = await quote(listing);
    expect(q).toMatchObject({ rate: "25.00", pay_type: "hourly", amount: "50.00" });
    expect((await call(b, "POST", `/exchange/${listing}/take`, { version: q.version }, uid())).statusCode).toBe(200);
    expect((await call(b, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "25.00", pay_type: "hourly", rate_override: true, amount: "50.00" });
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("50.00");
    expect((await call(admin, "POST", `/exchange/${listing}/rollback`, { reason: "Возврат особой смены" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "25.00", pay_type: "hourly", rate_override: true, amount: "50.00" });
    const current = (await call(admin, "GET", `/shifts/${id}`)).json();
    expect((await call(admin, "PATCH", `/shifts/${id}`, { date: day, start_time: "20:00", end_time: "22:00", type_id: typeId, user_id: ids[2], status: "confirmed", version: current.version })).statusCode).toBe(200);
    expect((await call(b, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "25.00", pay_type: "hourly", rate_override: true, amount: "50.00" });
  });
  it("supports special fixed payments without multiplying them by hours or extra minutes", async () => {
    await db.query("UPDATE users SET pay_type='shift',rate=90 WHERE id=$1", [ids[1]]);
    const id = await shift(ids[1], { rate_override: "120.00" });
    expect((await call(a, "GET", `/shifts/${id}`)).json()).toMatchObject({ rate: "120.00", pay_type: "shift", amount: "120.00", rate_override: true });
    expect((await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "5.00", reason: "Премия за особую смену" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/shifts/${id}`)).json().amount).toBe("125.00");
    expect((await call(a, "GET", `/adjustments?shift_id=${id}`)).json()[0].credit_amount).toBe("5.00");
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("125.00");
  });
  it("keeps legacy personal correction credits at the special rate after a transfer and profile rate change", async () => {
    const id = await shift(ids[1], { rate_override: "25.00" });
    await call(admin, "POST", `/shifts/${id}/adjustments`, { minutes: 30, amount: "5.00", reason: "Личная доплата до передачи" });
    // Legacy records can predate the rule forbidding transfers after corrections.
    await db.query("UPDATE shifts SET user_id=$1 WHERE id=$2", [ids[2], id]);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0]).toMatchObject({ planned_minutes: 30, planned_amount: "17.50" });
    expect((await call(admin, "PATCH", `/employees/${ids[1]}/hourly-rate`, { rate: "10.00", version: 1, reason: "Изменение обычной ставки" })).statusCode).toBe(200);
    expect((await call(a, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0].planned_amount).toBe("17.50");
    expect((await call(b, "GET", `/shifts/${id}`)).json()).toMatchObject({ amount: "50.00", rate: "25.00", rate_override: true });
    expect((await call(b, "GET", `/me/payroll?from=${day}&to=${day}`)).json()[0]).toMatchObject({ planned_minutes: 120, planned_amount: "50.00" });
    expect((await call(a, "GET", `/adjustments?shift_id=${id}`)).json()[0].credit_amount).toBe("17.50");
  });
});

describe("Worker", () => {
  it("registers multiple devices and only revokes the selected owned device", async () => {
    const first = (
      await call(a, "POST", "/me/push-devices", { token: "a".repeat(40) })
    ).json().id;
    const second = (
      await call(a, "POST", "/me/push-devices", { token: "b".repeat(40) })
    ).json().id;
    const foreign = (
      await call(b, "POST", "/me/push-devices", { token: "c".repeat(40) })
    ).json().id;
    expect(
      (await call(a, "DELETE", "/me/push-devices", { id: first })).statusCode,
    ).toBe(200);
    await call(a, "DELETE", "/me/push-devices", { id: foreign });
    expect(
      (await db.query("SELECT id FROM push_devices ORDER BY id"))
        .map((x) => x.id)
        .sort(),
    ).toEqual([second, foreign].sort());
  });
  it("expires listings while keeping owner and is safe to retry", async () => {
    const yesterday = new Date(Date.parse(localDate()) - 86400000)
        .toISOString()
        .slice(0, 10),
      id = await shift(ids[1], { date: yesterday }),
      l = uid();
    await db.query(
      "INSERT INTO exchange_listings(id,shift_id,listed_by,closes_at) VALUES($1,$2,$3,clock_timestamp()-interval '1 day')",
      [l, id, ids[1]],
    );
    await tick(db);
    await tick(db);
    expect(
      (
        await db.query("SELECT status FROM exchange_listings WHERE id=$1", [l])
      )[0].status,
    ).toBe("expired");
    expect(
      (
        await db.query("SELECT user_id,status FROM shifts WHERE id=$1", [id])
      )[0],
    ).toEqual({ user_id: ids[1], status: "worked" });
    expect(
      (
        await db.query(
          "SELECT count(*)::integer AS n FROM notifications WHERE dedup_key=$1",
          [`expired:${l}:${ids[1]}`],
        )
      )[0].n,
    ).toBe(1);
  });
});
