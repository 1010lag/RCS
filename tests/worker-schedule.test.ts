import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../server/db";
import { nextWorkerDelay, tick } from "../server/worker";
import type { PushGateway } from "../server/push";
import type { TelegramGateway } from "../server/telegram";
import { GRINDER_CLEANING_LABEL } from "../shared/grinder-cleaning";
import { uid, localDate, dateTime } from "../server/domain";
import { createApp } from "../server/app";
import { hash } from "@node-rs/argon2";

describe("Cloud worker deadlines", () => {
  let db: Database, user: string, shift: string;
  const idle = 3600000;
  const disabled: PushGateway = {
    settings: async () => ({ ready: false, status: "unconfigured", issues: [], config: null, vapidKey: null, origin: null }),
    send: async () => "unused",
  };
  beforeAll(async () => { db = await openDatabase(":memory:"); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await db.query("TRUNCATE users,shift_types CASCADE");
    user = uid(); shift = uid();
    const type = uid();
    const day = new Date(Date.parse(localDate()) + 86400000).toISOString().slice(0, 10);
    await db.query("INSERT INTO users(id,name,phone,password_hash,role) VALUES($1,'Fixture','+375291234567','unused','admin')", [user]);
    await db.query("INSERT INTO shift_types(id,name,start_time,end_time,pay_type,rate) VALUES($1,'Fixture','12:00','13:00','hourly',10)", [type]);
    await db.query("INSERT INTO shifts(id,date,start_at,end_at,type_id,user_id,pay_type,rate) VALUES($1,$2,$3,$4,$5,$6,'hourly',10)", [shift, day, dateTime(day, "12:00"), dateTime(day, "13:00"), type, user]);
  });
  it("allows an idle database to suspend instead of polling every 15 seconds", async () => {
    expect(await nextWorkerDelay(db, idle, disabled)).toBe(idle);
  });
  it("wakes for an exchange deadline within the idle period", async () => {
    await db.query("INSERT INTO exchange_listings(id,shift_id,listed_by,closes_at) VALUES($1,$2,$3,clock_timestamp()+interval '60 seconds')", [uid(), shift, user]);
    const delay = await nextWorkerDelay(db, idle, disabled);
    expect(delay).toBeGreaterThan(55000);
    expect(delay).toBeLessThanOrEqual(60000);
  });
  it("wakes for the 30-minute exchange warning before the closing deadline", async () => {
    await db.query("INSERT INTO exchange_listings(id,shift_id,listed_by,closes_at) VALUES($1,$2,$3,clock_timestamp()+interval '31 minutes')", [uid(), shift, user]);
    const delay = await nextWorkerDelay(db, idle, disabled);
    expect(delay).toBeGreaterThan(55000);
    expect(delay).toBeLessThanOrEqual(60000);
  });
  it("plans enabled shift reminders before shift completion", async () => {
    const start = (await db.query("SELECT start_at::text AS start FROM shifts WHERE id=$1", [shift]))[0].start;
    const expected = Date.parse(start) - 120 * 60000 - Date.now();
    expect(Math.abs(await nextWorkerDelay(db, 172800000, disabled) - expected)).toBeLessThan(1000);
    await db.query("INSERT INTO preferences(user_id,reminder_120,reminder_60) VALUES($1,false,true)", [user]);
    const expected60 = Date.parse(start) - 60 * 60000 - Date.now();
    expect(Math.abs(await nextWorkerDelay(db, 172800000, disabled) - expected60)).toBeLessThan(1000);
  });
  it("immediately resumes a due push delivery only when that platform is configured", async () => {
    const device = uid(), notification = uid();
    await db.query("INSERT INTO sessions VALUES('session',$1,'csrf',clock_timestamp()+interval '1 day')", [user]);
    await db.query("INSERT INTO push_devices(id,user_id,token,platform,session_id) VALUES($1,$2,'token','android','session')", [device, user]);
    await db.query("INSERT INTO notifications(id,user_id,title,body,category,link) VALUES($1,$2,'Title','Body','schedule','schedule')", [notification, user]);
    await db.query("INSERT INTO deliveries(id,notification_id,device_id) VALUES($1,$2,$3)", [uid(), notification, device]);
    expect(await nextWorkerDelay(db, idle, disabled)).toBe(idle);
    const enabled: PushGateway = { ...disabled, settings: async () => ({ ...await disabled.settings(), ready: true, androidReady: true, webReady: false }) };
    expect(await nextWorkerDelay(db, idle, enabled)).toBe(1000);
    await db.query("UPDATE users SET active=false WHERE id=$1", [user]);
    expect(await nextWorkerDelay(db, idle, enabled)).toBe(idle);
  });
  it("wakes the cloud worker after successful mutations while reads and rejected requests stay idle", async () => {
    await db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await hash("HostedTests!2026"), user]);
    let wakeups = 0;
    const app = await createApp(db, { onMutation: () => { wakeups++; } });
    try {
      await app.inject({ method: "GET", url: "/api/health" });
      await app.inject({ method: "POST", url: "/api/auth/login", payload: { phone: "+375291234567", password: "wrong" } });
      expect(wakeups).toBe(0);
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { phone: "+375291234567", password: "HostedTests!2026" } });
      expect(login.statusCode).toBe(200);
      expect(wakeups).toBe(1);
      const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: login.headers["set-cookie"]!.toString().split(";")[0], "x-csrf-token": login.json().csrf } });
      expect(logout.statusCode).toBe(200);
      expect(wakeups).toBe(2);
    } finally { await app.close(); }
  });
});

// The database clock is controlled at the query boundary so these tests cover
// real SQL filters and constraints without depending on the machine's date.
function clockAt(db: Database, value: string): Database {
  const instant = new Date(value).toISOString();
  const rewrite = (query: string) => query.replaceAll("clock_timestamp()", `'${instant}'::timestamptz`);
  return {
    query: (query, params) => db.query(rewrite(query), params),
    tx: (fn) => db.tx(sql => fn({ query: (query, params) => sql.query(rewrite(query), params) })),
    close: () => db.close(),
  };
}

describe("Grinder cleaning reminders", () => {
  let db: Database, timed: Database, type: string, assignee: string;
  const pushOff: PushGateway = {
    settings: async () => ({ ready: false, status: "unconfigured", issues: [], config: null, vapidKey: null, origin: null }),
    send: async () => { throw new Error("A disabled test gateway must never send"); },
  };
  const telegramOff: TelegramGateway = {
    ready: () => false,
    send: async () => { throw new Error("A disabled test gateway must never send"); },
  };
  beforeAll(async () => { db = await openDatabase(":memory:"); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await db.query("TRUNCATE users,shift_types CASCADE");
    timed = clockAt(db, "2026-11-17T08:00:20+03:00");
    type = uid();
    assignee = await addUser();
    await db.query("INSERT INTO shift_types(id,name,start_time,end_time,pay_type,rate) VALUES($1,'Fixture','10:00','11:00','hourly',10)", [type]);
  });

  async function addUser(active = true) {
    const id = uid();
    await db.query("INSERT INTO users(id,name,phone,password_hash,role,active) VALUES($1,'Fixture',$2,'unused','barista',$3)", [id, id, active]);
    return id;
  }
  async function addShift(user: string | null, status = "planned", day = "2026-11-17") {
    const id = uid();
    await db.query("INSERT INTO shifts(id,date,start_at,end_at,type_id,user_id,status,pay_type,rate) VALUES($1,$2,$3,$4,$5,$6,$7,'hourly',10)", [id, day, dateTime(day, "10:00"), dateTime(day, "11:00"), type, user, status]);
    return id;
  }
  async function connectChannels(user = assignee) {
    const device = uid(), session = uid();
    await timed.query("INSERT INTO sessions VALUES($1,$2,'csrf',clock_timestamp()+interval '1 day')", [session, user]);
    await db.query("INSERT INTO push_devices(id,user_id,token,platform,session_id) VALUES($1,$2,$3,'web',$4)", [device, user, `test-token-${user}`, session]);
    await db.query("INSERT INTO telegram_accounts(user_id,chat_id) VALUES($1,$2)", [user, `test-chat-${user}`]);
  }
  async function cleaningNotices() {
    return db.query("SELECT * FROM notifications WHERE title=$1 ORDER BY user_id", [GRINDER_CLEANING_LABEL]);
  }
  async function makeDeliveriesDue() {
    await timed.query("UPDATE deliveries SET next_attempt=clock_timestamp()");
    await timed.query("UPDATE telegram_deliveries SET next_attempt=clock_timestamp()");
  }

  it("notifies each active assignee once for planned or confirmed cleaning-day shifts", async () => {
    const firstShift = await addShift(assignee);
    const colleague = await addUser(), secondShift = await addShift(colleague, "confirmed");
    await addShift(await addUser(false));
    await addShift(null);
    for (const status of ["cancelled", "worked", "closed"])
      await addShift(await addUser(), status);
    await tick(timed, pushOff, telegramOff);
    await tick(timed, pushOff, telegramOff);
    const notices = await cleaningNotices();
    expect(notices).toHaveLength(2);
    expect(new Set(notices.map(notice => notice.user_id))).toEqual(new Set([assignee, colleague]));
    for (const [user, shift] of [[assignee, firstShift], [colleague, secondShift]]) {
      expect(notices.find(notice => notice.user_id === user)).toMatchObject({
        category: "schedule", link: `shift:${shift}`,
        dedup_key: `reminder:${shift}:1:120:grinder-cleaning:${user}`,
      });
    }
    expect(notices[0].body).toContain("17.11.2026");
    expect(notices[0].body).toContain("10:00");
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(4);
  });

  it.each(["2026-11-13", "2026-11-18"])("does not send cleaning reminders on %s", async day => {
    timed = clockAt(db, `${day}T08:00:20+03:00`);
    await addShift(assignee, "planned", day);
    await tick(timed, pushOff, telegramOff);
    expect(await cleaningNotices()).toHaveLength(0);
    expect(await db.query("SELECT * FROM notifications")).toHaveLength(1);
  });

  it("uses the enabled one-hour interval and respects disabled reminders", async () => {
    await addShift(assignee);
    await db.query("INSERT INTO preferences(user_id,reminder_120,reminder_60) VALUES($1,false,true)", [assignee]);
    await tick(timed, pushOff, telegramOff);
    expect(await cleaningNotices()).toHaveLength(0);
    timed = clockAt(db, "2026-11-17T09:00:20+03:00");
    await tick(timed, pushOff, telegramOff);
    expect(await cleaningNotices()).toHaveLength(1);
    expect((await cleaningNotices())[0].dedup_key).toContain(":60:grinder-cleaning:");
    const other = await addUser();
    await addShift(other);
    await db.query("INSERT INTO preferences(user_id,reminder_120,reminder_60) VALUES($1,false,false)", [other]);
    await tick(timed, pushOff, telegramOff);
    expect(await cleaningNotices()).toHaveLength(1);
  });

  it("delivers through the existing push and Telegram queues once", async () => {
    await addShift(assignee);
    await connectChannels();
    await tick(timed, pushOff, telegramOff);
    const pushed: string[] = [], telegrammed: string[] = [];
    const push: PushGateway = {
      settings: async () => ({ ...await pushOff.settings(), ready: true, webReady: true, androidReady: false }),
      send: async message => { pushed.push(message.title); return "test-message"; },
    };
    const telegram: TelegramGateway = { ready: () => true, send: async (_chat, title) => { telegrammed.push(title); } };
    await makeDeliveriesDue();
    await tick(timed, push, telegram);
    await tick(timed, push, telegram);
    expect(pushed.filter(title => title === GRINDER_CLEANING_LABEL)).toHaveLength(1);
    expect(telegrammed.filter(title => title === GRINDER_CLEANING_LABEL)).toHaveLength(1);
    expect(pushed).toHaveLength(2);
    expect(telegrammed).toHaveLength(2);
  });

  it("honors disabled schedule channels when queueing cleaning reminders", async () => {
    await addShift(assignee);
    await connectChannels();
    await db.query("INSERT INTO preferences(user_id,schedule) VALUES($1,false)", [assignee]);
    await tick(timed, pushOff, telegramOff);
    expect(await cleaningNotices()).toHaveLength(1);
    expect(await db.query("SELECT * FROM deliveries")).toHaveLength(0);
    expect(await db.query("SELECT * FROM telegram_deliveries")).toHaveLength(0);
  });

  it.each(["cancelled", "reassigned", "rescheduled", "disabled interval", "started"])("drops queued cleaning reminders after the shift is %s", async change => {
    const shift = await addShift(assignee);
    await connectChannels();
    await tick(timed, pushOff, telegramOff);
    const notice = (await cleaningNotices())[0];
    if (change === "cancelled") await db.query("UPDATE shifts SET status='cancelled' WHERE id=$1", [shift]);
    if (change === "reassigned") await db.query("UPDATE shifts SET user_id=$1 WHERE id=$2", [await addUser(), shift]);
    if (change === "rescheduled") await db.query("UPDATE shifts SET start_at=start_at+interval '30 minutes',end_at=end_at+interval '30 minutes',version=version+1 WHERE id=$1", [shift]);
    if (change === "disabled interval") await db.query("INSERT INTO preferences(user_id,reminder_120) VALUES($1,false)", [assignee]);
    if (change === "started") timed = clockAt(db, "2026-11-17T10:00:01+03:00");
    await makeDeliveriesDue();
    let sends = 0;
    const push: PushGateway = {
      settings: async () => ({ ...await pushOff.settings(), ready: true, webReady: true, androidReady: false }),
      send: async () => { sends++; return "test-message"; },
    };
    const telegram: TelegramGateway = { ready: () => true, send: async () => { sends++; } };
    await tick(timed, push, telegram);
    expect(sends).toBe(0);
    for (const table of ["deliveries", "telegram_deliveries"]) {
      const rows = await db.query(`SELECT d.attempts,d.last_error FROM ${table} d WHERE d.notification_id=$1`, [notice.id]);
      expect(rows).toEqual([{ attempts: 8, last_error: "stale_reminder" }]);
    }
  });
});
