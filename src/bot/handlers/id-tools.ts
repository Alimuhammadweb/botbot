/** /id, forwarded-message and contact ID helpers for adding new administrators. */
import type { Deps } from "../deps";
import { getState } from "../db/state";
import type { TgMessage, TgUpdate, TgUser } from "../types";
import { adminPhotoHandler, adminTextHandler } from "./admin-input";
import { isAdmin } from "./common";

export function idHowto(): string {
  return (
    "ℹ️ <b>Boshqa odamni administrator qilish</b>\n\n" +
    "Uning Telegram ID raqamini olishning 3 ta oson yo'li:\n\n" +
    "1️⃣ U kishi shu botga kirib, <code>/id</code> yuborsin — bot ID'sini yozib beradi.\n" +
    "2️⃣ Uning biror xabarini shu yerga <b>forward</b> qiling.\n" +
    "3️⃣ Uning <b>kontaktini</b> shu yerga yuboring (📎 → Kontakt).\n\n" +
    "Raqam chiqqach, uni bosib nusxa oling va administratorlar ro'yxatiga " +
    "(<code>ADMIN_IDS</code>) vergul bilan qo'shing, so'ng botni qayta ishga tushiring."
  );
}

export const ownIdText = (user: { id: number }): string =>
  `🆔 Sizning Telegram ID'ingiz: <code>${user.id}</code>\n(Bosib nusxa oling.)`;

export const escapeHtml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function userIdText(user: TgUser): string {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Foydalanuvchi";
  const username = user.username ? ` (@${user.username})` : "";
  return (
    `🆔 <b>${escapeHtml(name)}</b>${username}\nTelegram ID: <code>${user.id}</code>\n\n` +
    "Raqamni bosib nusxa oling va administratorlar ro'yxatiga (<code>ADMIN_IDS</code>) qo'shing."
  );
}

const html = (deps: Deps, msg: TgMessage, text: string) =>
  deps.bot.sendMessage({ chat_id: msg.chat.id, text, parse_mode: "HTML" });

/** /id — EVERYONE gets their own ID (a new admin sends this command). */
export async function idHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  const user = msg?.from;
  if (!msg || !user) return;
  let text = ownIdText(user);
  if (isAdmin(deps, user)) text += "\n\n" + idHowto();
  await html(deps, msg, text);
}

/**
 * The admin forwarded a message -> the sender's ID. If the admin is currently entering text/photo
 * (title, text edit, image step) the forward is treated as normal input instead.
 */
export async function forwardedIdHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  const user = msg?.from;
  if (!msg || !user || !isAdmin(deps, user)) return;

  if ((await getState(user.id)) !== null) {
    if (msg.text) await adminTextHandler(deps, update);
    else if (msg.photo?.length) await adminPhotoHandler(deps, update);
    return;
  }

  const origin = msg.forward_origin;
  const sender = origin?.sender_user;
  const hiddenName = origin?.sender_user_name;
  if (sender) await html(deps, msg, userIdText(sender));
  else if (hiddenName) {
    await html(
      deps,
      msg,
      `⚠️ <b>${escapeHtml(hiddenName)}</b> forward qilingan xabarlarda o'z ID'sini yashirgan (Telegram maxfiylik sozlamasi).\n\n` +
        "Boshqa yo'l: u kishi shu botga kirib <code>/id</code> yuborsin yoki uning kontaktini shu yerga yuboring.",
    );
  } else {
    await html(
      deps,
      msg,
      "ℹ️ Bu xabar odam tomonidan emas (kanal yoki guruhdan) forward qilingan. " +
        "Odamning ID'sini olish uchun uning shaxsiy xabarini forward qiling yoki <code>/id</code> yuborishini so'rang.",
    );
  }
}

export async function contactIdHandler(deps: Deps, update: TgUpdate): Promise<void> {
  const msg = update.message;
  if (!msg || !isAdmin(deps, msg.from) || !msg.contact) return;
  const contact = msg.contact;
  if (contact.user_id) {
    const name = [contact.first_name, contact.last_name].filter(Boolean).join(" ") || "Kontakt";
    await html(
      deps,
      msg,
      `🆔 <b>${escapeHtml(name)}</b>\nTelegram ID: <code>${contact.user_id}</code>\n\n` +
        "Raqamni bosib nusxa oling va administratorlar ro'yxatiga (<code>ADMIN_IDS</code>) qo'shing.",
    );
  } else {
    await html(
      deps,
      msg,
      "⚠️ Bu kontakt Telegram foydalanuvchisiga bog'lanmagan, ID topilmadi. U kishi botga kirib <code>/id</code> yuborsin.",
    );
  }
}
