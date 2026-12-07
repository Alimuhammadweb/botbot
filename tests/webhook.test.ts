import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPrisma } from "@/lib/prisma";
import { ADMIN, callbackUpdate, makeDeps, resetDb, STRANGER, textUpdate } from "./helpers";

const scheduled: (() => Promise<void>)[] = [];
vi.mock("next/server", async (orig) => {
  const actual = await orig<typeof import("next/server")>();
  return { ...actual, after: (fn: () => Promise<void>) => void scheduled.push(fn) };
});
vi.mock("@/bot/runtime", () => ({ getDeps: () => (globalThis as unknown as { __deps: unknown }).__deps }));

const { POST } = await import("../app/api/telegram/webhook/route");
const route = await import("../app/api/telegram/webhook/route");
const health = await import("../app/api/health/route");
const cron = await import("../app/api/cron/maintenance/route");

const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET as string;
const call = (body: unknown, headers: Record<string, string> = { "x-telegram-bot-api-secret-token": SECRET }, raw = false) =>
  POST(new Request("http://localhost/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: raw ? (body as string) : JSON.stringify(body) }));
const runScheduled = async () => { while (scheduled.length) await scheduled.shift()!(); };

let deps: ReturnType<typeof makeDeps>;
beforeEach(async () => {
  await resetDb();
  scheduled.length = 0;
  deps = makeDeps();
  (globalThis as unknown as { __deps: unknown }).__deps = deps;
});

describe("webhook authentication", () => {
  it("rejects a missing, wrong or near-miss secret and does no work", async () => {
    for (const headers of [{}, { "x-telegram-bot-api-secret-token": "wrong" }, { "x-telegram-bot-api-secret-token": SECRET + "x" }, { "x-telegram-bot-api-secret-token": SECRET.slice(0, -1) }]) {
      const res = await call(textUpdate("/start"), headers as Record<string, string>);
      expect(res.status).toBe(401);
    }
    expect(scheduled).toHaveLength(0);
    expect(await getPrisma().processedUpdate.count()).toBe(0);
    expect(deps.bot.messages).toHaveLength(0);
  });

  it("fails closed when TELEGRAM_WEBHOOK_SECRET is not configured", async () => {
    const saved = process.env.TELEGRAM_WEBHOOK_SECRET;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    try {
      expect((await call(textUpdate("/start"), { "x-telegram-bot-api-secret-token": "" })).status).toBe(500);
      expect((await call(textUpdate("/start"), {})).status).toBe(500);
    } finally {
      process.env.TELEGRAM_WEBHOOK_SECRET = saved;
    }
  });

  it("only POST is exported (GET -> 405 by Next)", () => {
    expect(Object.keys(route).filter((k) => ["GET", "PUT", "DELETE", "PATCH"].includes(k))).toHaveLength(0);
    expect(route.runtime).toBe("nodejs");
    expect(route.maxDuration).toBe(300);
  });
});

describe("webhook payload handling", () => {
  it("malformed payloads never crash: 400 and nothing stored", async () => {
    expect((await call("{not json", undefined, true)).status).toBe(400);
    expect((await call({ hello: "world" })).status).toBe(400);
    expect((await call({ update_id: "x" })).status).toBe(400);
    expect((await call({ update_id: 1, message: { message_id: "bad" } })).status).toBe(400);
    expect((await call([])).status).toBe(400);
    expect(await getPrisma().processedUpdate.count()).toBe(0);
  });

  it("rejects oversized bodies", async () => {
    const res = await call("x".repeat(1_100_000), { "x-telegram-bot-api-secret-token": SECRET, "content-length": "1100000" }, true);
    expect(res.status).toBe(413);
  });

  it("acknowledges immediately; the work runs after the response", async () => {
    const res = await call(textUpdate("/start"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(deps.bot.messages).toHaveLength(0); // nothing processed yet
    expect(scheduled).toHaveLength(1);
    await runScheduled();
    expect(deps.bot.last().text).toContain("Asosiy menyu");
    const row = await getPrisma().processedUpdate.findFirst();
    expect(row!.status).toBe("done");
  });

  it("duplicate update_id is acknowledged and processed only once", async () => {
    const u = textUpdate("/start");
    expect((await call(u)).status).toBe(200);
    const again = await call(u);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    const parallel = await Promise.all(Array.from({ length: 5 }, () => call(u)));
    expect(parallel.every((r) => r.status === 200)).toBe(true);
    expect(scheduled).toHaveLength(1);
    await runScheduled();
    expect(deps.bot.messages).toHaveLength(1);
  });

  it("update kinds the bot never used are acknowledged and ignored", async () => {
    const res = await call({ update_id: 55, edited_message: { message_id: 1, chat: { id: 1 } } });
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(scheduled).toHaveLength(0);
    expect((await getPrisma().processedUpdate.findFirst())!.status).toBe("ignored");
  });

  it("a crashing handler still returns 200 and is recorded as failed without leaking to the user", async () => {
    deps.bot.sendMessage = async () => { throw new Error(`boom ${process.env.BOT_TOKEN}`); };
    const res = await call(textUpdate("/start"));
    expect(res.status).toBe(200);
    await runScheduled();
    const row = await getPrisma().processedUpdate.findFirst();
    expect(row!.status).toBe("failed");
    expect(row!.error).not.toContain(process.env.BOT_TOKEN as string);
  });

  it("a database failure while claiming returns 500 so Telegram retries", async () => {
    const spy = vi.spyOn(getPrisma().processedUpdate, "createMany").mockRejectedValueOnce(new Error("db down"));
    expect((await call(textUpdate("/start"))).status).toBe(500);
    spy.mockRestore();
    expect((await call(textUpdate("/start"))).status).toBe(200); // retry works
  });

  it("routes callbacks and ignores strangers' commands properly", async () => {
    await call(textUpdate("/pending", STRANGER));
    await call(callbackUpdate("m:menu", 1, STRANGER));
    await runScheduled();
    expect(deps.bot.messages).toHaveLength(0);
    expect(deps.bot.answers[0]!.alert).toBe(true);
    await call(textUpdate("/stats", ADMIN));
    await runScheduled();
    expect(deps.bot.last().text).toContain("Statistika");
  });
});

describe("health and cron endpoints", () => {
  it("health reports the database and exposes no configuration", async () => {
    const res = await health.GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(["db", "ok", "time"]);
  });
  it("cron needs the CRON_SECRET bearer token", async () => {
    const bad = await cron.GET(new Request("http://x/api/cron/maintenance", { headers: { authorization: "Bearer nope" } }));
    expect(bad.status).toBe(401);
    expect((await cron.GET(new Request("http://x/api/cron/maintenance"))).status).toBe(401);
    const good = await cron.GET(new Request("http://x/api/cron/maintenance", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({ ok: true, ran: true });
  });
});
