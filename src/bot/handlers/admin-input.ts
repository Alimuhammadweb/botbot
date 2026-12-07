/** Admin's private text/photo input: /new steps and edits (port of admin_text_handler & co). */
import { MAX_IMAGES, MAX_TEXT_LEN, MAX_TITLE_LEN } from "../constants";
import { addDraftImage, getPost, transition } from "../db/posts";
import { claimAlbumReply, clearState, getState, resetAlbumMarker, setState } from "../db/state";
import * as S from "../db/types";
import type { Deps } from "../deps";
import { getCategories, categoryNames } from "../services/categories";
import type { TgMessage, TgUpdate } from "../types";
import { categoryErrorScreen, categoryScreen, contentPrompt, editMenuScreen, imagesPrompt } from "../ui";
import { ApiError } from "@/services/website-api";
import { imageEntry } from "@/services/media";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { editMessage, isAdmin, safeSend, uiCtx } from "./common";
import type { PostRecord } from "../db/types";

const reply = (deps: Deps, msg: TgMessage, text: string, markup?: Parameters<typeof safeSend>[3]) =>
  deps.bot.sendMessage({ chat_id: msg.chat.id, text, reply_markup: markup });

async function validate(deps: Deps, msg: TgMessage, value: string, limit: number, what: string): Promise<boolean> {
  if (!value) {
    await reply(deps, msg, `${what} bo'sh bo'lmasligi kerak. Qayta yuboring yoki /cancel.`);
    return false;
  }
  if (value.length > limit) {
    await reply(deps, msg, `${what} ${value.length} belgi; ruxsat etilgani ${limit}. Qisqartirib qayta yuboring yoki /cancel.`);
    return false;
  }
  return true;
}

async function sendCategories(deps: Deps, chatId: number, post: PostRecord): Promise<void> {
  let screen;
  try {
    screen = categoryScreen(post, await getCategories(deps.site, deps.config.categoryCacheMs), 0);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    logger.warn("categories_failed", { status: error.status, error: redact(error.message), detail: redact(error.detail) });
    screen = categoryErrorScreen(post, error.message);
  }
  await safeSend(deps.bot, chatId, screen[0], screen[1]);
}

async function newFlowText(
  deps: Deps,
  msg: TgMessage,
  userId: number,
  state: { action: string },
  post: PostRecord,
): Promise<void> {
  const value = (msg.text ?? "").trim();
  if (state.action === "new_title") {
    if (!(await validate(deps, msg, value, MAX_TITLE_LEN, "Sarlavha"))) return;
    if (!(await transition(post.id, [S.DRAFTING], null, { actor: userId, fields: { title: value } }))) {
      await clearState(userId);
      await reply(deps, msg, "Bu postni hozir tahrirlab bo'lmaydi.");
      return;
    }
    await setState(userId, post.id, "new_content", msg.chat.id, null);
    const [text, markup] = contentPrompt((await getPost(post.id)) as PostRecord);
    await reply(deps, msg, text, markup);
  } else if (state.action === "new_content") {
    if (!(await validate(deps, msg, value, MAX_TEXT_LEN, "Matn"))) return;
    if (!(await transition(post.id, [S.DRAFTING], S.AWAITING_CATEGORY, { actor: userId, fields: { content: value } }))) {
      await clearState(userId);
      await reply(deps, msg, "Bu postni hozir tahrirlab bo'lmaydi.");
      return;
    }
    await clearState(userId);
    await sendCategories(deps, msg.chat.id, (await getPost(post.id)) as PostRecord);
  } else {
    // new_images: an image is expected, not text
    const [text, markup] = imagesPrompt(post, await uiCtx(deps));
    await reply(deps, msg, "🖼 Hozir rasm yuboring yoki pastdagi tugmani bosing.\n\n" + text, markup);
  }
}

export async function adminTextHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  const user = msg?.from;
  if (!msg || !msg.text || !isAdmin(deps, user) || !user) return;

  const state = await getState(user.id);
  if (state === null) {
    await reply(deps, msg, "Menyu uchun /start, yangi post uchun /new ni bosing.");
    return;
  }

  const post = await getPost(state.postId);
  if (state.action.startsWith("new_")) {
    if (post === null || post.status !== S.DRAFTING) {
      await clearState(user.id);
      await reply(deps, msg, "Bu jarayon eskirgan. Yangi post uchun /new ni bosing.");
      return;
    }
    await newFlowText(deps, msg, user.id, state, post);
    return;
  }

  if (post === null || post.status !== S.REVIEWING) {
    await clearState(user.id);
    await reply(deps, msg, "Bu jarayon eskirgan. /pending orqali postni qayta oching.");
    return;
  }

  const value = msg.text.trim();
  let fields;
  if (state.action === "title") {
    if (!(await validate(deps, msg, value, MAX_TITLE_LEN, "Sarlavha"))) return;
    fields = { editedTitle: value };
  } else {
    if (!(await validate(deps, msg, value, MAX_TEXT_LEN, "Matn"))) return;
    fields = { editedContent: value };
  }

  if (!(await transition(post.id, [S.REVIEWING], null, { actor: user.id, fields }))) {
    await clearState(user.id);
    await reply(deps, msg, "Bu postni hozir tahrirlab bo'lmaydi.");
    return;
  }
  await clearState(user.id);
  const [text, markup] = editMenuScreen((await getPost(post.id)) as PostRecord);
  if (!(await editMessage(deps.bot, state.chatId, state.messageId, text, markup))) {
    await reply(deps, msg, text, markup);
  } else {
    await reply(deps, msg, "✅ Saqlandi.");
  }
  logger.info("draft_edited", { postId: post.id, field: state.action });
}

/** The admin's photo in a private chat: accepted only at the image step of /new. */
export async function adminPhotoHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  const user = msg?.from;
  if (!msg || !msg.photo?.length || !isAdmin(deps, user) || !user) return;

  const state = await getState(user.id);
  const post = state && state.action === "new_images" ? await getPost(state.postId) : null;
  if (post === null || post.status !== S.DRAFTING) {
    await reply(
      deps,
      msg,
      "Rasm qabul qilish uchun avval /new orqali yangi post yarating (sarlavha, matn va kategoriyadan keyin rasm so'raladi).",
    );
    return;
  }

  const outcome = await addDraftImage(post.id, imageEntry(msg.photo, msg.message_id), MAX_IMAGES);
  const group = msg.media_group_id ?? null;
  if (group) {
    // parallel deliveries of one album: only the first one answers
    const first = await claimAlbumReply(user.id, group);
    if (outcome === "added" && !first) return;
  } else {
    await resetAlbumMarker(user.id);
  }
  const note =
    {
      duplicate: "ℹ️ Bu rasm allaqachon qo'shilgan.",
      full: `⚠️ Maksimal ${MAX_IMAGES} ta rasm qabul qilinadi; bu rasm qo'shilmadi.`,
      closed: "⚠️ Bu post endi rasm qabul qilmaydi.",
      added: "✅ Rasm qabul qilindi.",
    }[outcome];
  const [text, markup] = imagesPrompt((await getPost(post.id)) as PostRecord, await uiCtx(deps));
  await reply(deps, msg, `${note}\n\n${text}`, markup);
}

export async function adminUnsupportedHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  if (!msg || !isAdmin(deps, msg.from)) return;
  await reply(
    deps,
    msg,
    "⚠️ Bot faqat matn va rasm (JPEG, PNG, WebP) qabul qiladi. Video, GIF, hujjat, audio va stikerlar saytga yuborilmaydi.",
  );
}
// categoryNames is re-exported for callers that need labels after a cache refresh
export { categoryNames };
