/**
 * One-off data import: legacy SQLite (bot_data.sqlite3, schema v2) -> PostgreSQL.
 *  - post IDs are PRESERVED (they live in callback_data of messages already sent to the admin);
 *  - nothing is ever deleted; by default only MISSING rows are inserted (idempotent);
 *    `upsert: true` also overwrites rows with the same id from SQLite (use before the final cut-over,
 *    while SQLite is still the source of truth).
 */
import Database from "better-sqlite3";
import { Prisma } from "@/generated/prisma/client";
import type { PrismaClient } from "@/generated/prisma/client";

type Row = Record<string, unknown>;

export interface ImportOptions {
  dryRun?: boolean;
  upsert?: boolean;
}
export interface ImportReport {
  sqlite: { posts: number; admin_state: number; album_parts: number };
  inserted: { posts: number; admin_state: number; album_parts: number };
  updated: { posts: number };
  postgres: { posts: number; byStatus: Record<string, number> };
  sqliteByStatus: Record<string, number>;
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const int = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as number | string | bigint));
const date = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};
function json(v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (v === null || v === undefined || v === "") return Prisma.DbNull;
  try {
    const parsed = JSON.parse(String(v));
    return parsed === null ? Prisma.DbNull : (parsed as Prisma.InputJsonValue);
  } catch {
    return Prisma.DbNull;
  }
}

function postData(r: Row): Prisma.PostUncheckedCreateInput {
  const created = date(r.created_at) ?? new Date();
  return {
    id: Number(r.id),
    externalId: String(r.external_id),
    chatId: big(r.chat_id),
    messageId: int(r.message_id),
    title: String(r.title ?? ""),
    content: String(r.content ?? ""),
    media: json(r.media),
    status: String(r.status),
    adminMessageId: int(r.admin_message_id),
    siteRef: str(r.site_ref),
    lastError: str(r.last_error),
    mediaGroupId: str(r.media_group_id),
    sourceTitle: str(r.source_title),
    sourceDate: date(r.source_date),
    editedTitle: str(r.edited_title),
    editedContent: str(r.edited_content),
    language: str(r.language),
    categoryKey: str(r.category_key),
    coverIndex: int(r.cover_index) ?? 0,
    excludedImages: json(r.excluded_images),
    adminId: big(r.admin_id),
    articleId: int(r.article_id),
    articleStatus: str(r.article_status),
    attempts: int(r.attempts) ?? 0,
    idempotencyKey: str(r.idempotency_key),
    notes: str(r.notes),
    createdAt: created,
    updatedAt: date(r.updated_at) ?? created,
  };
}

export async function importSqlite(prisma: PrismaClient, sqlitePath: string, options: ImportOptions = {}): Promise<ImportReport> {
  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    const all = (sql: string) => db.prepare(sql).all() as Row[];
    const posts = all("SELECT * FROM posts ORDER BY id");
    const states = all("SELECT * FROM admin_state");
    const parts = all("SELECT * FROM album_parts ORDER BY id");

    const sqliteByStatus: Record<string, number> = {};
    for (const p of posts) sqliteByStatus[String(p.status)] = (sqliteByStatus[String(p.status)] ?? 0) + 1;

    const report: ImportReport = {
      sqlite: { posts: posts.length, admin_state: states.length, album_parts: parts.length },
      inserted: { posts: 0, admin_state: 0, album_parts: 0 },
      updated: { posts: 0 },
      postgres: { posts: 0, byStatus: {} },
      sqliteByStatus,
    };

    if (!options.dryRun) {
      await prisma.$transaction(async (tx) => {
        for (const row of posts) {
          const data = postData(row);
          const exists = await tx.post.findUnique({ where: { id: data.id as number }, select: { id: true } });
          if (!exists) {
            await tx.post.create({ data });
            report.inserted.posts++;
          } else if (options.upsert) {
            const { id: _id, ...rest } = data;
            await tx.post.update({ where: { id: data.id as number }, data: rest as Prisma.PostUncheckedUpdateInput });
            report.updated.posts++;
          }
        }
        for (const s of states) {
          const adminId = BigInt(s.admin_id as number);
          const exists = await tx.adminState.findUnique({ where: { adminId } });
          if (!exists) {
            await tx.adminState.create({
              data: {
                adminId,
                postId: Number(s.post_id),
                action: String(s.action),
                chatId: big(s.chat_id),
                messageId: int(s.message_id),
                updatedAt: date(s.updated_at) ?? new Date(),
              },
            });
            report.inserted.admin_state++;
          }
        }
        for (const p of parts) {
          const { count } = await tx.albumPart.createMany({
            data: [
              {
                chatId: BigInt(p.chat_id as number),
                mediaGroupId: String(p.media_group_id),
                messageId: Number(p.message_id),
                text: String(p.text ?? ""),
                image: json(p.image),
                unsupported: str(p.unsupported),
                sourceTitle: str(p.source_title),
                msgDate: str(p.msg_date),
                receivedAt: date(p.received_at) ?? new Date(),
              },
            ],
            skipDuplicates: true,
          });
          report.inserted.album_parts += count;
        }
        // keep SERIAL sequences ahead of the imported ids
        await tx.$executeRawUnsafe(
          `SELECT setval(pg_get_serial_sequence('posts','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM posts), 1), (SELECT COUNT(*) > 0 FROM posts))`,
        );
        await tx.$executeRawUnsafe(
          `SELECT setval(pg_get_serial_sequence('album_parts','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM album_parts), 1), (SELECT COUNT(*) > 0 FROM album_parts))`,
        );
      });
    }

    report.postgres.posts = await prisma.post.count();
    const grouped = await prisma.post.groupBy({ by: ["status"], _count: { _all: true } });
    report.postgres.byStatus = Object.fromEntries(grouped.map((g) => [g.status, g._count._all]));
    return report;
  } finally {
    db.close();
  }
}
