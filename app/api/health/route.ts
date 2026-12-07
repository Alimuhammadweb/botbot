import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Liveness + database reachability. Reveals no configuration or secrets. */
export async function GET(): Promise<Response> {
  let db = false;
  try {
    await Promise.race([
      getPrisma().$queryRaw`SELECT 1`,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 4000)),
    ]);
    db = true;
  } catch {
    db = false;
  }
  return NextResponse.json({ ok: db, db, time: new Date().toISOString() }, { status: db ? 200 : 503 });
}
