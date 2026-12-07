/**
 * Update router. Handler ORDER is identical to main.py (first match wins, like PTB group 0):
 *   1. commands            4. private + forwarded       7. private + photo
 *   2. callback queries    5. private + contact         8. private + video/animation/document/audio/voice/sticker
 *   3. channel posts       6. private + text (no command)
 */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import type { Deps } from "../deps";
import type { TgMessage, TgUpdate } from "../types";
import { adminPhotoHandler, adminTextHandler, adminUnsupportedHandler } from "./admin-input";
import { handleCallbackQuery } from "./callbacks";
import { channelPostHandler } from "./channel";
import { COMMAND_HANDLERS } from "./commands";
import { contactIdHandler, forwardedIdHandler } from "./id-tools";

let cachedUsername: string | undefined;

async function botUsername(deps: Deps): Promise<string | undefined> {
  if (cachedUsername) return cachedUsername;
  try {
    cachedUsername = (await deps.bot.getMe()).username;
  } catch (error) {
    logger.warn("get_me_failed", { error: redact(error) });
  }
  return cachedUsername;
}

export function resetBotUsernameForTests(): void {
  cachedUsername = undefined;
}

/** filters.COMMAND: the message starts with a bot_command entity. */
function isCommand(msg: TgMessage): boolean {
  const entity = msg.entities?.[0];
  return Boolean(msg.text && entity && entity.type === "bot_command" && entity.offset === 0);
}

/** CommandHandler semantics: '/cmd' or '/cmd@thisbot' (a command addressed to another bot is ignored). */
async function commandName(deps: Deps, msg: TgMessage): Promise<string | null> {
  if (!isCommand(msg)) return null;
  const entity = msg.entities?.[0] as { length: number };
  const [name, target] = (msg.text as string).slice(1, entity.length).split("@");
  if (target) {
    const me = await botUsername(deps);
    if (!me || me.toLowerCase() !== target.toLowerCase()) return null;
  }
  return (name ?? "").toLowerCase();
}

export async function routeUpdate(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;

  if (msg) {
    const command = await commandName(deps, msg);
    const handler = command ? COMMAND_HANDLERS[command] : undefined;
    if (handler) return handler(deps, update);
  }

  if (update.callback_query) return handleCallbackQuery(deps, update);
  if (update.channel_post) return channelPostHandler(deps, update.channel_post);

  if (msg && msg.chat.type === "private") {
    if (msg.forward_origin) return forwardedIdHandler(deps, update);
    if (msg.contact) return contactIdHandler(deps, update);
    if (msg.text && !isCommand(msg)) return adminTextHandler(deps, update);
    if (msg.photo?.length) return adminPhotoHandler(deps, update);
    const unsupported = ["video", "animation", "document", "audio", "voice", "sticker"];
    if (unsupported.some((k) => msg[k])) return adminUnsupportedHandler(deps, update);
  }
}

/** Never throws: an error is logged (redacted) and the user sees nothing technical. */
export async function handleUpdate(deps: Deps, update: TgUpdate): Promise<{ ok: boolean; error?: string }> {
  try {
    await routeUpdate(deps, update);
    return { ok: true };
  } catch (error) {
    logger.error("update_handler_failed", { updateId: update.update_id, error });
    return { ok: false, error: redact(error) };
  }
}
