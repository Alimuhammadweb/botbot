/**
 * POST /api/telegram/webhook — Telegram webhook endpoint.
 *
 *  1. Authenticate: X-Telegram-Bot-Api-Secret-Token must equal TELEGRAM_WEBHOOK_SECRET (constant time).
 *  2. Parse + validate the payload (malformed -> 400, never crashes).
 *  3. Idempotency: update_id is claimed in PostgreSQL; a repeated delivery is acknowledged and skipped.
 *  4. Return 200 immediately; the work continues after the response (`after` = Vercel waitUntil).
 */
import { after, NextResponse } from "next/server";
import { handleUpdate } from "@/bot/handlers/router";
import { runMaintenance } from "@/bot/services/maintenance";
import { claimUpdate, finishUpdate } from "@/bot/db/updates";
import { getDeps } from "@/bot/runtime";
import { updateKind, updateSchema, ALLOWED_UPDATES } from "@/bot/types";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { safeEqual } from "@/lib/security";
import { webhookSecretFromEnv, EnvError } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Hobby maximum; album waits and publishing (image download + upload + retries) happen after the response. */
export const maxDuration = 300;

const MAX_BODY_BYTES = 1_000_000;

export async function POST(request: Request): Promise<Response> {
  // 1) authentication — before anything else is read or parsed
  const expected = webhookSecretFromEnv();
  if (!expected) {
    logger.error("webhook_secret_not_configured");
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 500 });
  }
  if (!safeEqual(request.headers.get("x-telegram-bot-api-secret-token"), expected)) {
    logger.warn("webhook_unauthorized");
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  // 2) payload
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return NextResponse.json({ ok: false, error: "payload_too_large" }, { status: 413 });

  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return NextResponse.json({ ok: false, error: "payload_too_large" }, { status: 413 });
    raw = JSON.parse(text);
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn("webhook_invalid_update", { issues: parsed.error.issues.slice(0, 3).map((i) => i.path.join(".")) });
    return NextResponse.json({ ok: false, error: "invalid_update" }, { status: 400 });
  }
  const update = parsed.data;
  const kind = updateKind(update);

  // runtime configuration (names of broken variables are logged, never values)
  let deps;
  try {
    deps = getDeps();
  } catch (error) {
    logger.error("webhook_config_error", { issues: error instanceof EnvError ? error.issues : redact(error) });
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 500 });
  }

  // 3) idempotency (a database failure -> 500, so Telegram retries; nothing was processed yet)
  try {
    if (!(await claimUpdate(update.update_id, kind))) {
      logger.info("webhook_duplicate_update", { updateId: update.update_id });
      return NextResponse.json({ ok: true, duplicate: true });
    }
  } catch (error) {
    logger.error("webhook_claim_failed", { updateId: update.update_id, error: redact(error) });
    return NextResponse.json({ ok: false, error: "temporary_failure" }, { status: 500 });
  }

  if (!(ALLOWED_UPDATES as readonly string[]).includes(kind)) {
    await finishUpdate(update.update_id, "ignored").catch(() => undefined);
    return NextResponse.json({ ok: true, ignored: true });
  }

  // 4) process after the response
  after(async () => {
    const started = Date.now();
    const outcome = await handleUpdate(deps, update);
    await finishUpdate(update.update_id, outcome.ok ? "done" : "failed", outcome.error).catch(() => undefined);
    logger.info("update_processed", { updateId: update.update_id, kind, ok: outcome.ok, ms: Date.now() - started });
    // opportunistic recovery, at most once a minute across all instances
    await runMaintenance(deps, { throttleMs: 60_000 }).catch((error) => logger.error("maintenance_failed", { error: redact(error) }));
  });

  return NextResponse.json({ ok: true });
}
