/**
 * Album (media group) collection WITHOUT in-memory timers.
 *
 * Telegram delivers every album photo as a separate update (parallel webhook calls) and never says
 * when the album ends. So:
 *  1. each part is stored immediately (album_parts);
 *  2. the invocation that stored it sleeps ALBUM_QUIET_SECONDS, then finalizes only if NO newer part
 *     arrived meanwhile (or ALBUM_MAX_WAIT_SECONDS passed since the first part) — measured by
 *     PostgreSQL's clock, so instances with different clocks agree;
 *  3. finalization is idempotent (post.external_id is unique), so two racing finalizers are harmless;
 *  4. sweepAlbums() (every incoming update + daily cron) finalizes groups whose invocation died.
 * A part that arrives after finalization is merged into the still-pending post (mergeLatePart).
 */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { addAlbumPart, albumParts, albumStats, deleteAlbumParts, staleAlbumGroups } from "../db/albums";
import type { Deps } from "../deps";
import type { Part } from "../posts";
import { ingest } from "./ingest";

const TOLERANCE_MS = 50;

export async function finalizeAlbum(deps: Deps, chatId: number, group: string): Promise<boolean> {
  const rows = await albumParts(chatId, group);
  if (!rows.length) return false;
  const parts: Part[] = rows.map((r) => ({
    messageId: r.messageId,
    text: r.text,
    image: r.image,
    unsupported: r.unsupported,
    sourceTitle: r.sourceTitle,
    msgDate: r.msgDate,
  }));
  await ingest(deps, chatId, group, parts);
  await deleteAlbumParts(rows.map((r) => r.id));
  return true;
}

/** Finalizes when the album has been quiet long enough (or is too old). */
export async function finalizeIfQuiet(deps: Deps, chatId: number, group: string): Promise<boolean> {
  const stats = await albumStats(chatId, group);
  if (!stats.count) return false;
  const quiet = stats.idleMs >= deps.config.album.quietMs - TOLERANCE_MS;
  const expired = stats.ageMs >= deps.config.album.maxWaitMs;
  if (!quiet && !expired) return false;
  return finalizeAlbum(deps, chatId, group);
}

export async function handleAlbumPart(deps: Deps, chatId: number, group: string, part: Part): Promise<void> {
  await addAlbumPart({
    chatId,
    mediaGroupId: group,
    messageId: part.messageId,
    text: part.text,
    image: part.image,
    unsupported: part.unsupported,
    sourceTitle: part.sourceTitle,
    msgDate: part.msgDate,
  });
  const { ageMs } = await albumStats(chatId, group);
  const delay = Math.min(deps.config.album.quietMs, Math.max(0, deps.config.album.maxWaitMs - ageMs));
  await deps.sleep(delay);
  await finalizeIfQuiet(deps, chatId, group);
}

/** Safety net: finalizes groups nobody is waiting for any more. */
export async function sweepAlbums(deps: Deps): Promise<number> {
  const groups = await staleAlbumGroups(deps.config.album.quietMs + 1000);
  let done = 0;
  for (const g of groups) {
    try {
      if (await finalizeAlbum(deps, g.chatId, g.mediaGroupId)) done++;
    } catch (error) {
      logger.error("album_sweep_failed", { chatId: g.chatId, group: g.mediaGroupId, error: redact(error) });
    }
  }
  if (done) logger.info("albums_recovered", { count: done });
  return done;
}
