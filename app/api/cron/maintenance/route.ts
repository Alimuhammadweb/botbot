/**
 * GET /api/cron/maintenance — daily safety net (Vercel Cron, Hobby = once a day).
 * Vercel sends `Authorization: Bearer $CRON_SECRET`.
 */
import { NextResponse } from "next/server";
import { runMaintenance } from "@/bot/services/maintenance";
import { getDeps } from "@/bot/runtime";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { safeEqual } from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  if (!secret || !safeEqual(bearer, secret)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await runMaintenance(getDeps());
    logger.info("cron_maintenance", { ...result });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    logger.error("cron_maintenance_failed", { error: redact(error) });
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
