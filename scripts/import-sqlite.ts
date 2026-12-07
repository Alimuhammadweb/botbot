/**
 * Imports the Python bot's SQLite data into PostgreSQL.
 *
 *   npm run db:import-sqlite -- ./bot_data.sqlite3 --dry-run     preview, writes nothing
 *   npm run db:import-sqlite -- ./bot_data.sqlite3               insert missing rows (safe, repeatable)
 *   npm run db:import-sqlite -- ./bot_data.sqlite3 --upsert      also refresh rows that already exist
 *
 * Keep bot_data.sqlite3-wal / -shm next to the .sqlite3 file (they hold the latest writes) or run
 * `sqlite3 bot_data.sqlite3 "PRAGMA wal_checkpoint(TRUNCATE);"` first. Nothing is ever deleted.
 */
import { existsSync } from "node:fs";
import { fail, flag } from "./_common";
import { getPrisma, disconnectPrisma } from "@/lib/prisma";
import { importSqlite } from "@/migration/sqlite-import";
import { redact } from "@/lib/redact";

async function main() {
  const path = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!path) fail("Usage: npm run db:import-sqlite -- <path/to/bot_data.sqlite3> [--dry-run] [--upsert]");
  if (!existsSync(path)) fail(`File not found: ${path}`);
  if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set");

  const report = await importSqlite(getPrisma(), path, { dryRun: flag("dry-run"), upsert: flag("upsert") });
  console.log(flag("dry-run") ? "DRY RUN — nothing was written\n" : "Import finished\n");
  console.log(JSON.stringify(report, null, 2));

  if (!flag("dry-run")) {
    const missing = report.sqlite.posts - report.postgres.posts;
    if (missing > 0) console.warn(`\n⚠ PostgreSQL has ${missing} fewer posts than SQLite — investigate before cut-over.`);
    else console.log("\n✔ Post counts match or exceed SQLite.");
  }
}

main()
  .catch((error) => fail(redact(error)))
  .finally(() => disconnectPrisma());
