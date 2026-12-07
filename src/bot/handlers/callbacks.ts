/**
 * Inline-button callbacks (port of the callback section of bot/handlers.py).
 *
 * Safety rules (unchanged):
 *  - the administrator is checked on EVERY callback (callback data is never trusted);
 *  - every state change is an atomic compare-and-set (transition): a double click, a second admin or
 *    a stale screen never executes anything twice;
 *  - after every action the screen is redrawn from the CURRENT database state.
 */
import { NO_RIGHTS_TEXT } from "../constants";
import { getPost, transition } from "../db/posts";
import { clearState, clearStatesForPost, setState } from "../db/state";
import * as S from "../db/types";
import type { PostRecord } from "../db/types";
import type { Deps } from "../deps";
import { allImages, effectiveText, excludedIndexes } from "../posts";
import { getCategories } from "../services/categories";
import { publish } from "../services/publisher";
import type { InlineKeyboard, TgCallbackQuery, TgUpdate } from "../types";
import * as ui from "../ui";
import { ApiError } from "@/services/website-api";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { beginNewPost } from "./commands";
import { announcePost, answer, editMessage, isAdmin, safeSend, sendPreviews, uiCtx } from "./common";
import { idHowto, ownIdText } from "./id-tools";

const POST_CALLBACK = /^([a-z]{1,4}):(\d{1,12})(?::([A-Za-z0-9_-]{1,32}))?$/;

// ---- menu and lists ---------------------------------------------------------------------------

export async function menuCallback(deps: Deps, query: TgCallbackQuery): Promise<void> {
  if (!isAdmin(deps, query.from)) return answer(deps.bot, query.id, NO_RIGHTS_TEXT, true);
  await answer(deps.bot, query.id);
  if (!query.message) return;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const action = (query.data ?? "").split(":")[1] ?? "";
  let parseMode: "HTML" | null = null;
  let screen: ui.Screen;

  if (action === "new") return beginNewPost(deps, query.from.id, chatId);
  if (action === "pending") screen = await ui.listScreen("pending", 0);
  else if (action === "failed") screen = await ui.listScreen("failed", 0);
  else if (action === "stats") screen = [await ui.statsText(), ui.menuOnly()];
  else if (action === "help") screen = [ui.HELP_TEXT, ui.menuOnly()];
  else if (action === "id") {
    screen = [ownIdText(query.from) + "\n\n" + idHowto(), ui.menuOnly()];
    parseMode = "HTML";
  } else if (action === "menu") screen = await ui.mainMenu();
  else return;
  await editMessage(deps.bot, chatId, messageId, screen[0], screen[1], parseMode);
}

export async function listCallback(deps: Deps, query: TgCallbackQuery): Promise<void> {
  if (!isAdmin(deps, query.from)) return answer(deps.bot, query.id, NO_RIGHTS_TEXT, true);
  await answer(deps.bot, query.id);
  if (!query.message) return;
  const [, kind, page] = (query.data ?? "").split(":");
  const [text, markup] = await ui.listScreen(kind as "pending" | "failed", Number(page));
  await editMessage(deps.bot, query.message.chat.id, query.message.message_id, text, markup);
}

/** Buttons of the very old bot version ('approve:<id>' / 'reject:<id>'): redirected to the new menu. */
export async function legacyCallback(deps: Deps, query: TgCallbackQuery): Promise<void> {
  if (!isAdmin(deps, query.from)) return answer(deps.bot, query.id, NO_RIGHTS_TEXT, true);
  const postId = Number((query.data ?? "x:0").split(":")[1]);
  const post = await getPost(postId);
  if (post === null || !S.OPEN_OR_FAILED.includes(post.status as S.PostStatus)) {
    return answer(deps.bot, query.id, "Bu post endi kutilmayapti.", true);
  }
  await answer(deps.bot, query.id, "Eski tugma. Yangi menyu yuborildi.");
  await announcePost(deps, post, query.message?.chat.id);
}

// ---- post actions -----------------------------------------------------------------------------

interface Ctx {
  deps: Deps;
  query: TgCallbackQuery;
  adminId: number;
  post: PostRecord;
  arg: string | null;
  chatId: number;
  messageId: number;
}
type Action = (c: Ctx) => Promise<void>;

async function render(c: Ctx, text: string, markup: InlineKeyboard | null): Promise<void> {
  if (!(await editMessage(c.deps.bot, c.chatId, c.messageId, text, markup))) {
    await safeSend(c.deps.bot, c.chatId, text, markup);
  }
}

async function showCategories(c: Ctx, post: PostRecord, page: number, force = false): Promise<void> {
  let screen: ui.Screen;
  try {
    const categories = await getCategories(c.deps.site, c.deps.config.categoryCacheMs, force);
    screen = ui.categoryScreen(post, categories, page);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    logger.warn("categories_failed", { status: error.status, error: redact(error.message), detail: redact(error.detail) });
    screen = ui.categoryErrorScreen(post, error.message);
  }
  await render(c, screen[0], screen[1]);
}

/** Draws the screen for the post's CURRENT status. */
async function show(c: Ctx, post?: PostRecord | null, page = 0): Promise<void> {
  const fresh = post ?? (await getPost(c.post.id));
  if (fresh === null) return render(c, "⚠️ Bu post bazada topilmadi.", null);
  if (fresh.status === S.AWAITING_CATEGORY) return showCategories(c, fresh, page);
  const [text, markup] = await ui.renderPost(fresh, await uiCtx(c.deps));
  await render(c, text, markup);
}

/** The action does not fit the current status (re-press, stale screen): show the current state. */
async function stale(c: Ctx): Promise<void> {
  const fresh = await getPost(c.post.id);
  const toast =
    ({
      [S.SENDING]: "Bu post hozir yuborilmoqda, kuting...",
      [S.SENT]: "Bu post allaqachon saytda nashr etilgan.",
      [S.CANCELLED]: "Bu post bekor qilingan.",
      [S.SKIPPED]: "Bu post o'tkazib yuborilgan.",
    } as Record<string, string>)[fresh?.status ?? ""] ?? "Bu tugma eskirgan — joriy holat ko'rsatildi.";
  await answer(c.deps.bot, c.query.id, toast);
  await show(c, fresh);
}

/** Atomic transition + redraw. If the transition does not apply -> stale screen. */
async function step(
  c: Ctx,
  expected: readonly string[],
  newStatus: string | null,
  toast?: string | null,
  fields?: Parameters<typeof transition>[3] extends infer O ? (O extends { fields?: infer F } ? F : never) : never,
): Promise<boolean> {
  if (!(await transition(c.post.id, expected, newStatus, { actor: c.adminId, fields }))) {
    await stale(c);
    return false;
  }
  await answer(c.deps.bot, c.query.id, toast);
  await show(c);
  return true;
}

const actStart: Action = (c) => step(c, [S.PENDING], S.AWAITING_CATEGORY).then(() => undefined);

const actCancel: Action = async (c) => {
  if (await step(c, S.OPEN_OR_FAILED, S.CANCELLED, "Bekor qilindi. Saytga yuborilmadi.")) {
    await clearStatesForPost(c.post.id);
    logger.info("post_cancelled", { postId: c.post.id, admin: c.adminId });
  }
};

const actSkip: Action = async (c) => {
  if (await step(c, [S.PENDING], S.SKIPPED, "O'tkazib yuborildi.")) {
    logger.info("post_skipped", { postId: c.post.id, admin: c.adminId });
  }
};

const actObsolete: Action = stale; // old language buttons (the language step was removed)

const actChangeCategory: Action = (c) => step(c, [S.AWAITING_CONFIRMATION], S.AWAITING_CATEGORY).then(() => undefined);

const actCategoryPage: Action = async (c) => {
  if (c.post.status !== S.AWAITING_CATEGORY) return stale(c);
  await answer(c.deps.bot, c.query.id);
  await showCategories(c, c.post, Number(c.arg || 0));
};

const actCategoryRefresh: Action = async (c) => {
  if (c.post.status !== S.AWAITING_CATEGORY) return stale(c);
  await answer(c.deps.bot, c.query.id, "Yangilanmoqda...");
  await showCategories(c, c.post, Number(c.arg || 0), true);
};

const actCategoryPick: Action = async (c) => {
  if (c.post.status !== S.AWAITING_CATEGORY) return stale(c);
  const wanted = Number(c.arg ?? "");
  if (!/^\d+$/.test(c.arg ?? "")) return answer(c.deps.bot, c.query.id, "Noto'g'ri kategoriya.", true);

  let chosen;
  try {
    // refreshed on every pick: a deleted/inactive category can never be chosen
    const categories = await getCategories(c.deps.site, c.deps.config.categoryCacheMs, true);
    chosen = categories.find((x) => x.id === wanted);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    await answer(c.deps.bot, c.query.id, "Kategoriyalarni yuklab bo'lmadi.", true);
    const [text, markup] = ui.categoryErrorScreen(c.post, error.message);
    return render(c, text, markup);
  }
  if (!chosen) {
    await answer(c.deps.bot, c.query.id, "Bu kategoriya saytda endi mavjud emas. Ro'yxat yangilandi.", true);
    return showCategories(c, c.post, 0);
  }

  // the category KEY is stored, not its name
  if (S.isCreated(c.post)) {
    // /new flow: the next step is the image
    if (!(await transition(c.post.id, [S.AWAITING_CATEGORY], S.DRAFTING, { actor: c.adminId, fields: { categoryKey: chosen.key } }))) {
      return stale(c);
    }
    await setState(c.adminId, c.post.id, "new_images", c.chatId, null);
    await answer(c.deps.bot, c.query.id);
    return show(c);
  }
  await step(c, [S.AWAITING_CATEGORY], S.AWAITING_CONFIRMATION, null, { categoryKey: chosen.key });
};

const actBack: Action = async (c) => {
  const status = c.post.status;
  if (status === S.AWAITING_CATEGORY) {
    if (S.isCreated(c.post)) {
      // back to the text step
      if (await transition(c.post.id, [status], S.DRAFTING, { actor: c.adminId })) {
        await setState(c.adminId, c.post.id, "new_content", c.chatId, null);
        await answer(c.deps.bot, c.query.id);
        await show(c);
      } else await stale(c);
    } else {
      await step(c, [status], S.PENDING, null, { adminId: null, categoryKey: null });
    }
  } else if (status === S.REVIEWING) {
    await clearState(c.adminId);
    await step(c, [status], S.AWAITING_CONFIRMATION);
  } else {
    await stale(c);
  }
};

const actImagesDone: Action = async (c) => {
  const post = c.post;
  if (post.status !== S.DRAFTING || !post.categoryKey || !effectiveText(post)) return stale(c);
  if (!(await transition(c.post.id, [S.DRAFTING], S.AWAITING_CONFIRMATION, { actor: c.adminId }))) return stale(c);
  await clearState(c.adminId);
  await answer(c.deps.bot, c.query.id);
  const fresh = (await getPost(c.post.id)) as PostRecord;
  await sendPreviews(c.deps.bot, c.chatId, fresh);
  const [text, markup] = ui.confirmationScreen(fresh, await uiCtx(c.deps));
  await safeSend(c.deps.bot, c.chatId, text, markup);
};

const actEditMenu: Action = async (c) => {
  await clearState(c.adminId);
  await step(c, [S.AWAITING_CONFIRMATION, S.REVIEWING], S.REVIEWING);
};

const editInput = (field: "title" | "text"): Action => async (c) => {
  if (c.post.status !== S.REVIEWING) return stale(c);
  await setState(c.adminId, c.post.id, field, c.chatId, c.messageId);
  await answer(c.deps.bot, c.query.id);
  const [text, markup] = ui.inputPromptScreen(c.post, field);
  await render(c, text, markup);
};

const actCoverMenu: Action = async (c) => {
  if (c.post.status !== S.REVIEWING) return stale(c);
  await answer(c.deps.bot, c.query.id);
  await sendPreviews(c.deps.bot, c.chatId, c.post);
  const [text, markup] = ui.coverScreen(c.post);
  await render(c, text, markup);
};

const actRemoveMenu: Action = async (c) => {
  if (c.post.status !== S.REVIEWING) return stale(c);
  await answer(c.deps.bot, c.query.id);
  await sendPreviews(c.deps.bot, c.chatId, c.post);
  const [text, markup] = ui.removeScreen(c.post);
  await render(c, text, markup);
};

function indexArg(c: Ctx): number | null {
  if (!/^\d+$/.test(c.arg ?? "")) return null;
  const index = Number(c.arg);
  return index >= 0 && index < allImages(c.post).length ? index : null;
}

const actCoverSet: Action = async (c) => {
  const index = indexArg(c);
  if (index === null || excludedIndexes(c.post).has(index)) {
    return answer(c.deps.bot, c.query.id, "Bu rasm tanlanmagan yoki olib tashlangan.", true);
  }
  if (await transition(c.post.id, [S.REVIEWING], null, { actor: c.adminId, fields: { coverIndex: index } })) {
    await answer(c.deps.bot, c.query.id, `Muqova: №${index + 1}`);
    const [text, markup] = ui.coverScreen((await getPost(c.post.id)) as PostRecord);
    await render(c, text, markup);
  } else await stale(c);
};

const actRemoveToggle: Action = async (c) => {
  const index = indexArg(c);
  if (index === null) return answer(c.deps.bot, c.query.id, "Noto'g'ri rasm.", true);
  const skip = excludedIndexes(c.post);
  if (skip.has(index)) skip.delete(index);
  else skip.add(index);
  const sorted = [...skip].sort((a, b) => a - b);
  if (await transition(c.post.id, [S.REVIEWING], null, { actor: c.adminId, fields: { excludedImages: sorted.length ? sorted : null } })) {
    await answer(c.deps.bot, c.query.id);
    const [text, markup] = ui.removeScreen((await getPost(c.post.id)) as PostRecord);
    await render(c, text, markup);
  } else await stale(c);
};

const actResetEdits: Action = async (c) => {
  const ok = await transition(c.post.id, [S.REVIEWING], null, {
    actor: c.adminId,
    fields: { editedTitle: null, editedContent: null, excludedImages: null, coverIndex: 0 },
  });
  if (ok) {
    await answer(c.deps.bot, c.query.id, "Asl holatga qaytarildi.");
    await show(c);
  } else await stale(c);
};

/** 🚀 Publish: atomic claim (double click publishes once) -> upload -> result screen. */
const actConfirm: Action = async (c) => {
  const post = c.post;
  if (post.status === S.AWAITING_CONFIRMATION) {
    let problem: string | null = null;
    if (!post.categoryKey) problem = "Avval kategoriyani tanlang.";
    else if (!effectiveText(post)) problem = "Matn bo'sh. «🛠 Tahrirlash» orqali matn kiriting.";
    else if (!(post.editedTitle || post.title || "").trim()) problem = "Sarlavha bo'sh. «🛠 Tahrirlash» orqali sarlavha kiriting.";
    if (problem) return answer(c.deps.bot, c.query.id, problem, true);
  }

  if (!(await transition(c.post.id, [S.AWAITING_CONFIRMATION], S.SENDING, { actor: c.adminId, incAttempts: true }))) {
    return stale(c);
  }
  await answer(c.deps.bot, c.query.id, "Nashr etilmoqda...");
  const claimed = (await getPost(c.post.id)) as PostRecord;
  const [t0, m0] = await ui.renderPost(claimed, await uiCtx(c.deps));
  await render(c, t0, m0);
  logger.info("publish_started", { postId: c.post.id, admin: c.adminId, attempt: claimed.attempts, category: claimed.categoryKey });

  const outcome = await publish(c.deps, c.post.id);
  const fresh = (await getPost(c.post.id)) as PostRecord;
  const [text, markup] = outcome.ok ? ui.sentScreen(fresh, await uiCtx(c.deps), outcome.result) : ui.failedScreen(fresh);
  await render(c, text, markup);
};

/** 🔁 Retry (failed -> confirmation screen, or category step if none was chosen). */
const actRetry: Action = async (c) => {
  await step(c, [S.FAILED], c.post.categoryKey ? S.AWAITING_CONFIRMATION : S.AWAITING_CATEGORY);
};

const actView: Action = async (c) => {
  await answer(c.deps.bot, c.query.id);
  if (S.OPEN_OR_FAILED.includes(c.post.status as S.PostStatus)) await announcePost(c.deps, c.post, c.chatId);
  else await show(c, c.post);
};

const actNoop: Action = async (c) => {
  await answer(c.deps.bot, c.query.id);
};

export const ACTIONS: Record<string, Action> = {
  y: actStart, x: actCancel, s: actSkip, l: actObsolete, chl: actObsolete, dn: actImagesDone,
  chc: actChangeCategory, c: actCategoryPage, rf: actCategoryRefresh, k: actCategoryPick, b: actBack,
  e: actEditMenu, et: editInput("title"), ex: editInput("text"), ec: actCoverMenu, ed: actRemoveMenu,
  cv: actCoverSet, rm: actRemoveToggle, rs: actResetEdits, ok: actConfirm, rt: actRetry, v: actView, noop: actNoop,
};
/** Another admin's post can only be viewed. */
const READ_ONLY_ACTIONS = new Set(["v", "noop"]);

export async function postCallback(deps: Deps, query: TgCallbackQuery): Promise<void> {
  // 1) administrator
  if (!isAdmin(deps, query.from)) {
    logger.warn("unauthorized_callback", { user: query.from.id });
    return answer(deps.bot, query.id, NO_RIGHTS_TEXT, true);
  }

  // 2) data format
  const match = POST_CALLBACK.exec(query.data ?? "");
  const handler = match ? ACTIONS[match[1] as string] : undefined;
  if (!match || !handler) return answer(deps.bot, query.id, "Noto'g'ri tugma ma'lumoti.", true);
  const action = match[1] as string;
  const postId = Number(match[2]);
  const arg = match[3] ?? null;

  try {
    const post = await getPost(postId);
    if (post === null) {
      await answer(deps.bot, query.id, "Post bazada topilmadi.", true);
      if (query.message) await editMessage(deps.bot, query.message.chat.id, query.message.message_id, "⚠️ Bu post bazada topilmadi.");
      return;
    }

    // 3) another administrator is working on this post
    if (post.adminId && post.adminId !== query.from.id && !READ_ONLY_ACTIONS.has(action) && !S.TERMINAL.includes(post.status as S.PostStatus)) {
      return answer(deps.bot, query.id, "Bu postni boshqa administrator ko'rib chiqmoqda.", true);
    }
    if (!query.message) throw new Error("callback without message");

    await handler({
      deps, query, adminId: query.from.id, post, arg,
      chatId: query.message.chat.id, messageId: query.message.message_id,
    });
  } catch (error) {
    logger.error("callback_failed", { data: redact(query.data), error });
    await answer(deps.bot, query.id, "Kutilmagan xato. Qayta urinib ko'ring.", true);
  }
}

/** Router entry: pattern order identical to main.py (menu, list, legacy, then everything else). */
export async function handleCallbackQuery(deps: Deps, update: TgUpdate): Promise<void> {
  const query = update.callback_query;
  if (!query) return;
  const data = query.data ?? "";
  if (/^m:[a-z]+$/.test(data)) return menuCallback(deps, query);
  if (/^lp:(pending|failed):\d+$/.test(data)) return listCallback(deps, query);
  if (/^(approve|reject):\d+$/.test(data)) return legacyCallback(deps, query);
  return postCallback(deps, query);
}
