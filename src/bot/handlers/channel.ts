/** Channel posts -> single post or album (port of channel_post_handler / _is_source). */
import { logger } from "@/lib/logger";
import type { Deps } from "../deps";
import { parseMessage } from "../posts";
import { handleAlbumPart } from "../services/albums";
import { ingest } from "../services/ingest";
import type { TgChat, TgMessage } from "../types";

export function isSource(deps: Deps, chat: TgChat): boolean {
  const { sourceChannelId, sourceChannelUsername } = deps.config;
  if (sourceChannelId === null && sourceChannelUsername === null) return true;
  if (sourceChannelId !== null && chat.id === sourceChannelId) return true;
  return Boolean(sourceChannelUsername && chat.username && chat.username.toLowerCase() === sourceChannelUsername);
}

export async function channelPostHandler(deps: Deps, msg: TgMessage): Promise<void> {
  if (!isSource(deps, msg.chat)) {
    logger.info("post_ignored_other_channel", { chatId: msg.chat.id });
    return;
  }
  const part = parseMessage(msg);
  if (msg.media_group_id) {
    await handleAlbumPart(deps, msg.chat.id, String(msg.media_group_id), part);
    return;
  }
  await ingest(deps, msg.chat.id, null, [part]);
}
