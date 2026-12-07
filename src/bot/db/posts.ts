/**
 * Post persistence (port of bot/db.py, SQLite -> PostgreSQL via Prisma).
 * Every state change is an atomic compare-and-set (UPDATE ... WHERE status IN (...)).
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import type { Post } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/prisma";
import { imagesOf, type ImageEntry } from "@/services/media";
import {
  AWAITING_CATEGORY, CANCELLED, CREATED_PREFIX, DRAFTING, FAILED, OPEN, PENDING, SENDING, SENT, SKIPPED,
  WORKFLOW, type PostFields, type PostRecord,
} from "./types";

type Tx = Prisma.TransactionClient;

export function toRecord(row: Post): PostRecord {
  return {
    ...row,
    chatId: row.chatId === null ? null : Number(row.chatId),
    adminId: row.adminId === null ? null : Number(row.adminId),
  };
}

const JSON_COLUMNS = new Set(["media", "excludedImages"]);

/** PostFields -> Prisma data (JSON null needs Prisma.DbNull; BigInt columns need BigInt). */
function toData(fields: PostFields): Prisma.PostUncheckedUpdateManyInput {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (JSON_COLUMNS.has(key)) data[key] = value === null ? Prisma.DbNull : value;
    else if (key === "adminId") data[key] = value === null ? null : BigInt(value as number);
    else data[key] = value;
  }
  return data as Prisma.PostUncheckedUpdateManyInput;
}

// ---- create -----------------------------------------------------------------------------------

export interface CreatePostInput {
  externalId: string;
  chatId: number;
  messageId: number;
  title: string;
  content: string;
  media: unknown;
  mediaGroupId: string | null;
  sourceTitle: string | null;
  sourceDate: string | null;
  notes: string | null;
  idempotencyKey: string | null;
}

/** Creates a post; a duplicate external_id (or idempotency key) returns null (INSERT OR IGNORE). */
export async function createPost(input: CreatePostInput): Promise<PostRecord | null> {
  const prisma = getPrisma();
  const { count } = await prisma.post.createMany({
    data: [
      {
        externalId: input.externalId,
        chatId: BigInt(input.chatId),
        messageId: input.messageId,
        title: input.title,
        content: input.content,
        media: input.media ? (input.media as Prisma.InputJsonValue) : Prisma.DbNull,
        status: PENDING,
        mediaGroupId: input.mediaGroupId,
        sourceTitle: input.sourceTitle,
        sourceDate: input.sourceDate ? new Date(input.sourceDate) : null,
        notes: input.notes,
        idempotencyKey: input.idempotencyKey ?? `tg:${input.externalId}`,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return null;
  return getByExternalId(input.externalId);
}

/** Empty draft: the admin enters title, text, category and images step by step. */
export async function createDraft(adminId: number, chatId: number): Promise<PostRecord> {
  const token = randomUUID().replaceAll("-", "");
  const row = await getPrisma().post.create({
    data: {
      externalId: `${CREATED_PREFIX}${token}`,
      chatId: BigInt(chatId),
      messageId: 0,
      title: "",
      content: "",
      status: DRAFTING,
      adminId: BigInt(adminId),
      idempotencyKey: `tg:new:${token}`,
    },
  });
  return toRecord(row);
}

/** A new /new cancels the admin's older unfinished drafts. */
export async function abandonDrafts(adminId: number): Promise<number> {
  const { count } = await getPrisma().post.updateMany({
    where: { adminId: BigInt(adminId), status: DRAFTING, externalId: { startsWith: CREATED_PREFIX } },
    data: { status: CANCELLED },
  });
  return count;
}

// ---- read -------------------------------------------------------------------------------------

export async function getPost(id: number): Promise<PostRecord | null> {
  const row = await getPrisma().post.findUnique({ where: { id } });
  return row ? toRecord(row) : null;
}

export async function getByExternalId(externalId: string): Promise<PostRecord | null> {
  const row = await getPrisma().post.findUnique({ where: { externalId } });
  return row ? toRecord(row) : null;
}

export async function listByStatus(
  statuses: readonly string[],
  opts: { limit?: number; offset?: number } = {},
): Promise<PostRecord[]> {
  const rows = await getPrisma().post.findMany({
    where: { status: { in: [...statuses] } },
    orderBy: { id: "asc" },
    take: opts.limit ?? 50,
    skip: opts.offset ?? 0,
  });
  return rows.map(toRecord);
}

export const countByStatus = (statuses: readonly string[]): Promise<number> =>
  getPrisma().post.count({ where: { status: { in: [...statuses] } } });

export async function statusCounts(): Promise<Record<string, number>> {
  const rows = await getPrisma().post.groupBy({ by: ["status"], _count: { _all: true } });
  return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
}

/** 'pending' posts whose admin notification never arrived (older than `olderThanMs`: skips in-flight ones). */
export async function listUnannounced(olderThanMs = 0): Promise<PostRecord[]> {
  const rows = await getPrisma().post.findMany({
    where: {
      status: PENDING,
      adminMessageId: null,
      createdAt: { lt: new Date(Date.now() - olderThanMs) },
    },
    orderBy: { id: "asc" },
  });
  return rows.map(toRecord);
}

export const setAdminMessage = (postId: number, adminMessageId: number) =>
  getPrisma().post.update({ where: { id: postId }, data: { adminMessageId } }).then(() => undefined);

// ---- atomic transitions -----------------------------------------------------------------------

export interface TransitionOptions {
  /** Binds the post to this admin; another admin's post is refused. */
  actor?: number;
  incAttempts?: boolean;
  fields?: PostFields;
}

/**
 * Compare-and-set: updates only if the current status is in `expected` (and the post is not owned by
 * another admin). `newStatus = null` keeps the status (edits). Returns true when a row changed.
 * `fields.adminId = null` releases the ownership.
 */
export async function transition(
  postId: number,
  expected: readonly string[],
  newStatus: string | null,
  opts: TransitionOptions = {},
): Promise<boolean> {
  const { actor, incAttempts, fields = {} } = opts;
  const data = toData(fields) as Prisma.PostUncheckedUpdateManyInput;
  if (newStatus !== null) data.status = newStatus;
  if (incAttempts) data.attempts = { increment: 1 };
  if (actor !== undefined && !("adminId" in fields)) data.adminId = BigInt(actor);

  const where: Prisma.PostWhereInput = { id: postId, status: { in: [...expected] } };
  if (actor !== undefined) where.OR = [{ adminId: null }, { adminId: BigInt(actor) }];

  const { count } = await getPrisma().post.updateMany({ where, data });
  return count === 1;
}

/** Updates fields without checking the status (internal use). */
export async function updateFields(postId: number, fields: PostFields): Promise<void> {
  await getPrisma().post.update({ where: { id: postId }, data: toData(fields) as Prisma.PostUncheckedUpdateInput });
}

export async function markSent(postId: number, articleId: number | null, articleStatus: string | null): Promise<void> {
  await getPrisma().post.update({
    where: { id: postId },
    data: {
      status: SENT,
      articleId,
      articleStatus,
      siteRef: articleId !== null ? String(articleId) : null,
      lastError: null,
    },
  });
}

/** Publishing failed: the post is kept as 'failed', ready for a safe retry. */
export async function markFailed(postId: number, error: string): Promise<void> {
  await getPrisma().post.updateMany({
    where: { id: postId, status: { notIn: [SENT, CANCELLED, SKIPPED] } },
    data: { status: FAILED, lastError: error.slice(0, 500) },
  });
}

/**
 * /cancel: unfinished workflows. Channel posts return to 'pending' (kept), posts created with /new are
 * cancelled (they have no original in the channel).
 */
export async function releaseWorkflows(adminId: number): Promise<number[]> {
  const prisma = getPrisma();
  const rows = await prisma.post.findMany({
    where: { adminId: BigInt(adminId), status: { in: [...WORKFLOW] } },
    select: { id: true, externalId: true },
  });
  const released: number[] = [];
  for (const row of rows) {
    const created = row.externalId.startsWith(CREATED_PREFIX);
    const { count } = await prisma.post.updateMany({
      where: { id: row.id, status: { in: [...WORKFLOW] } },
      data: {
        status: created ? CANCELLED : PENDING,
        adminId: created ? BigInt(adminId) : null,
        language: null,
        categoryKey: null,
      },
    });
    if (count) released.push(row.id);
  }
  return released;
}

/**
 * 'sending' posts that have not moved for `olderThanMs` (the function that was publishing them died)
 * -> 'failed'. Retry is safe: every post is sent with a permanent Idempotency-Key.
 */
export async function recoverStuck(olderThanMs: number): Promise<number> {
  const { count } = await getPrisma().post.updateMany({
    where: { status: SENDING, updatedAt: { lt: new Date(Date.now() - olderThanMs) } },
    data: {
      status: FAILED,
      lastError: "Bot yuborish paytida qayta ishga tushgan. Qayta yuborish xavfsiz (dublikat yaratilmaydi).",
    },
  });
  return count;
}

// ---- image lists (row-locked: parallel webhook deliveries must not lose images) -----------------

async function lockedMedia(tx: Tx, postId: number, status: string): Promise<{ media: unknown; content: string } | null> {
  const rows = await tx.$queryRaw<{ media: unknown; content: string }[]>`
    SELECT media, content FROM posts WHERE id = ${postId} AND status = ${status} FOR UPDATE`;
  return rows[0] ?? null;
}

/** Adds an image to a /new draft: 'added' | 'duplicate' | 'full' | 'closed'. */
export async function addDraftImage(
  postId: number,
  image: ImageEntry,
  maxImages: number,
): Promise<"added" | "duplicate" | "full" | "closed"> {
  return getPrisma().$transaction(async (tx) => {
    const row = await lockedMedia(tx, postId, DRAFTING);
    if (!row) return "closed";
    const images = imagesOf(row.media);
    if (images.some((i) => i.file_unique_id === image.file_unique_id)) return "duplicate";
    if (images.length >= maxImages) return "full";
    images.push(image);
    await tx.post.update({ where: { id: postId }, data: { media: { type: "album", images } as unknown as Prisma.InputJsonValue } });
    return "added";
  });
}

/** A late album image is added to a still-'pending' post (otherwise false). */
export async function appendImage(postId: number, image: ImageEntry, extraText = ""): Promise<boolean> {
  return getPrisma().$transaction(async (tx) => {
    const row = await lockedMedia(tx, postId, PENDING);
    if (!row) return false;
    const images = imagesOf(row.media);
    if (images.some((i) => i.file_unique_id === image.file_unique_id)) return true;
    images.push(image);
    await tx.post.update({
      where: { id: postId },
      data: {
        media: { type: "album", images } as unknown as Prisma.InputJsonValue,
        content: row.content || extraText,
      },
    });
    return true;
  });
}

export const listOpenAndFailed = () => listByStatus([...OPEN, FAILED], { limit: 1000 });
export { AWAITING_CATEGORY };
