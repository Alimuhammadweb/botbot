/** Channel posts -> database -> admin notification (port of ingest / merge_late_part). */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { appendImage, createPost, getByExternalId, getPost } from "../db/posts";
import * as S from "../db/types";
import type { Deps } from "../deps";
import { announcePost, editMessage, notifyAdmin, uiCtx } from "../handlers/common";
import { allImages, assemble, unsupportedLabel, type Assembled, type Part } from "../posts";
import { renderPost } from "../ui";

export async function ingest(deps: Deps, chatId: number, group: string | null, parts: Part[]): Promise<void> {
  const assembled = assemble(chatId, group, parts);

  if (assembled === null) {
    const kinds = [...new Set(parts.map((p) => p.unsupported).filter((k): k is string => Boolean(k)))].sort();
    const names = kinds.map(unsupportedLabel).join(", ") || "noma'lum tur";
    logger.info("post_ignored", { chatId, kinds });
    await notifyAdmin(
      deps,
      `⚠️ Kanalda qo'llab-quvvatlanmaydigan post (${names}) topildi va e'tiborsiz qoldirildi.\n\n` +
        "Bot faqat matn va rasmlarni (JPEG, PNG, WebP) qabul qiladi.",
    );
    return;
  }

  const record = await createPost({
    externalId: assembled.externalId,
    chatId,
    messageId: assembled.messageId,
    title: assembled.title,
    content: assembled.content,
    media: assembled.media,
    mediaGroupId: assembled.mediaGroupId,
    sourceTitle: assembled.sourceTitle,
    sourceDate: assembled.sourceDate,
    notes: assembled.notes.join("\n") || null,
    idempotencyKey: assembled.idempotencyKey,
  });

  if (record === null) {
    await mergeLatePart(deps, assembled);
    return;
  }

  logger.info("post_received", { postId: record.id, externalId: assembled.externalId, images: assembled.images.length, album: Boolean(group) });
  try {
    await announcePost(deps, record);
  } catch (error) {
    // The post is stored; /pending or the maintenance sweep delivers it to the admin later.
    logger.warn("announce_failed", { postId: record.id, error: redact(error) });
  }
}

/** A late album image: added to the post while it is still 'pending', otherwise the admin is told. */
export async function mergeLatePart(deps: Deps, assembled: Assembled): Promise<void> {
  const existing = await getByExternalId(assembled.externalId);
  if (existing === null || !assembled.mediaGroupId) {
    logger.info("duplicate_post_ignored", { externalId: assembled.externalId });
    return;
  }
  const known = new Set(allImages(existing).map((i) => i.file_unique_id));
  const fresh = assembled.images.filter((i) => !known.has(i.file_unique_id));
  if (!fresh.length) return;

  if (existing.status !== S.PENDING) {
    await notifyAdmin(
      deps,
      `⚠️ #${existing.id} albomiga kech ${fresh.length} ta rasm keldi, lekin post allaqachon ko'rib chiqilmoqda — yangi rasmlar qo'shilmadi.`,
    );
    return;
  }
  for (const image of fresh) await appendImage(existing.id, image, assembled.content);
  const updated = await getPost(existing.id);
  logger.info("album_late_part_merged", { postId: existing.id, added: fresh.length });
  if (updated && updated.status === S.PENDING) {
    const [text, markup] = await renderPost(updated, await uiCtx(deps));
    await editMessage(deps.bot, deps.config.adminId, updated.adminMessageId, text, markup);
  }
}
