/** Persisted album parts (serverless: no in-memory timers). Idle time is measured by PostgreSQL's clock. */
import { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/prisma";
import type { ImageEntry } from "@/services/media";

export interface AlbumPartRecord {
  id: number;
  chatId: number;
  mediaGroupId: string;
  messageId: number;
  text: string;
  image: ImageEntry | null;
  unsupported: string | null;
  sourceTitle: string | null;
  msgDate: string | null;
}

export async function addAlbumPart(p: Omit<AlbumPartRecord, "id">): Promise<boolean> {
  const { count } = await getPrisma().albumPart.createMany({
    data: [
      {
        chatId: BigInt(p.chatId),
        mediaGroupId: p.mediaGroupId,
        messageId: p.messageId,
        text: p.text,
        image: p.image ? (p.image as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        unsupported: p.unsupported,
        sourceTitle: p.sourceTitle,
        msgDate: p.msgDate,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

export async function albumParts(chatId: number, mediaGroupId: string): Promise<AlbumPartRecord[]> {
  const rows = await getPrisma().albumPart.findMany({
    where: { chatId: BigInt(chatId), mediaGroupId },
    orderBy: { messageId: "asc" },
  });
  return rows.map((r) => ({
    id: r.id,
    chatId: Number(r.chatId),
    mediaGroupId: r.mediaGroupId,
    messageId: r.messageId,
    text: r.text,
    image: (r.image as unknown as ImageEntry | null) ?? null,
    unsupported: r.unsupported,
    sourceTitle: r.sourceTitle,
    msgDate: r.msgDate,
  }));
}

export const deleteAlbumParts = (ids: number[]) =>
  ids.length ? getPrisma().albumPart.deleteMany({ where: { id: { in: ids } } }).then(() => undefined) : Promise.resolve();

export interface AlbumStats {
  count: number;
  /** ms since the NEWEST part arrived */
  idleMs: number;
  /** ms since the OLDEST part arrived */
  ageMs: number;
}

export async function albumStats(chatId: number, mediaGroupId: string): Promise<AlbumStats> {
  const rows = await getPrisma().$queryRaw<{ n: number; idle_ms: number | null; age_ms: number | null }[]>`
    SELECT count(*)::int AS n,
           (EXTRACT(EPOCH FROM (clock_timestamp() - max(received_at))) * 1000)::float8 AS idle_ms,
           (EXTRACT(EPOCH FROM (clock_timestamp() - min(received_at))) * 1000)::float8 AS age_ms
    FROM album_parts WHERE chat_id = ${BigInt(chatId)} AND media_group_id = ${mediaGroupId}`;
  const r = rows[0];
  return { count: r?.n ?? 0, idleMs: r?.idle_ms ?? 0, ageMs: r?.age_ms ?? 0 };
}

/** Groups whose newest part is at least `idleMs` old (their timer-owning invocation is gone). */
export async function staleAlbumGroups(idleMs: number): Promise<{ chatId: number; mediaGroupId: string }[]> {
  const rows = await getPrisma().$queryRaw<{ chat_id: bigint; media_group_id: string }[]>`
    SELECT chat_id, media_group_id FROM album_parts
    GROUP BY chat_id, media_group_id
    HAVING EXTRACT(EPOCH FROM (clock_timestamp() - max(received_at))) * 1000 >= ${idleMs}::float8`;
  return rows.map((r) => ({ chatId: Number(r.chat_id), mediaGroupId: r.media_group_id }));
}
