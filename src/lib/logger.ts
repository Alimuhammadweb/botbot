/**
 * Structured JSON-lines logger (Vercel collects stdout/stderr). Every line passes through
 * redact(), so tokens / API secrets / Bearer values can never reach the logs.
 */
import { redact } from "./redact";

type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const configured = (process.env.LOG_LEVEL ?? "info").toLowerCase() as Level;
  return ORDER[configured] ?? ORDER.info;
}

function serializeError(error: unknown): Fields {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack?.split("\n").slice(0, 6).join("\n") };
  }
  return { message: String(error) };
}

function write(level: Level, event: string, fields: Fields = {}): void {
  if (ORDER[level] < threshold()) return;
  const { error, ...rest } = fields;
  const line = JSON.stringify(
    { ts: new Date().toISOString(), level, event, ...rest, ...(error !== undefined ? { error: serializeError(error) } : {}) },
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
  );
  const safe = redact(line);
  if (level === "error") console.error(safe);
  else if (level === "warn") console.warn(safe);
  else console.log(safe);
}

export const logger = {
  debug: (event: string, fields?: Fields) => write("debug", event, fields),
  info: (event: string, fields?: Fields) => write("info", event, fields),
  warn: (event: string, fields?: Fields) => write("warn", event, fields),
  error: (event: string, fields?: Fields) => write("error", event, fields),
};
