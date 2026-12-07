/** Slash commands (port of the command handlers in bot/handlers.py). */
import { NOT_ADMIN_TEXT } from "../constants";
import { abandonDrafts, createDraft, releaseWorkflows } from "../db/posts";
import { clearState, getState, setState } from "../db/state";
import type { Deps } from "../deps";
import { HELP_TEXT, listScreen, mainMenu, statsText, titlePrompt } from "../ui";
import type { TgUpdate } from "../types";
import { logger } from "@/lib/logger";
import { isAdmin } from "./common";
import { idHandler } from "./id-tools";

/** Clears state, abandons old drafts, creates a draft and asks for the title (step 1/4). */
export async function beginNewPost(deps: Deps, userId: number, chatId: number): Promise<void> {
  await clearState(userId);
  await abandonDrafts(userId);
  const post = await createDraft(userId, chatId);
  await setState(userId, post.id, "new_title", chatId, null);
  const [text, markup] = titlePrompt(post);
  await deps.bot.sendMessage({ chat_id: chatId, text, reply_markup: markup });
  logger.info("draft_created", { postId: post.id, admin: userId });
}

type CommandHandler = (deps: Deps, update: TgUpdate) => Promise<void>;

const say = (deps: Deps, update: TgUpdate, text: string, markup?: Parameters<Deps["bot"]["sendMessage"]>[0]["reply_markup"]) =>
  deps.bot.sendMessage({ chat_id: (update.message as NonNullable<TgUpdate["message"]>).chat.id, text, reply_markup: markup });

const start: CommandHandler = async (deps, update) => {
  const user = update.message?.from;
  if (!user) return;
  if (!isAdmin(deps, user)) {
    await say(deps, update, `Assalomu alaykum, ${user.first_name}! 👋\n\nSizning Telegram ID'ingiz: ${user.id}\n\nBu bot faqat administrator uchun.`);
    return;
  }
  const [text, markup] = await mainMenu();
  await say(deps, update, text, markup);
};

const newPost: CommandHandler = async (deps, update) => {
  const user = update.message?.from;
  if (!user) return;
  if (!isAdmin(deps, user)) return void (await say(deps, update, NOT_ADMIN_TEXT));
  await beginNewPost(deps, user.id, (update.message as NonNullable<TgUpdate["message"]>).chat.id);
};

const help: CommandHandler = async (deps, update) => {
  if (!isAdmin(deps, update.message?.from)) return void (await say(deps, update, NOT_ADMIN_TEXT));
  await say(deps, update, HELP_TEXT);
};

const list = (kind: "pending" | "failed"): CommandHandler => async (deps, update) => {
  if (!isAdmin(deps, update.message?.from)) return;
  const [text, markup] = await listScreen(kind, 0);
  await say(deps, update, text, markup);
};

const stats: CommandHandler = async (deps, update) => {
  if (!isAdmin(deps, update.message?.from)) return;
  await say(deps, update, await statsText());
};

/** Stops the current process: pending text input is cleared, open workflows are released. */
const cancel: CommandHandler = async (deps, update) => {
  const user = update.message?.from;
  if (!user || !isAdmin(deps, user)) return;
  const hadState = (await getState(user.id)) !== null;
  await clearState(user.id);
  const released = await releaseWorkflows(user.id);
  if (released.length) {
    await say(deps, update, `✅ Jarayon bekor qilindi (${released.length} ta post). Kanaldan kelgan postlar kutish holatiga qaytdi: /pending`);
  } else if (hadState) {
    await say(deps, update, "✅ Kiritish bekor qilindi.");
  } else {
    await say(deps, update, "Bekor qilinadigan jarayon yo'q.");
  }
};

export const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  start,
  new: newPost,
  help,
  pending: list("pending"),
  failed: list("failed"),
  stats,
  cancel,
  id: idHandler,
};
