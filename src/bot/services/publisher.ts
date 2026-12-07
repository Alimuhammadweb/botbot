/** Publishes a confirmed post: prepare images -> website call -> persist the result (port of bot/publisher.py). */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { TelegramError } from "@/lib/telegram";
import { getPost, markFailed, markSent } from "../db/posts";
import { SENDING } from "../db/types";
import type { Deps } from "../deps";
import { coverPosition, effectiveText, effectiveTitle, included } from "../posts";
import { MAX_IMAGE_BYTES } from "../constants";
import { ImageError, isUnsupportedMedia, prepareImages } from "@/services/media";
import { ApiError, type PublishResult } from "@/services/website-api";

export interface Outcome {
  ok: boolean;
  result?: PublishResult;
  error?: string;
}

async function fail(postId: number, message: string, detail = ""): Promise<Outcome> {
  await markFailed(postId, redact(message));
  logger.warn("publish_failed", { postId, error: redact(message), detail: redact(detail) });
  return { ok: false, error: message };
}

/**
 * The post must be in 'sending' (the caller claimed it atomically). The outcome is written to the
 * database: 'sent' (with article_id) or 'failed' (with last_error).
 */
export async function publish(deps: Deps, postId: number): Promise<Outcome> {
  const post = await getPost(postId);
  if (post === null || post.status !== SENDING) return { ok: false, error: "Post yuborish holatida emas." };
  if (!post.adminId) return fail(postId, "Postga administrator biriktirilmagan.");

  const deadline = Date.now() + deps.config.api.publishDeadlineMs;
  let result: PublishResult;
  let imageCount = 0;
  try {
    if (isUnsupportedMedia(post.media)) {
      throw new ImageError("Bu postdagi media turi qo'llab-quvvatlanmaydi (faqat rasm qabul qilinadi).");
    }
    const images = await prepareImages(deps.bot, included(post).map(([, image]) => image), {
      maxImageBytes: MAX_IMAGE_BYTES,
      maxRequestBytes: deps.config.limits.maxRequestBytes,
    });
    imageCount = images.length;
    result = await deps.site.publishPost({
      text: effectiveText(post),
      title: effectiveTitle(post),
      category: post.categoryKey as string,
      images,
      coverIndex: coverPosition(post),
      mediaGroupId: post.mediaGroupId,
      idempotencyKey: post.idempotencyKey || `tg:${post.externalId}`,
      telegramUserId: post.adminId,
      deadline,
    });
  } catch (error) {
    if (error instanceof ImageError) return fail(postId, `Rasm yaroqsiz: ${error.message}`, `ImageError: ${error.message}`);
    if (error instanceof TelegramError) {
      return fail(postId, "Rasmni Telegram'dan yuklab bo'lmadi. Biroz keyin qayta urinib ko'ring.", `Telegram: ${redact(error)}`);
    }
    if (error instanceof ApiError) return fail(postId, error.message, `${error.code} ${error.status} ${error.detail}`);
    logger.error("publish_crashed", { postId, error });
    return fail(postId, `Kutilmagan xato: ${(error as Error)?.name ?? "Error"}`, redact(error));
  }

  // The site accepted it. A DB write failure must NOT turn this into 'failed': a retry would be
  // answered by the site with duplicate:true (Idempotency-Key), so nothing can be duplicated.
  try {
    await markSent(postId, result.articleId, result.status);
  } catch (error) {
    logger.error("post_sent_but_db_write_failed", { postId, articleId: result.articleId, error });
  }
  logger.info("post_sent", { postId, articleId: result.articleId, duplicate: result.duplicate, siteStatus: result.status, images: imageCount });
  return { ok: true, result };
}
