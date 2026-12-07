/** Admin input state: what the admin's next text/photo message means (replaces PTB conversation state). */
import { getPrisma } from "@/lib/prisma";

export interface AdminStateRecord {
  adminId: number;
  postId: number;
  action: string;
  chatId: number | null;
  messageId: number | null;
  lastMediaGroup: string | null;
}

export async function setState(
  adminId: number,
  postId: number,
  action: string,
  chatId: number | null,
  messageId: number | null,
): Promise<void> {
  const data = { postId, action, chatId: chatId === null ? null : BigInt(chatId), messageId, lastMediaGroup: null };
  await getPrisma().adminState.upsert({
    where: { adminId: BigInt(adminId) },
    create: { adminId: BigInt(adminId), ...data },
    update: data,
  });
}

export async function getState(adminId: number): Promise<AdminStateRecord | null> {
  const row = await getPrisma().adminState.findUnique({ where: { adminId: BigInt(adminId) } });
  if (!row) return null;
  return {
    adminId: Number(row.adminId),
    postId: row.postId,
    action: row.action,
    chatId: row.chatId === null ? null : Number(row.chatId),
    messageId: row.messageId,
    lastMediaGroup: row.lastMediaGroup,
  };
}

export const clearState = (adminId: number) =>
  getPrisma().adminState.deleteMany({ where: { adminId: BigInt(adminId) } }).then(() => undefined);

export const clearStatesForPost = (postId: number) =>
  getPrisma().adminState.deleteMany({ where: { postId } }).then(() => undefined);

/**
 * True for exactly ONE of several parallel deliveries of the same album: it should send the reply,
 * the others stay silent (replaces user_data["last_group"]).
 */
export async function claimAlbumReply(adminId: number, group: string): Promise<boolean> {
  const { count } = await getPrisma().adminState.updateMany({
    where: { adminId: BigInt(adminId), OR: [{ lastMediaGroup: null }, { lastMediaGroup: { not: group } }] },
    data: { lastMediaGroup: group },
  });
  return count === 1;
}

/** Sets/clears the last album marker for a regular (non-album) photo. */
export const resetAlbumMarker = (adminId: number) =>
  getPrisma().adminState.updateMany({ where: { adminId: BigInt(adminId) }, data: { lastMediaGroup: null } }).then(() => undefined);
