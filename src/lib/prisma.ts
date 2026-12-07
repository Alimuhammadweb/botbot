/**
 * Prisma singleton for serverless. One small pg pool per function instance (cached on globalThis
 * so hot reloads and concurrent invocations in the same instance reuse it).
 *
 * DATABASE_URL should point to a POOLED connection (e.g. Neon/Supabase pooler) on Vercel.
 */
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { logger } from "./logger";

type Cache = { prisma?: PrismaClient; pool?: Pool };
const globalCache = globalThis as unknown as { __forjob?: Cache };

export function getPrisma(): PrismaClient {
  const cache = (globalCache.__forjob ??= {});
  if (cache.prisma) return cache.prisma;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  const pool = new Pool({
    connectionString,
    max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
  // An idle client dropped by the server must not crash the function.
  pool.on("error", (error) => logger.warn("pg_pool_error", { error }));

  cache.pool = pool;
  cache.prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  return cache.prisma;
}

export async function disconnectPrisma(): Promise<void> {
  const cache = globalCache.__forjob;
  if (!cache?.prisma) return;
  await cache.prisma.$disconnect();
  await cache.pool?.end().catch(() => undefined);
  cache.prisma = undefined;
  cache.pool = undefined;
}
