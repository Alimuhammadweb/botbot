"""
Telegram handlerlari.

Kanal postlari  -> bazaga yoziladi -> administratorga "🆕 Yangi post aniqlandi!" xabari.
Administrator   -> /new: sarlavha -> matn -> kategoriya -> rasm -> ko'rib chiqish -> 🚀 Nashr etish -> sayt (darhol e'lon).

Xavfsizlik qoidalari:
- Har bir callback va xabarda administrator tekshiriladi (callback ma'lumotiga ishonilmaydi).
- Har bir holat o'zgarishi bazada ATOMIK bajariladi (`db.transition`): qayta bosilgan tugma,
  ikki administrator yoki eskirgan ekran hech narsani ikki marta bajarmaydi.
- Har qanday amaldan keyin ekran bazadagi JORIY holatdan qayta chiziladi.

Admin ID olish bo'limi:
- /id                      -- har kim o'z Telegram ID'sini oladi.
- Forward qilingan xabar   -- administrator boshqa odamning ID'sini oladi.
- Kontakt yuborish         -- administrator kontakt egasining ID'sini oladi.
- Menyudagi "🆔 ID olish"  -- yo'riqnoma (tugma ui.py'da qo'shiladi, pastdagi izohga qarang).
"""

import asyncio
import json
import logging
import re
import traceback
from dataclasses import dataclass

from telegram import InputMediaPhoto, Update
from telegram.error import BadRequest, Conflict, NetworkError
from telegram.ext import ContextTypes

from bot import db, ui
from bot.albums import AlbumCollector
from bot.api import ApiError
from bot.categories import clear_cache, get_categories
from bot.config import (
    ADMIN_ID, ADMIN_IDS, ALBUM_MAX_WAIT_SECONDS, ALBUM_QUIET_SECONDS, MAX_IMAGES,
    MAX_TITLE_LEN, SOURCE_CHANNEL_ID, SOURCE_CHANNEL_USERNAME, redact,
)
from bot.logging_setup import log_event
from bot.media import forget_images, image_entry, preview_file_id
from bot.posts import (
    Assembled, Part, all_images, assemble, effective_text, excluded_indexes,
    parse_message, unsupported_label,
)
from bot.publisher import publish
from bot.textutil import count_words, join_chunks, text_problem

log = logging.getLogger(__name__)

POST_CALLBACK = re.compile(r"^([a-z]{1,4}):(\d{1,12})(?::([A-Za-z0-9_-]{1,32}))?$")

# Telegram bitta xabarni 4096 belgigacha qabul qiladi. Shunga yaqin xabar uzun matnning
# birinchi bo'lagi bo'lishi mumkin: bunday matn bo'laklarni yig'ish rejimiga o'tadi.
LONG_CHUNK_CHARS = 3500
COLLECT_ACTIONS = ("new_collect", "text_collect", "text_append")
# Bir administratorning matn xabarlari ketma-ket (kelish tartibida) qayta ishlanadi:
# concurrent_updates yoqilgan bo'lsa ham uzun matn bo'laklari bir-biriga xalaqit bermaydi.
_text_locks: dict[int, asyncio.Lock] = {}

NOT_ADMIN_TEXT = "Bu bot faqat administrator uchun."
NO_RIGHTS_TEXT = "Sizda bu amalni bajarish huquqi yo'q!"


def is_admin(user) -> bool:
    return user is not None and user.id in ADMIN_IDS


# ==============================================================================
# TELEGRAM YORDAMCHILARI
# ==============================================================================

async def _answer(query, text: str | None = None, alert: bool = False) -> None:
    try:
        await query.answer(text, show_alert=alert)
    except Exception as error:  # noqa: BLE001
        log.warning("query.answer xatosi: %s", redact(repr(error)))


async def _edit(bot, chat_id: int | None, message_id: int | None, text: str, markup=None,
                parse_mode: str | None = None) -> bool:
    """Xabarni tahrirlaydi. 'not modified' -- muvaffaqiyat; boshqa xatolarda False."""
    if chat_id is None or message_id is None:
        return False
    try:
        await bot.edit_message_text(
            chat_id=chat_id, message_id=message_id, text=text, reply_markup=markup,
            parse_mode=parse_mode,
        )
        return True
    except BadRequest as error:
        if "not modified" in str(error).lower():
            return True
        log.warning("xabarni tahrirlashda xato: %s", redact(repr(error)))
    except Exception as error:  # noqa: BLE001
        log.warning("xabarni tahrirlashda xato: %s", redact(repr(error)))
    return False


async def _safe_send(bot, chat_id: int, text: str, markup=None, parse_mode: str | None = None):
    try:
        return await bot.send_message(
            chat_id=chat_id, text=text, reply_markup=markup, parse_mode=parse_mode
        )
    except Exception as error:  # noqa: BLE001
        log.warning("xabar yuborilmadi: %s", redact(repr(error)))
        return None


async def notify_admin(bot, text: str) -> None:
    await _safe_send(bot, ADMIN_ID, text)


async def send_previews(bot, chat_id: int, post: dict) -> None:
    """Rasmlarni №1, №2... izohi bilan ko'rsatadi (muqovani tanlashda raqamlar mos tushadi)."""
    images = [(i, preview_file_id(img)) for i, img in enumerate(all_images(post))]
    images = [(i, fid) for i, fid in images if fid]
    if not images:
        return
    try:
        if len(images) == 1:
            i, fid = images[0]
            await bot.send_photo(chat_id=chat_id, photo=fid, caption=f"№{i + 1}")
        else:
            await bot.send_media_group(
                chat_id=chat_id,
                media=[InputMediaPhoto(fid, caption=f"№{i + 1}") for i, fid in images[:10]],
            )
    except Exception as error:  # noqa: BLE001 -- ko'rinish xato bersa ham tugmalar yuboriladi
        log_event(log, logging.WARNING, "preview_failed", post_id=post["id"],
                  error=redact(repr(error)))


async def announce_post(bot, post: dict, chat_id: int | None = None) -> None:
    """Adminga rasmlar va tugmali xabarni yuboradi. Tugmali xabar yuborilmasa xato ko'tariladi."""
    chat_id = chat_id or ADMIN_ID
    await send_previews(bot, chat_id, post)
    text, markup = ui.render_post(post)
    message = await bot.send_message(chat_id=chat_id, text=text, reply_markup=markup)
    if chat_id == ADMIN_ID:
        db.set_admin_message(post["id"], message.message_id)


async def announce_unsent(bot) -> int:
    """Bot qayta ishga tushganda: adminga hali yetib bormagan postlarni yuboradi."""
    sent = 0
    for record in db.list_unannounced():
        try:
            await announce_post(bot, record)
            sent += 1
        except Exception as error:  # noqa: BLE001
            log_event(log, logging.WARNING, "recover_announce_failed", post_id=record["id"],
                      error=redact(repr(error)))
    return sent


# ==============================================================================
# KANAL POSTLARI
# ==============================================================================

def _is_source(chat) -> bool:
    if SOURCE_CHANNEL_ID is None and SOURCE_CHANNEL_USERNAME is None:
        return True
    if SOURCE_CHANNEL_ID is not None and chat.id == SOURCE_CHANNEL_ID:
        return True
    return bool(
        SOURCE_CHANNEL_USERNAME and chat.username
        and chat.username.lower() == SOURCE_CHANNEL_USERNAME
    )


async def ingest(bot, chat_id: int, group: str | None, parts: list[Part]) -> None:
    """Bitta xabar yoki yig'ilgan albomdan post yaratadi va adminga xabar beradi."""
    assembled = assemble(chat_id, group, parts)

    if assembled is None:
        kinds = sorted({p.unsupported for p in parts if p.unsupported})
        names = ", ".join(unsupported_label(k) for k in kinds) or "matn yoki rasm mavjud emas"
        log_event(
            log, logging.INFO, "post_ignored", chat_id=chat_id, kinds=kinds,
            message_ids=[p.message_id for p in parts],
            has_text=any(bool(p.text) for p in parts),
            has_image=any(bool(p.image) for p in parts),
        )
        await notify_admin(
            bot,
            f"⚠️ Kanal posti qabul qilinmadi: {names}.\n\n"
            "Bot faqat matn va rasmlarni (JPEG, PNG, WebP) qabul qiladi. "
            "Agar bu oddiy matn yoki rasmli post bo'lsa, Railway Deploy Logs'dagi "
            "post_ignored yozuvini tekshirish kerak.",
        )
        return

    record = db.create_post(
        external_id=assembled.external_id,
        chat_id=chat_id,
        message_id=assembled.message_id,
        title=assembled.title,
        content=assembled.content,
        media=assembled.media,
        media_group_id=assembled.media_group_id,
        source_title=assembled.source_title,
        source_date=assembled.source_date,
        notes="\n".join(assembled.notes) or None,
        idempotency_key=assembled.idempotency_key,
    )

    if record is None:
        await merge_late_part(bot, assembled)
        return

    log_event(log, logging.INFO, "post_received", post_id=record["id"],
              external_id=assembled.external_id, images=len(assembled.images),
              album=bool(group))
    try:
        await announce_post(bot, record)
    except Exception as error:  # noqa: BLE001
        log_event(log, logging.WARNING, "announce_failed", post_id=record["id"],
                  error=redact(repr(error)))
        # Post bazada; /pending orqali yoki qayta ishga tushganda adminga yetkaziladi.


async def merge_late_part(bot, assembled: Assembled) -> None:
    """Albomga kech kelgan rasm: post hali 'pending' bo'lsa unga qo'shiladi, aks holda xabar beriladi."""
    existing = db.get_by_external_id(assembled.external_id)
    if existing is None or not assembled.media_group_id:
        log.info("takroriy post e'tiborsiz qoldirildi: %s", assembled.external_id)
        return

    known = {i.get("file_unique_id") for i in all_images(existing)}
    new_images = [i for i in assembled.images if i.get("file_unique_id") not in known]
    if not new_images:
        return

    if existing["status"] != db.PENDING:
        await notify_admin(
            bot,
            f"⚠️ #{existing['id']} albomiga kech {len(new_images)} ta rasm keldi, lekin post "
            "allaqachon ko'rib chiqilmoqda — yangi rasmlar qo'shilmadi.",
        )
        return

    for image in new_images:
        db.append_image(existing["id"], image, assembled.content)
    fresh = db.get_post(existing["id"])
    log_event(log, logging.INFO, "album_late_part_merged", post_id=existing["id"],
              added=len(new_images))
    if fresh and fresh["status"] == db.PENDING:
        text, markup = ui.render_post(fresh)
        await _edit(bot, ADMIN_ID, fresh.get("admin_message_id"), text, markup)


async def finalize_album(bot, chat_id: int, group: str) -> None:
    rows = db.album_parts(chat_id, group)
    if not rows:
        return
    parts = [
        Part(r["message_id"], r["text"], r["image"], r["unsupported"],
             r["source_title"], r["msg_date"])
        for r in rows
    ]
    await ingest(bot, chat_id, group, parts)
    db.delete_album_parts(r["id"] for r in rows)


collector = AlbumCollector(finalize_album, ALBUM_QUIET_SECONDS, ALBUM_MAX_WAIT_SECONDS)


async def channel_post_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    msg = update.channel_post
    if not msg:
        return

    if not _is_source(msg.chat):
        log_event(log, logging.INFO, "post_ignored_other_channel", chat_id=msg.chat.id)
        return

    part = parse_message(msg)
    if msg.media_group_id:
        await collector.add(context.bot, msg.chat.id, str(msg.media_group_id), part)
        return

    await ingest(context.bot, msg.chat.id, None, [part])


# ==============================================================================
# ADMIN ID OLISH (yangi administrator qo'shish uchun)
# ==============================================================================

def _id_howto() -> str:
    """Yangi administrator qo'shish yo'riqnomasi (HTML)."""
    return (
        "ℹ️ <b>Boshqa odamni administrator qilish</b>\n\n"
        "Uning Telegram ID raqamini olishning 3 ta oson yo'li:\n\n"
        "1️⃣ U kishi shu botga kirib, <code>/id</code> yuborsin — bot ID'sini yozib beradi.\n"
        "2️⃣ Uning biror xabarini shu yerga <b>forward</b> qiling.\n"
        "3️⃣ Uning <b>kontaktini</b> shu yerga yuboring (📎 → Kontakt).\n\n"
        "Raqam chiqqach, uni bosib nusxa oling va administratorlar ro'yxatiga "
        "(<code>ADMIN_IDS</code>) vergul bilan qo'shing, so'ng botni qayta ishga tushiring."
    )


def _own_id_text(user) -> str:
    return f"🆔 Sizning Telegram ID'ingiz: <code>{user.id}</code>\n(Bosib nusxa oling.)"


async def id_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """/id -- HAR KIM o'z ID'sini oladi (yangi administrator shu buyruq orqali ID'sini yuboradi)."""
    user, message = update.effective_user, update.message
    if user is None or message is None:
        return
    text = _own_id_text(user)
    if is_admin(user):
        text += "\n\n" + _id_howto()
    await message.reply_text(text, parse_mode="HTML")


def _forward_sender(message):
    """Forward qilingan xabar egasi: (user | None, yashirin_ism | None). Eski va yangi PTB bilan ishlaydi."""
    origin = getattr(message, "forward_origin", None)
    if origin is not None:
        return getattr(origin, "sender_user", None), getattr(origin, "sender_user_name", None)
    return getattr(message, "forward_from", None), getattr(message, "forward_sender_name", None)


def _user_id_text(user) -> str:
    name = " ".join(x for x in (user.first_name, getattr(user, "last_name", None)) if x) or "Foydalanuvchi"
    username = f" (@{user.username})" if getattr(user, "username", None) else ""
    return (
        f"🆔 <b>{_escape(name)}</b>{username}\n"
        f"Telegram ID: <code>{user.id}</code>\n\n"
        "Raqamni bosib nusxa oling va administratorlar ro'yxatiga (<code>ADMIN_IDS</code>) qo'shing."
    )


def _escape(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


async def forwarded_id_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Administrator forward qilgan xabar -> xabar egasining ID'si.

    Agar administrator hozir matn/rasm kiritayotgan bo'lsa (sarlavha, matn tahriri, rasm bosqichi),
    forward qilingan xabar odatdagidek qabul qilinadi -- ID so'ralmaydi.
    """
    user, message = update.effective_user, update.message
    if not is_admin(user) or message is None:
        return

    if db.get_state(user.id) is not None:
        if message.text:
            await admin_text_handler(update, context)
        elif message.photo:
            await admin_photo_handler(update, context)
        return

    sender, hidden_name = _forward_sender(message)
    if sender is not None:
        await message.reply_text(_user_id_text(sender), parse_mode="HTML")
    elif hidden_name:
        await message.reply_text(
            f"⚠️ <b>{_escape(hidden_name)}</b> forward qilingan xabarlarda o'z ID'sini yashirgan "
            "(Telegram maxfiylik sozlamasi).\n\n"
            "Boshqa yo'l: u kishi shu botga kirib <code>/id</code> yuborsin yoki "
            "uning kontaktini shu yerga yuboring.",
            parse_mode="HTML",
        )
    else:
        await message.reply_text(
            "ℹ️ Bu xabar odam tomonidan emas (kanal yoki guruhdan) forward qilingan. "
            "Odamning ID'sini olish uchun uning shaxsiy xabarini forward qiling yoki "
            "<code>/id</code> yuborishini so'rang.",
            parse_mode="HTML",
        )


async def contact_id_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Administrator yuborgan kontakt -> kontakt egasining Telegram ID'si (agar u Telegram'da bo'lsa)."""
    user, message = update.effective_user, update.message
    if not is_admin(user) or message is None or message.contact is None:
        return
    contact = message.contact
    if contact.user_id:
        name = " ".join(x for x in (contact.first_name, contact.last_name) if x) or "Kontakt"
        await message.reply_text(
            f"🆔 <b>{_escape(name)}</b>\nTelegram ID: <code>{contact.user_id}</code>\n\n"
            "Raqamni bosib nusxa oling va administratorlar ro'yxatiga (<code>ADMIN_IDS</code>) qo'shing.",
            parse_mode="HTML",
        )
    else:
        await message.reply_text(
            "⚠️ Bu kontakt Telegram foydalanuvchisiga bog'lanmagan, ID topilmadi. "
            "U kishi botga kirib <code>/id</code> yuborsin.",
            parse_mode="HTML",
        )


# ==============================================================================
# BUYRUQLAR
# ==============================================================================

async def start_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    if not is_admin(user):
        await update.message.reply_text(
            f"Assalomu alaykum, {user.first_name}! 👋\n\nSizning Telegram ID'ingiz: {user.id}\n\n"
            "Bu bot faqat administrator uchun."
        )
        return
    text, markup = ui.main_menu()
    await update.message.reply_text(text, reply_markup=markup)


async def begin_new_post(bot, user_id: int, chat_id: int) -> dict:
    """Yangi qoralama yaratadi va sarlavha so'raydi. Eski tugallanmagan qoralamalar bekor qilinadi."""
    db.clear_state(user_id)
    db.abandon_drafts(user_id)
    post = db.create_draft(user_id, chat_id)
    db.set_state(user_id, post["id"], "new_title", chat_id, None)
    text, markup = ui.title_prompt(post)
    await bot.send_message(chat_id=chat_id, text=text, reply_markup=markup)
    log_event(log, logging.INFO, "draft_created", post_id=post["id"], admin=user_id)
    return post


async def new_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    if not is_admin(user):
        await update.message.reply_text(NOT_ADMIN_TEXT)
        return
    await begin_new_post(context.bot, user.id, update.effective_chat.id)


async def help_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user):
        await update.message.reply_text(NOT_ADMIN_TEXT)
        return
    await update.message.reply_text(ui.HELP_TEXT)


async def pending_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user):
        return
    text, markup = ui.list_screen("pending", 0)
    await update.message.reply_text(text, reply_markup=markup)


async def failed_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user):
        return
    text, markup = ui.list_screen("failed", 0)
    await update.message.reply_text(text, reply_markup=markup)


async def stats_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user):
        return
    await update.message.reply_text(ui.stats_text())


async def cancel_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Joriy jarayonni to'xtatadi: kutilayotgan matn kiritish bekor, ochiq jarayon 'pending' ga qaytadi."""
    user = update.effective_user
    if not is_admin(user):
        return
    old_state = db.get_state(user.id)
    had_state = old_state is not None
    if old_state is not None:
        db.clear_text_chunks(old_state["post_id"])
    db.clear_state(user.id)
    released = db.release_workflows(user.id)
    if released:
        await update.message.reply_text(
            f"✅ Jarayon bekor qilindi ({len(released)} ta post). Kanaldan kelgan postlar "
            "kutish holatiga qaytdi: /pending"
        )
    elif had_state:
        await update.message.reply_text("✅ Kiritish bekor qilindi.")
    else:
        await update.message.reply_text("Bekor qilinadigan jarayon yo'q.")


# ==============================================================================
# CALLBACK: MENYU VA RO'YXATLAR
# ==============================================================================

async def menu_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    if not is_admin(query.from_user):
        await _answer(query, NO_RIGHTS_TEXT, alert=True)
        return
    await _answer(query)
    chat_id, message_id = query.message.chat_id, query.message.message_id
    action = (query.data or "").split(":", 1)[1]
    parse_mode = None

    if action == "new":
        await begin_new_post(context.bot, query.from_user.id, chat_id)
        return
    if action == "pending":
        text, markup = ui.list_screen("pending", 0)
    elif action == "failed":
        text, markup = ui.list_screen("failed", 0)
    elif action == "stats":
        text, markup = ui.stats_text(), ui.menu_only()
    elif action == "help":
        text, markup = ui.HELP_TEXT, ui.menu_only()
    elif action == "id":  # 🆔 ID olish
        text = _own_id_text(query.from_user) + "\n\n" + _id_howto()
        markup, parse_mode = ui.menu_only(), "HTML"
    elif action == "menu":
        text, markup = ui.main_menu()
    else:
        return
    await _edit(context.bot, chat_id, message_id, text, markup, parse_mode)


async def list_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    if not is_admin(query.from_user):
        await _answer(query, NO_RIGHTS_TEXT, alert=True)
        return
    await _answer(query)
    _, kind, page = (query.data or "").split(":")
    text, markup = ui.list_screen(kind, int(page))
    await _edit(context.bot, query.message.chat_id, query.message.message_id, text, markup)


async def legacy_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Eski bot versiyasidagi 'approve:<id>' / 'reject:<id>' tugmalari: yangi menyuga yo'naltiradi."""
    query = update.callback_query
    if not is_admin(query.from_user):
        await _answer(query, NO_RIGHTS_TEXT, alert=True)
        return
    post_id = int((query.data or "x:0").split(":")[1])
    post = db.get_post(post_id)
    if post is None or post["status"] not in db.OPEN + (db.FAILED,):
        await _answer(query, "Bu post endi kutilmayapti.", alert=True)
        return
    await _answer(query, "Eski tugma. Yangi menyu yuborildi.")
    await announce_post(context.bot, post, query.message.chat_id)


# ==============================================================================
# CALLBACK: POST AMALLARI
# ==============================================================================

@dataclass
class Ctx:
    bot: object
    query: object
    admin_id: int
    post: dict
    arg: str | None

    @property
    def pid(self) -> int:
        return self.post["id"]

    @property
    def chat_id(self) -> int:
        return self.query.message.chat_id

    @property
    def message_id(self) -> int:
        return self.query.message.message_id


async def _render(c: Ctx, text: str, markup) -> None:
    """Bosilgan xabarni yangilaydi; xabar yo'q bo'lib ketgan bo'lsa yangisini yuboradi."""
    if not await _edit(c.bot, c.chat_id, c.message_id, text, markup):
        await _safe_send(c.bot, c.chat_id, text, markup)


async def _show_categories(c: Ctx, post: dict, page: int, *, force: bool = False) -> None:
    try:
        categories = await get_categories(force=force)
    except ApiError as error:
        log_event(log, logging.WARNING, "categories_failed", status=error.status,
                  error=redact(error.message), detail=redact(error.detail))
        text, markup = ui.category_error_screen(post, error.message)
    else:
        text, markup = ui.category_screen(post, categories, page)
    await _render(c, text, markup)


async def _show(c: Ctx, post: dict | None = None, page: int = 0) -> None:
    """Postning JORIY holatiga mos ekranni chizadi."""
    fresh = post or db.get_post(c.pid)
    if fresh is None:
        await _render(c, "⚠️ Bu post bazada topilmadi.", None)
    elif fresh["status"] == db.AWAITING_CATEGORY:
        await _show_categories(c, fresh, page)
    else:
        text, markup = ui.render_post(fresh)
        await _render(c, text, markup)


async def _stale(c: Ctx) -> None:
    """Amal joriy holatga mos kelmadi (qayta bosish, eskirgan ekran): joriy holatni ko'rsatadi."""
    fresh = db.get_post(c.pid)
    status = fresh["status"] if fresh else None
    toast = {
        db.SENDING: "Bu post hozir yuborilmoqda, kuting...",
        db.SENT: "Bu post allaqachon saytda nashr etilgan.",
        db.CANCELLED: "Bu post bekor qilingan.",
        db.SKIPPED: "Bu post o'tkazib yuborilgan.",
    }.get(status, "Bu tugma eskirgan — joriy holat ko'rsatildi.")
    await _answer(c.query, toast)
    await _show(c, fresh)


async def _do(c: Ctx, expected, new_status, toast: str | None = None, **fields) -> bool:
    """Atomik o'tish + ekranni chizish. O'tish bajarilmasa -- eskirgan ekran."""
    if not db.transition(c.pid, expected, new_status, actor=c.admin_id, **fields):
        await _stale(c)
        return False
    await _answer(c.query, toast)
    await _show(c)
    return True


# --- amallar ----------------------------------------------------------------------

async def act_start(c: Ctx):  # 📤 Nashr qilishga o'tish (kanal posti)
    await _do(c, (db.PENDING,), db.AWAITING_CATEGORY)


async def act_cancel(c: Ctx):  # ❌ Bekor qilish
    if await _do(c, db.OPEN + (db.FAILED,), db.CANCELLED, "Bekor qilindi. Saytga yuborilmadi."):
        db.clear_states_for_post(c.pid)
        await forget_images(all_images(c.post))
        log_event(log, logging.INFO, "post_cancelled", post_id=c.pid, admin=c.admin_id)


async def act_skip(c: Ctx):  # ⏭ O'tkazib yuborish
    if await _do(c, (db.PENDING,), db.SKIPPED, "O'tkazib yuborildi."):
        await forget_images(all_images(c.post))
        log_event(log, logging.INFO, "post_skipped", post_id=c.pid, admin=c.admin_id)


async def act_obsolete(c: Ctx):  # eski "til" tugmalari (til bosqichi olib tashlangan)
    await _stale(c)


async def act_change_category(c: Ctx):
    await _do(c, (db.AWAITING_CONFIRMATION,), db.AWAITING_CATEGORY)


async def act_category_page(c: Ctx):
    if c.post["status"] != db.AWAITING_CATEGORY:
        await _stale(c)
        return
    await _answer(c.query)
    await _show_categories(c, c.post, int(c.arg or 0))


async def act_category_refresh(c: Ctx):
    if c.post["status"] != db.AWAITING_CATEGORY:
        await _stale(c)
        return
    await _answer(c.query, "Yangilanmoqda...")
    clear_cache()
    await _show_categories(c, c.post, int(c.arg or 0), force=True)


async def act_category_pick(c: Ctx):
    if c.post["status"] != db.AWAITING_CATEGORY:
        await _stale(c)
        return
    try:
        wanted = int(c.arg or "")
    except ValueError:
        await _answer(c.query, "Noto'g'ri kategoriya.", alert=True)
        return

    try:
        # Tanlash paytida ro'yxat har doim yangilanadi: o'chirilgan/nofaol kategoriya tanlanmasin
        categories = await get_categories(force=True)
        chosen = next((x for x in categories if x.id == wanted), None)
    except ApiError as error:
        await _answer(c.query, "Kategoriyalarni yuklab bo'lmadi.", alert=True)
        text, markup = ui.category_error_screen(c.post, error.message)
        await _render(c, text, markup)
        return

    if chosen is None:
        await _answer(c.query, "Bu kategoriya saytda endi mavjud emas. Ro'yxat yangilandi.", alert=True)
        await _show_categories(c, c.post, 0)
        return

    # Kategoriya NOMI emas, KALITI saqlanadi
    if db.is_created(c.post):  # /new oqimi: keyingi qadam -- rasm
        if not db.transition(c.pid, (db.AWAITING_CATEGORY,), db.DRAFTING, actor=c.admin_id,
                             category_key=chosen.key):
            await _stale(c)
            return
        db.set_state(c.admin_id, c.pid, "new_images", c.chat_id, None)
        await _answer(c.query)
        await _show(c)
        return
    await _do(c, (db.AWAITING_CATEGORY,), db.AWAITING_CONFIRMATION, category_key=chosen.key)


async def act_back(c: Ctx):
    status = c.post["status"]
    if status == db.AWAITING_CATEGORY:
        if db.is_created(c.post):  # matn bosqichiga qaytish
            if db.transition(c.pid, (status,), db.DRAFTING, actor=c.admin_id):
                db.set_state(c.admin_id, c.pid, "new_content", c.chat_id, None)
                await _answer(c.query)
                await _show(c)
            else:
                await _stale(c)
        else:
            await _do(c, (status,), db.PENDING, admin_id=None, category_key=None)
    elif status == db.REVIEWING:
        db.clear_state(c.admin_id)
        db.clear_text_chunks(c.pid)
        await _do(c, (status,), db.AWAITING_CONFIRMATION)
    else:
        await _stale(c)


async def act_images_done(c: Ctx):  # ➡️ Ko'rib chiqish
    post = c.post
    if post["status"] != db.DRAFTING or not post.get("category_key") or not effective_text(post):
        await _stale(c)
        return
    if not db.transition(c.pid, (db.DRAFTING,), db.AWAITING_CONFIRMATION, actor=c.admin_id):
        await _stale(c)
        return
    db.clear_state(c.admin_id)
    await _answer(c.query)
    fresh = db.get_post(c.pid)
    await send_previews(c.bot, c.chat_id, fresh)
    text, markup = ui.confirmation_screen(fresh)
    await _safe_send(c.bot, c.chat_id, text, markup)


async def act_edit_menu(c: Ctx):
    db.clear_state(c.admin_id)
    db.clear_text_chunks(c.pid)
    await _do(c, (db.AWAITING_CONFIRMATION, db.REVIEWING), db.REVIEWING)


async def act_edit_input(c: Ctx, field: str):
    if c.post["status"] != db.REVIEWING:
        await _stale(c)
        return
    db.set_state(c.admin_id, c.pid, field, c.chat_id, c.message_id)
    await _answer(c.query)
    text, markup = ui.input_prompt_screen(c.post, field)
    await _render(c, text, markup)


async def act_edit_append(c: Ctx):  # ➕ Matn qo'shish: mavjud matnning oxiriga davomini yozish
    if c.post["status"] != db.REVIEWING:
        await _stale(c)
        return
    db.clear_text_chunks(c.pid)
    db.add_text_chunk(c.pid, 0, effective_text(c.post))  # 0 -- mavjud matn (har doim birinchi)
    db.set_state(c.admin_id, c.pid, "text_append", c.chat_id, c.message_id)
    await _answer(c.query)
    joined = join_chunks(db.text_chunks(c.pid))
    text, markup = ui.collect_screen(c.post, joined, new_flow=False, append=True)
    await _render(c, text, markup)


def _collect_state(c: Ctx) -> dict | None:
    state = db.get_state(c.admin_id)
    if state is None or state["post_id"] != c.pid or state["action"] not in COLLECT_ACTIONS:
        return None
    return state


async def act_collect_reset(c: Ctx):  # 🧹 Qaytadan boshlash
    state = _collect_state(c)
    if state is None:
        await _stale(c)
        return
    db.clear_text_chunks(c.pid, keep_base=state["action"] == "text_append")
    await _answer(c.query, "Tozalandi. Matnni qaytadan yuboring.")
    joined = join_chunks(db.text_chunks(c.pid))
    text, markup = ui.collect_screen(
        c.post, joined, new_flow=state["action"] == "new_collect",
        append=state["action"] == "text_append",
    )
    await _render(c, text, markup)


async def act_collect_done(c: Ctx):  # ✅ Tayyor
    state = _collect_state(c)
    if state is None:
        await _stale(c)
        return
    joined = join_chunks(db.text_chunks(c.pid))
    if not joined:
        await _answer(c.query, "Hali matn yuborilmadi.", alert=True)
        return
    problem = text_problem(joined)
    if problem:
        await _answer(c.query, (problem + " «🧹 Qaytadan boshlash» ni bosing.")[:200], alert=True)
        return

    if state["action"] == "new_collect":
        if not db.transition(c.pid, (db.DRAFTING,), db.AWAITING_CATEGORY, actor=c.admin_id,
                             content=joined):
            await _stale(c)
            return
        db.clear_state(c.admin_id)
        db.clear_text_chunks(c.pid)
        await _answer(c.query, "Matn qabul qilindi.")
        await _edit(c.bot, c.chat_id, c.message_id,
                    f"✅ Matn qabul qilindi ({count_words(joined)} so'z).")
        await _send_categories(c.bot, c.chat_id, db.get_post(c.pid))
        log_event(log, logging.INFO, "text_collect_done", post_id=c.pid, chars=len(joined))
        return

    if not db.transition(c.pid, (db.REVIEWING,), None, actor=c.admin_id, edited_content=joined):
        await _stale(c)
        return
    db.clear_state(c.admin_id)
    db.clear_text_chunks(c.pid)
    await _answer(c.query, "Matn saqlandi.")
    await _show(c)
    log_event(log, logging.INFO, "text_collect_done", post_id=c.pid, chars=len(joined))


async def act_edit_title(c: Ctx):
    await act_edit_input(c, "title")


async def act_edit_text(c: Ctx):
    await act_edit_input(c, "text")


async def act_cover_menu(c: Ctx):
    if c.post["status"] != db.REVIEWING:
        await _stale(c)
        return
    await _answer(c.query)
    await send_previews(c.bot, c.chat_id, c.post)
    text, markup = ui.cover_screen(c.post)
    await _render(c, text, markup)


async def act_remove_menu(c: Ctx):
    if c.post["status"] != db.REVIEWING:
        await _stale(c)
        return
    await _answer(c.query)
    await send_previews(c.bot, c.chat_id, c.post)
    text, markup = ui.remove_screen(c.post)
    await _render(c, text, markup)


def _index_arg(c: Ctx) -> int | None:
    try:
        index = int(c.arg or "")
    except ValueError:
        return None
    return index if 0 <= index < len(all_images(c.post)) else None


async def act_cover_set(c: Ctx):
    index = _index_arg(c)
    if index is None or index in excluded_indexes(c.post):
        await _answer(c.query, "Bu rasm tanlanmagan yoki olib tashlangan.", alert=True)
        return
    if db.transition(c.pid, (db.REVIEWING,), None, actor=c.admin_id, cover_index=index):
        await _answer(c.query, f"Muqova: №{index + 1}")
        text, markup = ui.cover_screen(db.get_post(c.pid))
        await _render(c, text, markup)
    else:
        await _stale(c)


async def act_remove_toggle(c: Ctx):
    index = _index_arg(c)
    if index is None:
        await _answer(c.query, "Noto'g'ri rasm.", alert=True)
        return
    skip = excluded_indexes(c.post) ^ {index}
    if db.transition(c.pid, (db.REVIEWING,), None, actor=c.admin_id,
                     excluded_images=json.dumps(sorted(skip)) if skip else None):
        await _answer(c.query)
        text, markup = ui.remove_screen(db.get_post(c.pid))
        await _render(c, text, markup)
    else:
        await _stale(c)


async def act_reset_edits(c: Ctx):
    if db.transition(c.pid, (db.REVIEWING,), None, actor=c.admin_id, edited_title=None,
                     edited_content=None, excluded_images=None, cover_index=0):
        await _answer(c.query, "Asl holatga qaytarildi.")
        await _show(c)
    else:
        await _stale(c)


async def act_confirm(c: Ctx):  # ✅ Tasdiqlash va yuborish
    post = c.post
    if post["status"] == db.AWAITING_CONFIRMATION:
        problem = None
        if not post.get("category_key"):
            problem = "Avval kategoriyani tanlang."
        elif not effective_text(post):
            problem = "Matn bo'sh. «🛠 Tahrirlash» orqali matn kiriting."
        elif text_problem(effective_text(post)):
            problem = text_problem(effective_text(post))
        elif not (post.get("edited_title") or post.get("title") or "").strip():
            problem = "Sarlavha bo'sh. «🛠 Tahrirlash» orqali sarlavha kiriting."
        if problem:
            await _answer(c.query, problem, alert=True)
            return

    # Atomik band qilish: ikki marta bosilsa ham faqat bir marta yuboriladi
    if not db.transition(c.pid, (db.AWAITING_CONFIRMATION,), db.SENDING,
                         actor=c.admin_id, inc_attempts=True):
        await _stale(c)
        return

    await _answer(c.query, "Nashr etilmoqda...")
    claimed = db.get_post(c.pid)
    text, markup = ui.render_post(claimed)
    await _render(c, text, markup)
    log_event(log, logging.INFO, "publish_started", post_id=c.pid, admin=c.admin_id,
              attempt=claimed["attempts"],
              category=claimed["category_key"])

    outcome = await publish(c.bot, c.pid)
    fresh = db.get_post(c.pid)
    if outcome.ok:
        text, markup = ui.sent_screen(fresh, outcome.result)
    else:
        text, markup = ui.failed_screen(fresh)
    await _render(c, text, markup)


async def act_retry(c: Ctx):  # 🔁 Qayta yuborish (failed -> tasdiqlash ekrani)
    post = c.post
    if not post.get("category_key"):
        nxt = db.AWAITING_CATEGORY
    else:
        nxt = db.AWAITING_CONFIRMATION
    await _do(c, (db.FAILED,), nxt)


async def act_view(c: Ctx):  # ro'yxatdan postni ochish
    await _answer(c.query)
    post = c.post
    if post["status"] in db.OPEN + (db.FAILED,):
        await announce_post(c.bot, post, c.chat_id)
    else:
        await _show(c, post)


async def act_noop(c: Ctx):
    await _answer(c.query)


ACTIONS = {
    "y": act_start, "x": act_cancel, "s": act_skip, "l": act_obsolete,
    "chl": act_obsolete, "dn": act_images_done, "chc": act_change_category,
    "c": act_category_page, "rf": act_category_refresh, "k": act_category_pick,
    "b": act_back, "e": act_edit_menu, "et": act_edit_title, "ex": act_edit_text,
    "ea": act_edit_append, "cd": act_collect_done, "cr": act_collect_reset,
    "ec": act_cover_menu, "ed": act_remove_menu, "cv": act_cover_set,
    "rm": act_remove_toggle, "rs": act_reset_edits, "ok": act_confirm,
    "rt": act_retry, "v": act_view, "noop": act_noop,
}
# Boshqa administrator ko'rib chiqayotgan postda faqat ko'rish mumkin
READ_ONLY_ACTIONS = {"v", "noop"}


async def post_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    if not query:
        return

    # 1) Administrator (callback ma'lumotiga ishonilmaydi)
    if not is_admin(query.from_user):
        log_event(log, logging.WARNING, "unauthorized_callback", user=query.from_user.id)
        await _answer(query, NO_RIGHTS_TEXT, alert=True)
        return

    # 2) Ma'lumot formati
    match = POST_CALLBACK.fullmatch(query.data or "")
    handler = ACTIONS.get(match.group(1)) if match else None
    if not match or handler is None:
        await _answer(query, "Noto'g'ri tugma ma'lumoti.", alert=True)
        return
    action, post_id, arg = match.group(1), int(match.group(2)), match.group(3)

    post = db.get_post(post_id)
    if post is None:
        await _answer(query, "Post bazada topilmadi.", alert=True)
        await _edit(context.bot, query.message.chat_id, query.message.message_id,
                    "⚠️ Bu post bazada topilmadi.")
        return

    # 3) Boshqa administrator bilan to'qnashuv
    owner = post.get("admin_id")
    if owner and owner != query.from_user.id and action not in READ_ONLY_ACTIONS \
            and post["status"] not in db.TERMINAL:
        await _answer(query, "Bu postni boshqa administrator ko'rib chiqmoqda.", alert=True)
        return

    ctx = Ctx(context.bot, query, query.from_user.id, post, arg)
    try:
        await handler(ctx)
    except Exception:  # noqa: BLE001
        log.exception("callback xatosi: %s", redact(query.data))
        await _answer(query, "Kutilmagan xato. Qayta urinib ko'ring.", alert=True)


# ==============================================================================
# ADMINISTRATOR MATNI (sarlavha / matn tahriri)
# ==============================================================================

async def _validate(message, value: str, limit: int, what: str) -> bool:
    if not value:
        await message.reply_text(f"{what} bo'sh bo'lmasligi kerak. Qayta yuboring yoki /cancel.")
        return False
    if len(value) > limit:
        await message.reply_text(
            f"{what} {len(value)} belgi; ruxsat etilgani {limit}. Qisqartirib qayta yuboring yoki /cancel."
        )
        return False
    return True


async def _validate_text(message, value: str) -> bool:
    """Matn: bo'sh emas va 5000 so'z (MAX_TEXT_WORDS) / MAX_TEXT_LEN dan oshmaydi."""
    if not value:
        await message.reply_text("Matn bo'sh bo'lmasligi kerak. Qayta yuboring yoki /cancel.")
        return False
    problem = text_problem(value)
    if problem:
        await message.reply_text(f"{problem}\n\nQisqartirib qayta yuboring yoki /cancel.")
        return False
    return True


async def _show_collect(context, message, state: dict, post: dict, *, new_flow: bool) -> None:
    """Yig'ilgan bo'laklar bo'yicha holat xabarini yangilaydi (yo'q bo'lsa yangisini yuboradi)."""
    joined = join_chunks(db.text_chunks(post["id"]))
    text, markup = ui.collect_screen(
        post, joined, new_flow=new_flow, append=state["action"] == "text_append"
    )
    if await _edit(context.bot, state["chat_id"], state["message_id"], text, markup):
        return
    sent = await _safe_send(context.bot, message.chat_id, text, markup)
    if sent is not None:
        db.set_state(message.from_user.id, post["id"], state["action"], message.chat_id,
                     sent.message_id)


async def _begin_collect(context, message, state: dict, post: dict, *, new_flow: bool) -> None:
    """Birinchi uzun bo'lak: eski bo'laklar tozalanadi, yig'ish rejimi boshlanadi."""
    user_id = message.from_user.id
    db.clear_text_chunks(post["id"])
    db.add_text_chunk(post["id"], message.message_id, message.text)
    action = "new_collect" if new_flow else "text_collect"
    joined = join_chunks(db.text_chunks(post["id"]))
    text, markup = ui.collect_screen(post, joined, new_flow=new_flow, append=False)
    if new_flow:
        sent = await message.reply_text(text, reply_markup=markup)
        db.set_state(user_id, post["id"], action, message.chat_id, sent.message_id)
    else:
        db.set_state(user_id, post["id"], action, state["chat_id"], state["message_id"])
        new_state = {**state, "action": action}
        await _show_collect(context, message, new_state, post, new_flow=False)
    log_event(log, logging.INFO, "text_collect_started", post_id=post["id"], admin=user_id)


async def _add_chunk(context, message, state: dict, post: dict, *, new_flow: bool) -> None:
    db.add_text_chunk(post["id"], message.message_id, message.text)
    await _show_collect(context, message, state, post, new_flow=new_flow)


async def _send_categories(bot, chat_id: int, post: dict) -> None:
    try:
        categories = await get_categories()
    except ApiError as error:
        log_event(log, logging.WARNING, "categories_failed", status=error.status,
                  error=redact(error.message), detail=redact(error.detail))
        text, markup = ui.category_error_screen(post, error.message)
    else:
        text, markup = ui.category_screen(post, categories, 0)
    await _safe_send(bot, chat_id, text, markup)


async def _new_flow_text(update: Update, context: ContextTypes.DEFAULT_TYPE, state: dict, post: dict):
    user, message = update.effective_user, update.message
    value = message.text.strip()
    if state["action"] == "new_title":
        if not await _validate(message, value, MAX_TITLE_LEN, "Sarlavha"):
            return
        if not db.transition(post["id"], (db.DRAFTING,), None, actor=user.id, title=value):
            db.clear_state(user.id)
            await message.reply_text("Bu postni hozir tahrirlab bo'lmaydi.")
            return
        db.set_state(user.id, post["id"], "new_content", message.chat_id, None)
        text, markup = ui.content_prompt(db.get_post(post["id"]))
        await message.reply_text(text, reply_markup=markup)
    elif state["action"] == "new_collect":
        await _add_chunk(context, message, state, post, new_flow=True)
    elif state["action"] == "new_content":
        if len(message.text) >= LONG_CHUNK_CHARS:
            await _begin_collect(context, message, state, post, new_flow=True)
            return
        if not await _validate_text(message, value):
            return
        if not db.transition(post["id"], (db.DRAFTING,), db.AWAITING_CATEGORY, actor=user.id,
                             content=value):
            db.clear_state(user.id)
            await message.reply_text("Bu postni hozir tahrirlab bo'lmaydi.")
            return
        db.clear_state(user.id)
        await _send_categories(context.bot, message.chat_id, db.get_post(post["id"]))
    else:  # new_images: matn emas, rasm kutilmoqda
        text, markup = ui.images_prompt(post)
        await message.reply_text("🖼 Hozir rasm yuboring yoki pastdagi tugmani bosing.\n\n" + text, reply_markup=markup)


async def admin_text_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user, message = update.effective_user, update.message
    if not is_admin(user) or message is None or not message.text:
        return
    async with _text_locks.setdefault(user.id, asyncio.Lock()):
        await _admin_text(update, context)


async def _admin_text(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user, message = update.effective_user, update.message
    state = db.get_state(user.id)
    if state is None:
        await message.reply_text("Menyu uchun /start, yangi post uchun /new ni bosing.")
        return

    post = db.get_post(state["post_id"])
    if state["action"].startswith("new_"):
        if post is None or post["status"] != db.DRAFTING:
            db.clear_state(user.id)
            await message.reply_text("Bu jarayon eskirgan. Yangi post uchun /new ni bosing.")
            return
        await _new_flow_text(update, context, state, post)
        return

    if post is None or post["status"] != db.REVIEWING:
        db.clear_state(user.id)
        await message.reply_text("Bu jarayon eskirgan. /pending orqali postni qayta oching.")
        return

    value = message.text.strip()
    if state["action"] in ("text_collect", "text_append"):
        await _add_chunk(context, message, state, post, new_flow=False)
        return
    if state["action"] == "title":
        if not await _validate(message, value, MAX_TITLE_LEN, "Sarlavha"):
            return
        fields = {"edited_title": value}
    else:
        if len(message.text) >= LONG_CHUNK_CHARS:
            await _begin_collect(context, message, state, post, new_flow=False)
            return
        if not await _validate_text(message, value):
            return
        fields = {"edited_content": value}

    if not db.transition(post["id"], (db.REVIEWING,), None, actor=user.id, **fields):
        db.clear_state(user.id)
        await message.reply_text("Bu postni hozir tahrirlab bo'lmaydi.")
        return

    db.clear_state(user.id)
    fresh = db.get_post(post["id"])
    text, markup = ui.edit_menu_screen(fresh)
    if not await _edit(context.bot, state["chat_id"], state["message_id"], text, markup):
        await message.reply_text(text, reply_markup=markup)
    else:
        await message.reply_text("✅ Saqlandi.")
    log_event(log, logging.INFO, "draft_edited", post_id=post["id"], field=state["action"])


async def admin_photo_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Administratorning shaxsiy chatdagi rasmi: faqat /new oqimining rasm bosqichida qabul qilinadi."""
    user, message = update.effective_user, update.message
    if not is_admin(user) or message is None or not message.photo:
        return
    state = db.get_state(user.id)
    post = db.get_post(state["post_id"]) if state and state["action"] == "new_images" else None
    if post is None or post["status"] != db.DRAFTING:
        await message.reply_text("Rasm qabul qilish uchun avval /new orqali yangi post yarating "
                                 "(sarlavha, matn va kategoriyadan keyin rasm so'raladi).")
        return

    outcome = db.add_draft_image(post["id"], image_entry(message.photo, message.message_id), MAX_IMAGES)
    group = str(message.media_group_id) if message.media_group_id else None
    if group and context.user_data.get("last_group") == group and outcome == "added":
        return  # albomning qolgan rasmlariga takror javob bermaymiz
    context.user_data["last_group"] = group
    note = {
        "duplicate": "ℹ️ Bu rasm allaqachon qo'shilgan.",
        "full": f"⚠️ Maksimal {MAX_IMAGES} ta rasm qabul qilinadi; bu rasm qo'shilmadi.",
        "closed": "⚠️ Bu post endi rasm qabul qilmaydi.",
    }.get(outcome, "✅ Rasm qabul qilindi.")
    text, markup = ui.images_prompt(db.get_post(post["id"]))
    await message.reply_text(f"{note}\n\n{text}", reply_markup=markup)


async def admin_unsupported_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if is_admin(update.effective_user) and update.message:
        await update.message.reply_text(
            "⚠️ Bot faqat matn va rasm (JPEG, PNG, WebP) qabul qiladi. Video, GIF, hujjat, "
            "audio va stikerlar saytga yuborilmaydi."
        )


# ==============================================================================
# XATOLARNI LOGGA YOZISH
# ==============================================================================

async def error_handler(update: object, context: ContextTypes.DEFAULT_TYPE):
    error = context.error

    if isinstance(error, Conflict):
        log.error(
            "Conflict: shu BOT_TOKEN bilan boshqa bot nusxasi ishlayapti! "
            "Eski terminal/jarayonni to‘xtating (faqat bitta nusxa bo‘lsin)."
        )
        return

    if isinstance(error, NetworkError):
        log.warning("Tarmoq xatosi (Telegram bilan aloqa): %s", redact(repr(error)))
        return

    log.error(
        "Handlerda kutilmagan xato:\n%s",
        redact("".join(traceback.format_exception(type(error), error, error.__traceback__))),
    )
