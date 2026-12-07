/**
 * Environment validation (Zod). Replaces bot/config.py.
 *
 * Old Python variable names are accepted as aliases so the values from the previous bot's .env can
 * be copied to Vercel as they are:
 *   API_URL -> WEBSITE_API_URL, API_SECRET -> BOT_API_SECRET, ADMIN_ID -> ADMIN_IDS.
 *
 * Nothing here is ever exposed to client-side code (no NEXT_PUBLIC_* variables are used).
 */
import { z } from "zod";

/** Any string map (process.env or a test object). */
export type EnvSource = Record<string, string | undefined>;

export class EnvError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment configuration: ${issues.join("; ")}`);
    this.name = "EnvError";
  }
}

function clean(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  const v = value.trim().replace(/^["']+|["']+$/g, "").trim();
  return v || undefined;
}

const numberField = (def: number, min: number, max: number) =>
  z.preprocess(
    (v) => (v === undefined ? def : Number(v)),
    z.number({ error: "must be a number" }).min(min).max(max),
  );

const rawSchema = z.object({
  BOT_TOKEN: z
    .string({ error: "is required" })
    .refine((v) => v.includes(":"), "must look like 123456:ABC..."),
  TELEGRAM_WEBHOOK_SECRET: z
    .string({ error: "is required" })
    .regex(/^[A-Za-z0-9_-]{16,256}$/, "must be 16-256 chars of A-Z a-z 0-9 _ - (Telegram secret_token rules)"),
  DATABASE_URL: z
    .string({ error: "is required" })
    .refine((v) => /^postgres(ql)?:\/\//.test(v), "must be a postgresql:// connection string"),
  WEBSITE_API_URL: z
    .string({ error: "is required (alias: API_URL)" })
    .refine((v) => /^https?:\/\//.test(v), "must start with http:// or https://"),
  BOT_API_SECRET: z.string({ error: "is required (alias: API_SECRET)" }).min(1),
  ADMIN_IDS: z.string({ error: "is required (alias: ADMIN_ID)" }),
  CATEGORIES_URL: z.string().refine((v) => /^https?:\/\//.test(v), "must start with http:// or https://").optional(),
  SOURCE_CHANNEL_ID: z.string().optional(),
  CRON_SECRET: z.string().min(16, "must be at least 16 chars").optional(),
  MAX_REQUEST_BYTES: numberField(4_200_000, 100_000, 100_000_000),
  ALBUM_QUIET_SECONDS: numberField(2.5, 0, 60),
  ALBUM_MAX_WAIT_SECONDS: numberField(20, 1, 120),
  API_REQUEST_TIMEOUT_SECONDS: numberField(50, 1, 250),
  API_CONNECT_TIMEOUT: numberField(10, 1, 120), // accepted for compatibility; fetch has one timeout
  API_READ_TIMEOUT: numberField(60, 1, 600), // accepted for compatibility
  API_WRITE_TIMEOUT: numberField(60, 1, 600), // accepted for compatibility
  API_MAX_ATTEMPTS: numberField(3, 1, 6),
  CATEGORY_CACHE_SECONDS: numberField(300, 0, 86_400),
  TZ_OFFSET_MIN: numberField(300, -720, 840),
  PUBLISH_DEADLINE_SECONDS: numberField(270, 20, 295),
});

export interface BotConfig {
  botToken: string;
  webhookSecret: string;
  databaseUrl: string;
  websiteApiUrl: string;
  categoriesUrl: string;
  botApiSecret: string;
  adminIds: readonly number[];
  /** First administrator: receives channel-post notifications. */
  adminId: number;
  sourceChannelId: number | null;
  sourceChannelUsername: string | null;
  cronSecret: string | null;
  limits: {
    /** Max total multipart body sent to the website (it sits behind Vercel's 4.5 MB limit). */
    maxRequestBytes: number;
  };
  album: { quietMs: number; maxWaitMs: number };
  api: { requestTimeoutMs: number; maxAttempts: number; publishDeadlineMs: number };
  categoryCacheMs: number;
  tzOffsetMin: number;
}

/** https://site/api/bot/posts -> https://site/api/bot/categories (port of _derive_categories_url) */
export function deriveCategoriesUrl(apiUrl: string): string {
  const url = new URL(apiUrl.replace(/\/+$/, ""));
  const idx = url.pathname.lastIndexOf("/");
  const head = url.pathname.slice(0, idx);
  const last = url.pathname.slice(idx + 1);
  return `${url.protocol}//${url.host}${last ? `${head}/categories` : "/categories"}`;
}

export function parseAdminIds(raw: string): number[] {
  const parts = raw.split(/[,\s]+/).filter(Boolean);
  const ids = parts.map((p) => (/^-?\d+$/.test(p) ? Number(p) : NaN));
  if (!ids.length || ids.some((n) => !Number.isSafeInteger(n))) {
    throw new Error("must be one or more integers separated by commas");
  }
  return ids;
}

function readRaw(source: EnvSource) {
  const g = (name: string) => clean(source[name]);
  return {
    BOT_TOKEN: g("BOT_TOKEN"),
    TELEGRAM_WEBHOOK_SECRET: g("TELEGRAM_WEBHOOK_SECRET"),
    DATABASE_URL: g("DATABASE_URL"),
    WEBSITE_API_URL: g("WEBSITE_API_URL") ?? g("API_URL"),
    BOT_API_SECRET: g("BOT_API_SECRET") ?? g("API_SECRET"),
    ADMIN_IDS: g("ADMIN_IDS") ?? g("ADMIN_ID"),
    CATEGORIES_URL: g("CATEGORIES_URL"),
    SOURCE_CHANNEL_ID: g("SOURCE_CHANNEL_ID"),
    CRON_SECRET: g("CRON_SECRET"),
    MAX_REQUEST_BYTES: g("MAX_REQUEST_BYTES"),
    ALBUM_QUIET_SECONDS: g("ALBUM_QUIET_SECONDS"),
    ALBUM_MAX_WAIT_SECONDS: g("ALBUM_MAX_WAIT_SECONDS"),
    API_REQUEST_TIMEOUT_SECONDS: g("API_REQUEST_TIMEOUT_SECONDS"),
    API_CONNECT_TIMEOUT: g("API_CONNECT_TIMEOUT"),
    API_READ_TIMEOUT: g("API_READ_TIMEOUT"),
    API_WRITE_TIMEOUT: g("API_WRITE_TIMEOUT"),
    API_MAX_ATTEMPTS: g("API_MAX_ATTEMPTS"),
    CATEGORY_CACHE_SECONDS: g("CATEGORY_CACHE_SECONDS"),
    TZ_OFFSET_MIN: g("TZ_OFFSET_MIN"),
    PUBLISH_DEADLINE_SECONDS: g("PUBLISH_DEADLINE_SECONDS"),
  };
}

/** Validates the full runtime configuration. Throws EnvError (variable NAMES only, never values). */
export function loadConfig(source: EnvSource = process.env): BotConfig {
  const parsed = rawSchema.safeParse(readRaw(source));
  if (!parsed.success) {
    throw new EnvError(parsed.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`));
  }
  const v = parsed.data;

  let adminIds: number[];
  try {
    adminIds = parseAdminIds(v.ADMIN_IDS);
  } catch (error) {
    throw new EnvError([`ADMIN_IDS: ${(error as Error).message}`]);
  }

  let sourceChannelId: number | null = null;
  let sourceChannelUsername: string | null = null;
  if (v.SOURCE_CHANNEL_ID) {
    if (/^-?\d+$/.test(v.SOURCE_CHANNEL_ID)) sourceChannelId = Number(v.SOURCE_CHANNEL_ID);
    else sourceChannelUsername = v.SOURCE_CHANNEL_ID.replace(/^@+/, "").toLowerCase();
  }

  return {
    botToken: v.BOT_TOKEN,
    webhookSecret: v.TELEGRAM_WEBHOOK_SECRET,
    databaseUrl: v.DATABASE_URL,
    websiteApiUrl: v.WEBSITE_API_URL,
    categoriesUrl: v.CATEGORIES_URL ?? deriveCategoriesUrl(v.WEBSITE_API_URL),
    botApiSecret: v.BOT_API_SECRET,
    adminIds,
    adminId: adminIds[0] as number,
    sourceChannelId,
    sourceChannelUsername,
    cronSecret: v.CRON_SECRET ?? null,
    limits: { maxRequestBytes: v.MAX_REQUEST_BYTES },
    album: { quietMs: v.ALBUM_QUIET_SECONDS * 1000, maxWaitMs: v.ALBUM_MAX_WAIT_SECONDS * 1000 },
    api: {
      requestTimeoutMs: v.API_REQUEST_TIMEOUT_SECONDS * 1000,
      maxAttempts: Math.trunc(v.API_MAX_ATTEMPTS),
      publishDeadlineMs: v.PUBLISH_DEADLINE_SECONDS * 1000,
    },
    categoryCacheMs: v.CATEGORY_CACHE_SECONDS * 1000,
    tzOffsetMin: Math.trunc(v.TZ_OFFSET_MIN),
  };
}

let cached: BotConfig | undefined;

/** Memoised config for the running application. */
export function getConfig(): BotConfig {
  cached ??= loadConfig();
  return cached;
}

export function resetConfigForTests(): void {
  cached = undefined;
}

/** Only what the webhook management scripts need. */
export function loadWebhookScriptEnv(source: EnvSource = process.env) {
  const g = (name: string) => clean(source[name]);
  const schema = z.object({
    BOT_TOKEN: z.string({ error: "is required" }).refine((v) => v.includes(":"), "must look like 123456:ABC..."),
    TELEGRAM_WEBHOOK_SECRET: rawSchema.shape.TELEGRAM_WEBHOOK_SECRET,
    TELEGRAM_WEBHOOK_URL: z
      .string({ error: "is required" })
      .refine((v) => /^https:\/\/[^/]+\/api\/telegram\/webhook\/?$/.test(v), "must be https://<domain>/api/telegram/webhook"),
  });
  const parsed = schema.safeParse({
    BOT_TOKEN: g("BOT_TOKEN"),
    TELEGRAM_WEBHOOK_SECRET: g("TELEGRAM_WEBHOOK_SECRET"),
    TELEGRAM_WEBHOOK_URL: g("TELEGRAM_WEBHOOK_URL"),
  });
  if (!parsed.success) {
    throw new EnvError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  return parsed.data;
}

/** Tells whether the Telegram webhook endpoint can authenticate requests (without throwing). */
export function webhookSecretFromEnv(source: EnvSource = process.env): string | undefined {
  return clean(source.TELEGRAM_WEBHOOK_SECRET);
}
