/** Telegram helpers shared by all handlers (port of the helper section of bot/handlers.py). */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { TelegramApiError } from "@/lib/telegram";
import { allImages } from "../posts";
import { previewFileId } from "@/services/media";
import { setAdminMessage, listUnannounced } from "../db/posts";
import type { PostRecord } from "../db/types";
import type { Deps } from "../deps";
import { categoryNames } from "../services/categories";
import { renderPost, type UiCtx } from "../ui";
import type { Bot, InlineKeyboard, SentMessage } from "../types";

export const isAdmin = (deps: Deps, user: { id: number } | null | undefined): boolean =>
  !!user && deps.config.adminIds.includes(user.id);

export async function answer(bot: Bot, queryId: string, text?: string | null, alert = false): Promise<void> {
  try {
    await bot.answerCallbackQuery(queryId, text ?? null, alert);
  } catch (error) {
    logger.warn("answer_callback_failed", { error: redact(error) });
  }
}

/** Edits a message. 'not modified' counts as success; any other failure -> false. */
export async function editMessage(
  bot: Bot,
  chatId: number | null | undefined,
  messageId: number | null | undefined,
  text: string,
  markup?: InlineKeyboard | null,
  parseMode?: "HTML" | null,
): Promise<boolean> {
  if (chatId === null || chatId === undefined || messageId === null || messageId === undefined) return false;
  try {
    await bot.editMessageText({ chat_id: chatId, message_id: messageId, text, reply_markup: markup, parse_mode: parseMode });
    return true;
  } catch (error) {
    if (error instanceof TelegramApiError && error.isNotModified) return true;
    logger.warn("edit_message_failed", { error: redact(error) });
    return false;
  }
}

export async function safeSend(
  bot: Bot,
  chatId: number,
  text: string,
  markup?: InlineKeyboard | null,
  parseMode?: "HTML" | null,
): Promise<SentMessage | null> {
  try {
    return await bot.sendMessage({ chat_id: chatId, text, reply_markup: markup, parse_mode: parseMode });
  } catch (error) {
    logger.warn("send_message_failed", { error: redact(error) });
    return null;
  }
}

export const notifyAdmin = (deps: Deps, text: string) => safeSend(deps.bot, deps.config.adminId, text);

export async function uiCtx(deps: Deps): Promise<UiCtx> {
  return { names: await categoryNames(), tzOffsetMin: deps.config.tzOffsetMin };
}

/** Shows images with №1, №2... captions (so cover/remove button numbers match). */
export async function sendPreviews(bot: Bot, chatId: number, post: PostRecord): Promise<void> {
  const images = allImages(post)
    .map((img, i): [number, string | null] => [i, previewFileId(img)])
    .filter((x): x is [number, string] => Boolean(x[1]));
  if (!images.length) return;
  try {
    if (images.length === 1) {
      const [i, fid] = images[0] as [number, string];
      await bot.sendPhoto({ chat_id: chatId, photo: fid, caption: `№${i + 1}` });
    } else {
      await bot.sendMediaGroup({
        chat_id: chatId,
        media: images.slice(0, 10).map(([i, fid]) => ({ type: "photo" as const, media: fid, caption: `№${i + 1}` })),
      });
    }
  } catch (error) {
    // a failing preview must not block the buttons
    logger.warn("preview_failed", { postId: post.id, error: redact(error) });
  }
}

/** Sends previews + the button message. Throws if the button message cannot be sent. */
export async function announcePost(deps: Deps, post: PostRecord, chatId?: number): Promise<void> {
  const target = chatId ?? deps.config.adminId;
  await sendPreviews(deps.bot, target, post);
  const [text, markup] = await renderPost(post, await uiCtx(deps));
  const message = await deps.bot.sendMessage({ chat_id: target, text, reply_markup: markup });
  if (target === deps.config.adminId) await setAdminMessage(post.id, message.message_id);
}

/** Posts the admin never saw (announce failed) are sent again. `olderThanMs` skips in-flight ones. */
export async function announceUnsent(deps: Deps, olderThanMs = 0): Promise<number> {
  let sent = 0;
  for (const record of await listUnannounced(olderThanMs)) {
    try {
      await announcePost(deps, record);
      sent++;
    } catch (error) {
      logger.warn("recover_announce_failed", { postId: record.id, error: redact(error) });
    }
  }
  return sent;
}
