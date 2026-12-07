/** Webhook idempotency (Telegram update_id) and a tiny shared key/value cache. */
import { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/prisma";

/** True when this call is the FIRST to see the update (insert-or-ignore on the PK). */
export async function claimUpdate(updateId: number, kind: string): Promise<boolean> {
  const { count } = await getPrisma().processedUpdate.createMany({
    data: [{ updateId: BigInt(updateId), kind }],
    skipDuplicates: true,
  });
  return count === 1;
}

export async function finishUpdate(updateId: number, status: "done" | "failed" | "ignored", error?: string): Promise<void> {
  await getPrisma().processedUpdate.updateMany({
    where: { updateId: BigInt(updateId) },
    data: { status, error: error ? error.slice(0, 500) : null, finishedAt: new Date() },
  });
}

export async function purgeOldUpdates(olderThanDays: number): Promise<number> {
  const { count } = await getPrisma().processedUpdate.deleteMany({
    where: { receivedAt: { lt: new Date(Date.now() - olderThanDays * 86_400_000) } },
  });
  return count;
}

export async function kvGet<T>(key: string): Promise<{ value: T; updatedAt: Date } | null> {
  const row = await getPrisma().kvCache.findUnique({ where: { key } });
  return row ? { value: row.value as T, updatedAt: row.updatedAt } : null;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const json = value as Prisma.InputJsonValue;
  await getPrisma().kvCache.upsert({ where: { key }, create: { key, value: json }, update: { value: json } });
}

/**
 * Throttle gate shared by all function instances: true if `key` was not claimed during the last
 * `minIntervalMs` (the claim is atomic).
 */
export async function claimThrottle(key: string, minIntervalMs: number): Promise<boolean> {
  const rows = await getPrisma().$queryRaw<{ key: string }[]>`
    INSERT INTO kv_cache (key, value, updated_at) VALUES (${key}, '{}'::jsonb, clock_timestamp())
    ON CONFLICT (key) DO UPDATE SET updated_at = clock_timestamp()
      WHERE kv_cache.updated_at < clock_timestamp() - (${minIntervalMs}::float8 * interval '1 millisecond')
    RETURNING key`;
  return rows.length === 1;
}
