/**
 * Secret redaction (port of config.redact). Reads secrets straight from process.env so it can
 * never throw, even when the environment is misconfigured.
 */

const BEARER_RE = /(bearer\s+)[^\s'"]+/gi;
// Telegram bot tokens inside URLs / error strings: bot123456789:AA...
const TOKEN_IN_URL_RE = /bot\d{5,}:[A-Za-z0-9_-]{20,}/g;

function clean(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  const v = value.trim().replace(/^["']+|["']+$/g, "").trim();
  return v.length >= 4 ? v : undefined;
}

function secrets(): string[] {
  const list = [
    clean(process.env.BOT_TOKEN),
    clean(process.env.BOT_API_SECRET),
    clean(process.env.API_SECRET),
    clean(process.env.TELEGRAM_WEBHOOK_SECRET),
    clean(process.env.CRON_SECRET),
  ];
  return list.filter((s): s is string => Boolean(s));
}

export function redact(input: unknown): string {
  let result = typeof input === "string" ? input : safeToString(input);
  for (const secret of secrets()) {
    if (result.includes(secret)) result = result.split(secret).join("***");
  }
  return result.replace(TOKEN_IN_URL_RE, "bot***").replace(BEARER_RE, "$1***");
}

function safeToString(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  } catch {
    return String(value);
  }
}
