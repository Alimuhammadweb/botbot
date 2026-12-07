import { describe, expect, it } from "vitest";
import { deriveCategoriesUrl, EnvError, loadConfig, loadWebhookScriptEnv, parseAdminIds } from "@/lib/env";

const base = {
  BOT_TOKEN: "123456:ABCDEFGHIJKLMNOPQRSTUV",
  TELEGRAM_WEBHOOK_SECRET: "secret_secret_secret_1",
  DATABASE_URL: "postgresql://u:p@h:5432/db",
  WEBSITE_API_URL: "https://site.uz/api/bot/posts",
  BOT_API_SECRET: "xyz",
  ADMIN_IDS: "7723562304, 42",
};

describe("environment validation", () => {
  it("loads a valid config with defaults", () => {
    const c = loadConfig(base);
    expect(c.adminIds).toEqual([7723562304, 42]);
    expect(c.adminId).toBe(7723562304);
    expect(c.categoriesUrl).toBe("https://site.uz/api/bot/categories");
    expect(c.limits.maxRequestBytes).toBe(4_200_000);
    expect(c.album.quietMs).toBe(2500);
    expect(c.api.maxAttempts).toBe(3);
    expect(c.tzOffsetMin).toBe(300);
  });

  it("accepts the old Python variable names as aliases", () => {
    const { WEBSITE_API_URL, BOT_API_SECRET, ADMIN_IDS, ...rest } = base;
    void WEBSITE_API_URL; void BOT_API_SECRET; void ADMIN_IDS;
    const c = loadConfig({ ...rest, API_URL: "https://old.uz/api/bot/posts/", API_SECRET: "oldsecret", ADMIN_ID: "5" });
    expect(c.websiteApiUrl).toBe("https://old.uz/api/bot/posts/");
    expect(c.botApiSecret).toBe("oldsecret");
    expect(c.adminIds).toEqual([5]);
    expect(c.categoriesUrl).toBe("https://old.uz/api/bot/categories");
  });

  it("strips quotes and whitespace like the Python bot", () => {
    expect(loadConfig({ ...base, BOT_TOKEN: ' "123456:ABCDEFGHIJKLMNOPQRSTUV" ' }).botToken).toBe("123456:ABCDEFGHIJKLMNOPQRSTUV");
  });

  it("parses the source channel as id or username", () => {
    expect(loadConfig({ ...base, SOURCE_CHANNEL_ID: "-1002392250915" }).sourceChannelId).toBe(-1002392250915);
    const c = loadConfig({ ...base, SOURCE_CHANNEL_ID: "@AntiKor" });
    expect(c.sourceChannelId).toBeNull();
    expect(c.sourceChannelUsername).toBe("antikor");
  });

  it("reports ALL problems by variable name, never by value", () => {
    try {
      loadConfig({ BOT_TOKEN: "nocolon", TELEGRAM_WEBHOOK_SECRET: "bad secret!", ADMIN_IDS: "abc", DATABASE_URL: "mysql://x" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      const m = (e as EnvError).message;
      for (const name of ["BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "DATABASE_URL", "WEBSITE_API_URL", "BOT_API_SECRET"]) expect(m).toContain(name);
      expect(m).not.toContain("nocolon");
      expect(m).not.toContain("bad secret!");
    }
  });

  it("rejects out-of-range numbers", () => {
    expect(() => loadConfig({ ...base, API_MAX_ATTEMPTS: "99" })).toThrow(EnvError);
    expect(() => loadConfig({ ...base, ALBUM_QUIET_SECONDS: "abc" })).toThrow(EnvError);
  });

  it("parses admin ids", () => {
    expect(parseAdminIds("1,2 3")).toEqual([1, 2, 3]);
    expect(() => parseAdminIds("1,x")).toThrow();
  });

  it("derives the categories URL (same rules as Python)", () => {
    expect(deriveCategoriesUrl("https://s.uz/api/bot/posts")).toBe("https://s.uz/api/bot/categories");
    expect(deriveCategoriesUrl("https://s.uz/posts?x=1")).toBe("https://s.uz/categories");
    expect(deriveCategoriesUrl("https://s.uz")).toBe("https://s.uz/categories");
  });

  it("script env requires an https webhook URL ending with /api/telegram/webhook", () => {
    const ok = { BOT_TOKEN: base.BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: base.TELEGRAM_WEBHOOK_SECRET };
    expect(loadWebhookScriptEnv({ ...ok, TELEGRAM_WEBHOOK_URL: "https://x.vercel.app/api/telegram/webhook" }).TELEGRAM_WEBHOOK_URL).toContain("vercel.app");
    expect(() => loadWebhookScriptEnv({ ...ok, TELEGRAM_WEBHOOK_URL: "http://x.vercel.app/api/telegram/webhook" })).toThrow(EnvError);
    expect(() => loadWebhookScriptEnv({ ...ok, TELEGRAM_WEBHOOK_URL: "https://x.vercel.app/" })).toThrow(EnvError);
  });
});
