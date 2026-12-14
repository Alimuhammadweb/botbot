"""Telegram xabarlaridan post yig'ish va post (bazadagi yozuv) yordamchilari."""

import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from bot.config import MAX_IMAGES, MAX_TITLE_LEN, TZ_OFFSET_MIN
from bot.media import build_media, image_entry, images_of

# Rasm sifatida yuborilmaydigan media turlari (faqat aniqlash va tushuntirish uchun)
UNSUPPORTED_MEDIA = (
    "video", "animation", "audio", "voice", "video_note", "document",
    "sticker", "poll", "contact", "location", "venue", "dice", "game",
    "story", "paid_media", "checklist", "checklist_tasks_done", "checklist_tasks_added",
    "giveaway_created", "giveaway", "giveaway_winners", "boost_added",
    "chat_background_set", "users_shared", "chat_shared", "web_app_data",
    "invoice", "successful_payment", "refunded_payment", "passport_data",
    "proximity_alert_triggered", "video_chat_started", "video_chat_ended",
    "video_chat_scheduled", "video_chat_participants_invited", "write_access_allowed",
    "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
    "general_forum_topic_hidden", "general_forum_topic_unhidden", "connected_website",
    "gift", "unique_gift", "paid_message_price_changed", "direct_messages_topic_created",
    "suggested_post_approved", "suggested_post_declined", "suggested_post_paid",
    "suggested_post_refunded",
)
_UNSUPPORTED_UZ = {
    "video": "video", "animation": "GIF/animatsiya", "audio": "audio", "voice": "ovozli xabar",
    "video_note": "video xabar", "document": "hujjat/fayl", "sticker": "stiker",
    "poll": "so'rovnoma", "contact": "kontakt", "location": "joylashuv", "venue": "joy",
    "dice": "dice", "game": "o'yin", "story": "hikoya", "paid_media": "pullik media",
    "checklist": "ro'yxat (checklist)", "checklist_tasks_done": "bajarilgan vazifalar ro'yxati",
    "checklist_tasks_added": "ro'yxatga qo'shilgan vazifalar", "giveaway_created": "tanlov yaratish xabari",
    "giveaway": "tanlov", "giveaway_winners": "tanlov g'oliblari", "boost_added": "kanal boost xabari",
    "chat_background_set": "chat foni o'zgartirilgan xabar", "users_shared": "foydalanuvchi ulashish xabari",
    "chat_shared": "chat ulashish xabari", "web_app_data": "web-ilova ma'lumoti",
    "invoice": "to'lov hisobi", "successful_payment": "to'lov xabari",
    "refunded_payment": "qaytarilgan to'lov", "passport_data": "pasport ma'lumoti",
    "proximity_alert_triggered": "yaqinlik ogohlantirishi", "video_chat_started": "videochat boshlandi",
    "video_chat_ended": "videochat tugadi", "video_chat_scheduled": "videochat rejalashtirildi",
    "video_chat_participants_invited": "videochat taklifi", "write_access_allowed": "yozish ruxsati xabari",
    "forum_topic_created": "forum mavzusi yaratildi", "forum_topic_edited": "forum mavzusi tahrirlandi",
    "forum_topic_closed": "forum mavzusi yopildi", "forum_topic_reopened": "forum mavzusi qayta ochildi",
    "general_forum_topic_hidden": "umumiy mavzu yashirildi", "general_forum_topic_unhidden": "umumiy mavzu ko'rsatildi",
    "connected_website": "ulangan sayt xabari", "gift": "sovg'a", "unique_gift": "noyob sovg'a",
    "paid_message_price_changed": "pullik xabar narxi o'zgardi", "direct_messages_topic_created": "to'g'ridan-to'g'ri xabar mavzusi",
    "suggested_post_approved": "taklif qilingan post tasdiqlandi", "suggested_post_declined": "taklif qilingan post rad etildi",
    "suggested_post_paid": "taklif qilingan post uchun to'lov", "suggested_post_refunded": "post to'lovi qaytarildi",
    "empty_message": "matn yoki rasm mavjud emas",
}


def unsupported_label(kind: str) -> str:
    return _UNSUPPORTED_UZ.get(kind, kind)


@dataclass
class Part:
    """Kanaldagi bitta Telegram xabaridan olingan ma'lumot."""

    message_id: int
    text: str = ""
    image: dict | None = None
    unsupported: str | None = None
    source_title: str | None = None
    msg_date: str | None = None


def parse_message(msg) -> Part:
    text = (msg.text or msg.caption or "").strip()
    image = image_entry(msg.photo, msg.message_id) if msg.photo else None
    unsupported = None
    if image is None:
        for name in UNSUPPORTED_MEDIA:
            if getattr(msg, name, None):
                unsupported = name
                break

    # python-telegram-bot eski versiyasi Bot API'ga keyinroq qo'shilgan maydonlarni
    # tanimasligi mumkin. Bunday maydonlar TelegramObject.api_kwargs ichida qoladi.
    # Ularni tekshirib, post turini "noma'lum" deb yo'qotib qo'ymaslik kerak.
    if image is None and not text and unsupported is None:
        extra_fields = getattr(msg, "api_kwargs", None) or {}
        if isinstance(extra_fields, dict):
            for name, value in extra_fields.items():
                if value is not None and value is not False:
                    unsupported = str(name)
                    break

    # Xizmat xabari yoki bo'sh kanal yangilanishi bo'lsa, sababsiz "noma'lum tur"
    # deb ko'rsatmaslik uchun aniq holatni belgilaymiz.
    if image is None and not text and unsupported is None:
        unsupported = "empty_message"

    chat = msg.chat
    source = chat.title or (f"@{chat.username}" if chat.username else str(chat.id))
    date = msg.date.astimezone(timezone.utc).isoformat(timespec="seconds") if msg.date else None
    return Part(msg.message_id, text, image, unsupported, source, date)


def split_post_text(text: str, message_id: int) -> tuple[str, str]:
    """Birinchi qator -> title (<=200), qolgani -> content. Matn yo'q bo'lsa content bo'sh."""
    text = text.replace("\r\n", "\n").strip()
    if not text:
        return f"Telegram пост {message_id}"[:MAX_TITLE_LEN], ""

    lines = text.split("\n")
    first = lines[0].strip()
    rest = "\n".join(lines[1:]).strip()

    if len(first) < 3:
        return f"Telegram пост {message_id}"[:MAX_TITLE_LEN], text

    if len(first) > MAX_TITLE_LEN:
        # Sarlavha qisqartiriladi, lekin matn yo'qolmasligi uchun content to'liq qoladi
        return first[: MAX_TITLE_LEN - 1].rstrip() + "…", text

    # Bir qatorli postda content bo'sh qolmasin
    return first, rest or first


@dataclass
class Assembled:
    external_id: str
    idempotency_key: str
    chat_id: int
    message_id: int
    media_group_id: str | None
    title: str
    content: str
    images: list[dict]
    notes: list[str] = field(default_factory=list)
    unsupported: list[str] = field(default_factory=list)
    source_title: str | None = None
    source_date: str | None = None

    @property
    def media(self) -> dict | None:
        return build_media(self.images)


def assemble(chat_id: int, media_group_id: str | None, parts: list[Part]) -> Assembled | None:
    """
    Bitta xabar yoki albomning barcha bo'laklaridan bitta post yig'adi.

    - Rasmlar xabar ID tartibida (asl tartib), takrorlari olib tashlanadi, 10 tagacha.
    - Albom matni: birinchi bo'sh bo'lmagan caption; boshqa farqli caption'lar ham qo'shiladi.
    - Qo'llab-quvvatlanmaydigan media e'tiborsiz qoldiriladi va izohga yoziladi.
    - Matn ham, rasm ham bo'lmasa None.
    """
    parts = sorted(parts, key=lambda p: p.message_id)
    first_id = parts[0].message_id

    texts: list[str] = []
    for part in parts:
        if part.text and part.text not in texts:
            texts.append(part.text)
    full_text = "\n\n".join(texts)

    images: list[dict] = []
    seen: set[str] = set()
    for part in parts:
        if part.image and part.image["file_unique_id"] not in seen:
            seen.add(part.image["file_unique_id"])
            images.append(part.image)

    notes: list[str] = []
    unsupported = sorted({p.unsupported for p in parts if p.unsupported})
    if unsupported:
        names = ", ".join(unsupported_label(k) for k in unsupported)
        notes.append(
            f"⚠️ Qo'llab-quvvatlanmaydigan media ({names}) e'tiborsiz qoldirildi: "
            "saytga faqat matn va rasmlar (JPEG, PNG, WebP) yuboriladi."
        )
    if len(images) > MAX_IMAGES:
        notes.append(
            f"⚠️ Albomda {len(images)} ta rasm bor; saytga faqat dastlabki {MAX_IMAGES} tasi "
            "yuboriladi."
        )
        images = images[:MAX_IMAGES]

    if not full_text and not images:
        return None

    # Telegram chegaralari: rasm izohi 1024, oddiy xabar 4096 belgi. Matn shunga yaqin bo'lsa,
    # davomi alohida xabarda qolgan bo'lishi mumkin -- administratorga bildiriladi.
    longest = max((len(p.text) for p in parts), default=0)
    has_images = any(p.image for p in parts)
    if (has_images and longest >= 1000) or longest >= 3900:
        limit = 1024 if has_images else 4096
        notes.append(
            f"ℹ️ Post matni Telegram chegarasiga ({limit} belgi) yaqin: davomi kanalda alohida "
            "xabarda qolgan bo'lishi mumkin. To'liq matn kerak bo'lsa: «📤 Nashr qilishga o'tish» → "
            "«🛠 Tahrirlash» → «➕ Matn qo'shish (davomi)»."
        )

    title, content = split_post_text(full_text, first_id)
    external_id = (
        f"{chat_id}:mg:{media_group_id}" if media_group_id else f"{chat_id}:{first_id}"
    )
    return Assembled(
        external_id=external_id,
        idempotency_key=f"tg:{external_id}",
        chat_id=chat_id,
        message_id=first_id,
        media_group_id=media_group_id,
        title=title,
        content=content,
        images=images,
        notes=notes,
        unsupported=unsupported,
        source_title=next((p.source_title for p in parts if p.source_title), None),
        source_date=min((p.msg_date for p in parts if p.msg_date), default=None),
    )


# ------------------------------------------------------------------------------
# Bazadagi post yozuvi bilan ishlash
# ------------------------------------------------------------------------------

def effective_title(post: dict) -> str:
    return (post.get("edited_title") or post["title"] or "").strip()


def effective_text(post: dict) -> str:
    edited = post.get("edited_content")
    return (edited if edited is not None else post.get("content") or "").strip()


def all_images(post: dict) -> list[dict]:
    raw = post.get("media")
    if not raw:
        return []
    try:
        return images_of(json.loads(raw))
    except ValueError:
        return []


def excluded_indexes(post: dict) -> set[int]:
    raw = post.get("excluded_images")
    if not raw:
        return set()
    try:
        return {int(i) for i in json.loads(raw)}
    except (ValueError, TypeError):
        return set()


def included(post: dict) -> list[tuple[int, dict]]:
    """[(asl indeks, rasm)] -- administrator olib tashlamagan rasmlar, asl tartibda."""
    skip = excluded_indexes(post)
    return [(i, img) for i, img in enumerate(all_images(post)) if i not in skip]


def cover_original_index(post: dict) -> int | None:
    """Muqova rasmining asl indeksi (olib tashlangan/yaroqsiz bo'lsa -- birinchi qolgani)."""
    items = included(post)
    if not items:
        return None
    wanted = post.get("cover_index") or 0
    return wanted if any(i == wanted for i, _ in items) else items[0][0]


def cover_position(post: dict) -> int:
    """Saytga yuboriladigan `cover_index`: yuboriladigan rasmlar ro'yxatidagi o'rni."""
    original = cover_original_index(post)
    if original is None:
        return 0
    return [i for i, _ in included(post)].index(original)


def format_local(iso: str | None) -> str:
    if not iso:
        return "—"
    try:
        moment = datetime.fromisoformat(iso)
    except ValueError:
        return iso
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    local = moment.astimezone(timezone(timedelta(minutes=TZ_OFFSET_MIN)))
    return local.strftime("%d.%m.%Y %H:%M")
