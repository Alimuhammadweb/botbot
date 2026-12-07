import { describe, expect, it, vi } from "vitest";
import { createBot, TelegramApiError, TelegramNetworkError } from "@/lib/telegram";
import { redact } from "@/lib/redact";
import { logger } from "@/lib/logger";

const TOKEN = "123456:TESTTOKEN_TESTTOKEN_TESTTOKEN_12";
const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
const err = (code: number, description: string, params?: object) =>
  new Response(JSON.stringify({ ok: false, error_code: code, description, parameters: params }), { status: code });

function bot(responses: (Response | Error)[]) {
  const queue = [...responses];
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const n = queue.shift();
    if (!n) throw new Error("exhausted");
    if (n instanceof Error) throw n;
    return n;
  });
  const sleeps: number[] = [];
  return { bot: createBot(TOKEN, { fetch: fetchImpl as never, sleep: async (ms) => void sleeps.push(ms) }), calls, sleeps };
}

describe("Telegram client", () => {
  it("posts JSON to the bot URL and drops null/undefined params", async () => {
    const t = bot([ok({ message_id: 5 })]);
    const r = await t.bot.sendMessage({ chat_id: 1, text: "hi", reply_markup: null, parse_mode: undefined });
    expect(r.message_id).toBe(5);
    expect(t.calls[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(t.calls[0]!.body).toEqual({ chat_id: 1, text: "hi" });
  });

  it("maps API errors (PTB-compatible message, BadRequest, not-modified)", async () => {
    const t = bot([err(400, "Bad Request: message is not modified: same")]);
    const e = (await t.bot.editMessageText({ chat_id: 1, message_id: 2, text: "x" }).catch((x) => x)) as TelegramApiError;
    expect(e).toBeInstanceOf(TelegramApiError);
    expect(e.isBadRequest).toBe(true);
    expect(e.isNotModified).toBe(true);
    expect(e.message.startsWith("message is not modified")).toBe(true);
  });

  it("429 is retried after retry_after for ANY method (Telegram did not process it)", async () => {
    const t = bot([err(429, "Too Many Requests", { retry_after: 2 }), ok({ message_id: 9 })]);
    expect((await t.bot.sendMessage({ chat_id: 1, text: "x" })).message_id).toBe(9);
    expect(t.sleeps[0]).toBeGreaterThanOrEqual(2000);
  });

  it("sendMessage is NOT retried on network errors or 5xx (could duplicate)", async () => {
    const a = bot([new TypeError("fetch failed")]);
    await expect(a.bot.sendMessage({ chat_id: 1, text: "x" })).rejects.toBeInstanceOf(TelegramNetworkError);
    expect(a.calls).toHaveLength(1);
    const b = bot([err(502, "Bad Gateway")]);
    await expect(b.bot.sendPhoto({ chat_id: 1, photo: "f" })).rejects.toBeInstanceOf(TelegramApiError);
    expect(b.calls).toHaveLength(1);
  });

  it("idempotent methods (getFile) are retried on network errors and 5xx", async () => {
    const t = bot([new TypeError("fetch failed"), err(502, "Bad Gateway"), ok({ file_id: "f", file_path: "p" })]);
    expect((await t.bot.getFile("f")).file_path).toBe("p");
    expect(t.calls).toHaveLength(3);
  });

  it("errors never contain the bot token", async () => {
    const t = bot([new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getMe`), new Error("x"), new Error("x")]);
    const e = (await t.bot.getMe().catch((x) => x)) as Error;
    expect(e.message).not.toContain(TOKEN);
  });

  it("downloadFile enforces the size cap", async () => {
    const small = new Response(new Uint8Array(10), { status: 200 });
    const big = new Response(new Uint8Array(100), { status: 200, headers: { "content-length": "100" } });
    expect((await bot([small]).bot.downloadFile("p", 50))?.byteLength).toBe(10);
    expect(await bot([big]).bot.downloadFile("p", 50)).toBeNull();
  });
});

describe("redaction and logging", () => {
  it("redacts configured secrets, Bearer tokens and bot tokens in URLs", () => {
    const out = redact(`token ${process.env.BOT_TOKEN} api ${process.env.BOT_API_SECRET} Authorization: Bearer abc.def https://api.telegram.org/bot999999:AAAAAAAAAAAAAAAAAAAAAAAA/getMe`);
    expect(out).not.toContain(process.env.BOT_TOKEN as string);
    expect(out).not.toContain(process.env.BOT_API_SECRET as string);
    expect(out).toContain("Bearer ***");
    expect(out).toContain("bot***");
  });
  it("the logger redacts secrets inside structured fields", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logger.error("boom", { detail: `secret=${process.env.BOT_API_SECRET}`, error: new Error(`x ${process.env.BOT_TOKEN}`) });
    const line = String(spy.mock.calls[0]![0]);
    expect(line).not.toContain(process.env.BOT_API_SECRET as string);
    expect(line).not.toContain(process.env.BOT_TOKEN as string);
    expect(JSON.parse(line).event).toBe("boom");
    spy.mockRestore();
  });
});
