"""Administrator interfeysi: matnlar (o'zbek lotin) va inline klaviaturalar. Sof funksiyalar."""

from telegram import InlineKeyboardButton, InlineKeyboardMarkup

from bot import db
from bot.api import Category, PublishResult
from bot.categories import cached_name, paginate
from bot.textutil import count_words
from bot.config import MAX_IMAGES, MAX_TEXT_WORDS, MAX_TITLE_LEN, SITE_TEXT_WARN_CHARS
from bot.posts import (
    all_images, cover_original_index, effective_text, effective_title, excluded_indexes,
    format_local, included,
)

LIST_PAGE_SIZE = 8

STATUS_LABELS = {
    db.PENDING: "⏳ Kutilmoqda",
    db.REVIEWING: "✏️ Tahrirlanmoqda",
    db.DRAFTING: "📝 Yaratilmoqda",
    db.AWAITING_CATEGORY: "📂 Kategoriya tanlanmoqda",
    db.AWAITING_CONFIRMATION: "📋 Tasdiq kutilmoqda",
    db.SENDING: "📤 Yuborilmoqda",
    db.SENT: "✅ Nashr etilgan",
    db.CANCELLED: "❌ Bekor qilingan",
    db.SKIPPED: "⏭ O'tkazib yuborilgan",
    db.FAILED: "⚠️ Xato bilan tugagan",
}

Markup = InlineKeyboardMarkup
Screen = tuple[str, InlineKeyboardMarkup | None]


def cb(action: str, post_id: int, arg: str | int | None = None) -> str:
    """callback_data: '<amal>:<post id>[:<argument>]' (64 baytdan ancha kam)."""
    return f"{action}:{post_id}" + (f":{arg}" if arg is not None else "")


def _btn(label: str, data: str) -> InlineKeyboardButton:
    return InlineKeyboardButton(label, callback_data=data)


def menu_only() -> Markup:
    return Markup([[_btn("🏠 Menyu", "m:menu")]])


def preview(text: str, limit: int) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


def _image_line(post: dict) -> str:
    total, kept = len(all_images(post)), len(included(post))
    if total == 0:
        return "🖼 Rasmlar: yo'q"
    if kept == total:
        return f"🖼 Rasmlar: {total} ta"
    return f"🖼 Rasmlar: {kept} ta (asl nusxada {total} ta, {total - kept} tasi olib tashlangan)"


def _notes(post: dict) -> str:
    return f"\n\n{post['notes']}" if post.get("notes") else ""


def _category_label(post: dict) -> str:
    key = post.get("category_key")
    if not key:
        return "— (tanlanmagan)"
    name = cached_name(key, "uz")
    return name if name == key else f"{name} ({key})"


def _words_line(text_value: str) -> str:
    words = count_words(text_value)
    return f"📝 Matn hajmi: {words} so'z (limit: {MAX_TEXT_WORDS})"


def _site_warning(text_value: str) -> str:
    """Sayt eski 20 000 belgilik kesish bilan ishlayotgan bo'lsa, uzun matn kesilishi mumkin."""
    if SITE_TEXT_WARN_CHARS and len(text_value) > SITE_TEXT_WARN_CHARS:
        return (
            f"\n\n⚠️ Matn {len(text_value)} belgi. Sayt API'si ilgari {SITE_TEXT_WARN_CHARS} belgidan "
            "keyingi qismni kesib tashlagan: yuborishdan oldin saytda limit oshirilganini tekshiring."
        )
    return ""


# ------------------------------------------------------------------------------
# Yangi post yaratish (/new): sarlavha -> matn -> kategoriya -> rasm -> ko'rib chiqish
# ------------------------------------------------------------------------------

def _cancel_row(pid: int) -> list[InlineKeyboardButton]:
    return [_btn("❌ Bekor qilish", cb("x", pid))]


def title_prompt(post: dict) -> Screen:
    return (
        f"➕ Yangi post (#{post['id']})\n\n1/4 · ✏️ Post sarlavhasini yuboring "
        f"(1–{MAX_TITLE_LEN} belgi).\n\nBekor qilish: /cancel",
        Markup([_cancel_row(post["id"])]),
    )


def content_prompt(post: dict) -> Screen:
    return (
        f"📌 {preview(effective_title(post), 150)}\n\n2/4 · 📝 Post matnini yuboring "
        f"(1–{MAX_TEXT_WORDS} so'z). Abzatslar bo'sh qator bilan ajratiladi.\n\n"
        "ℹ️ Telegram bitta xabarga ~4000 belgigacha sig'diradi. Matn uzunroq bo'lsa, uni ketma-ket "
        "bir necha xabarda yuboring (uzun matnni qo'yib yuborsangiz, Telegram o'zi bo'laklaydi): "
        "bot ularni birlashtiradi, oxirida «✅ Tayyor» tugmasini bosasiz.\n\nBekor qilish: /cancel",
        Markup([_cancel_row(post["id"])]),
    )


def images_prompt(post: dict) -> Screen:
    pid = post["id"]
    return (
        f"📌 {preview(effective_title(post), 150)}\n📂 Kategoriya: {_category_label(post)}\n\n"
        f"4/4 · 🖼 Rasm yuboring (bittadan yoki albom, {MAX_IMAGES} tagacha; JPEG/PNG/WebP). "
        "Rasm bo'lmasa, pastdagi tugmani bosing.\n\n"
        f"{_image_line(post)}",
        Markup([
            [_btn("➡️ Ko'rib chiqish" if all_images(post) else "➡️ Rasmsiz davom etish", cb("dn", pid))],
            _cancel_row(pid),
        ]),
    )


def draft_screen(post: dict) -> Screen:
    """Qoralama boshqa joydan (ro'yxat) ochilganda: hozirgi qadamga mos ekran."""
    state = db.get_state(post["admin_id"]) if post.get("admin_id") else None
    step = state["action"] if state and state["post_id"] == post["id"] else None
    if step == "new_content":
        return content_prompt(post)
    if step == "new_images":
        return images_prompt(post)
    return title_prompt(post)


# ------------------------------------------------------------------------------
# Yangi post xabari (kanal)
# ------------------------------------------------------------------------------

def notification_text(post: dict) -> str:
    lines = [
        f"🆕 Yangi post aniqlandi! (#{post['id']})",
        "",
        f"📌 {effective_title(post)}",
        f"📣 Manba: {post.get('source_title') or '—'}",
        f"🕒 {format_local(post.get('source_date') or post.get('created_at'))}",
        _image_line(post),
        "",
        f"📝 {preview(effective_text(post), 700) or '(matn yo‘q — yuborishdan oldin matn kiriting)'}",
    ]
    return "\n".join(lines) + _notes(post)


def notification_keyboard(post_id: int) -> Markup:
    return Markup([
        [_btn("📤 Nashr qilishga o'tish", cb("y", post_id))],
        [_btn("❌ Bekor qilish", cb("x", post_id)), _btn("⏭ O'tkazib yuborish", cb("s", post_id))],
    ])


# ------------------------------------------------------------------------------
# Kategoriya
# ------------------------------------------------------------------------------

def category_screen(post: dict, categories: list[Category], page: int) -> Screen:
    pid = post["id"]
    nav = [_btn("⬅️ Orqaga", cb("b", pid)), _btn("❌ Bekor qilish", cb("x", pid))]
    if not categories:
        return (
            "⚠️ Saytda faol kategoriya topilmadi.\n\n"
            "Admin panelda (Kategoriyalar) kamida bitta faol kategoriya yarating, "
            "so'ng «🔄 Yangilash» ni bosing.",
            Markup([[_btn("🔄 Yangilash", cb("rf", pid, 0))], nav]),
        )

    items, page, pages = paginate(categories, page)
    rows: list[list[InlineKeyboardButton]] = []
    row: list[InlineKeyboardButton] = []
    for category in items:
        mark = "✅ " if category.key == post.get("category_key") else ""
        row.append(_btn(f"{mark}{category.name('uz')}"[:40], cb("k", pid, category.id)))
        if len(row) == 2:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    if pages > 1:
        rows.append([
            _btn("◀️", cb("c", pid, page - 1)) if page > 0 else _btn("·", cb("noop", pid)),
            _btn(f"{page + 1}/{pages}", cb("noop", pid)),
            _btn("▶️", cb("c", pid, page + 1)) if page < pages - 1 else _btn("·", cb("noop", pid)),
        ])
    rows.append([_btn("🔄 Yangilash", cb("rf", pid, page))])
    rows.append(nav)
    step = "3/4 · " if db.is_created(post) else ""
    return f"{step}📂 Kategoriyani tanlang\n\n📌 {preview(effective_title(post), 120)}", Markup(rows)


def category_error_screen(post: dict, reason: str) -> Screen:
    pid = post["id"]
    return (
        f"⚠️ Kategoriyalarni yuklab bo'lmadi\n\n{reason}",
        Markup([
            [_btn("🔄 Qayta urinish", cb("rf", pid, 0))],
            [_btn("⬅️ Orqaga", cb("b", pid)), _btn("❌ Bekor qilish", cb("x", pid))],
        ]),
    )


# ------------------------------------------------------------------------------
# Ko'rib chiqish (preview) va nashr
# ------------------------------------------------------------------------------

def confirmation_screen(post: dict) -> Screen:
    pid = post["id"]
    images = included(post)
    cover = cover_original_index(post)
    text_value = effective_text(post)
    lines = [
        "📋 Postni tekshiring",
        "",
        f"📌 Sarlavha: {effective_title(post)}",
        f"📂 Kategoriya: {_category_label(post)}",
        _image_line(post),
    ]
    if len(images) > 1:
        lines.append(f"⭐ Muqova: №{(cover or 0) + 1}")
    elif len(images) == 1:
        lines.append("⭐ Muqova: №1")
    lines.append(_words_line(text_value))
    lines += ["", f"📝 {preview(text_value, 1200) or '⚠️ Matn bo‘sh — «🛠 Tahrirlash» orqali matn kiriting.'}"]
    lines.append("\n🌐 Til: o'zbek (kirill). «Nashr etish» bosilgach, post saytda darhol ko'rinadi.")
    text = "\n".join(lines) + _site_warning(text_value) + _notes(post)
    return text, Markup([
        [_btn("🚀 Nashr etish", cb("ok", pid))],
        [_btn("✏️ Kategoriyani o'zgartirish", cb("chc", pid)), _btn("🛠 Tahrirlash", cb("e", pid))],
        [_btn("❌ Bekor qilish", cb("x", pid))],
    ])


# ------------------------------------------------------------------------------
# Tahrirlash
# ------------------------------------------------------------------------------

def edit_menu_screen(post: dict) -> Screen:
    pid = post["id"]
    text = (
        f"🛠 Postni tahrirlash (#{pid})\n\n"
        f"📌 {preview(effective_title(post), 150)}\n"
        f"📝 {preview(effective_text(post), 300) or '(matn yo‘q)'}\n"
        f"{_words_line(effective_text(post))}\n"
        f"{_image_line(post)}"
    )
    if not db.is_created(post):
        text += "\n\nTahrir faqat botning nusxasiga yoziladi; kanaldagi post o'zgarmaydi."
    rows = [
        [_btn("✏️ Sarlavha", cb("et", pid)), _btn("📝 Matn", cb("ex", pid))],
        [_btn("➕ Matn qo'shish (davomi)", cb("ea", pid))],
    ]
    if all_images(post):
        rows.append([_btn("⭐ Muqova", cb("ec", pid)), _btn("🗑 Rasmlarni olib tashlash", cb("ed", pid))])
    if not db.is_created(post) and (
        post.get("edited_title") is not None or post.get("edited_content") is not None
        or excluded_indexes(post) or (post.get("cover_index") or 0)
    ):
        rows.append([_btn("↩️ Asl holatga qaytarish", cb("rs", pid))])
    rows.append([_btn("⬅️ Orqaga", cb("b", pid))])
    return text, Markup(rows)


def input_prompt_screen(post: dict, action: str) -> Screen:
    if action == "title":
        text = (
            f"✏️ Yangi sarlavhani yuboring (1–{MAX_TITLE_LEN} belgi).\n\n"
            f"Hozirgi: {effective_title(post)}\n\nBekor qilish: /cancel"
        )
    else:
        text = (
            f"📝 Yangi matnni yuboring (1–{MAX_TEXT_WORDS} so'z). Matn Telegram'ning bitta xabar "
            "chegarasidan (~4000 belgi) uzun bo'lsa, uni bir necha xabarda yuboring va oxirida "
            "«✅ Tayyor» ni bosing.\n\nBekor qilish: /cancel"
        )
    return text, Markup([[_btn("⬅️ Orqaga", cb("e", post["id"]))]])


def collect_screen(post: dict, joined: str, *, new_flow: bool, append: bool) -> Screen:
    """Uzun matn bo'laklarini yig'ish holati: hozirgacha qabul qilingan hajm va tugmalar."""
    pid = post["id"]
    words = count_words(joined)
    over = words > MAX_TEXT_WORDS
    head = "➕ Matnning davomini yuboring." if append else "📝 Matn qabul qilinmoqda."
    lines = [
        head,
        "",
        f"Hozircha: {words} so'z, {len(joined)} belgi (limit: {MAX_TEXT_WORDS} so'z).",
    ]
    if over:
        lines += [
            "",
            f"⚠️ Limitdan {words - MAX_TEXT_WORDS} so'z ortiq. «✅ Tayyor» qabul qilinmaydi: "
            "«🧹 Qaytadan boshlash» ni bosing va qisqaroq matn yuboring.",
        ]
    else:
        lines += [
            "",
            "Yana bo'lak yuborishingiz mumkin. Hammasi kelgach «✅ Tayyor» ni bosing.",
        ]
    if joined:
        tail = joined[-200:].strip()
        lines += ["", f"Oxirgi qism: …{tail}"]
    back = _btn("❌ Bekor qilish", cb("x", pid)) if new_flow else _btn("⬅️ Orqaga", cb("e", pid))
    return "\n".join(lines), Markup([
        [_btn("✅ Tayyor", cb("cd", pid))],
        [_btn("🧹 Qaytadan boshlash", cb("cr", pid))],
        [back],
    ])


def cover_screen(post: dict) -> Screen:
    pid = post["id"]
    current = cover_original_index(post)
    items = included(post)
    if not items:
        return "⭐ Muqova uchun rasm qolmagan.", Markup([[_btn("⬅️ Orqaga", cb("e", pid))]])
    buttons = [
        _btn(("⭐ " if i == current else "") + f"№{i + 1}", cb("cv", pid, i)) for i, _ in items
    ]
    rows = [buttons[n:n + 5] for n in range(0, len(buttons), 5)]
    rows.append([_btn("⬅️ Orqaga", cb("e", pid))])
    return (
        "⭐ Muqova rasmini tanlang.\n\nRaqamlar yuqoridagi rasmlar ostidagi №N bilan mos.",
        Markup(rows),
    )


def remove_screen(post: dict) -> Screen:
    pid = post["id"]
    skip = excluded_indexes(post)
    buttons = [
        _btn(("↩️ " if i in skip else "🗑 ") + f"№{i + 1}", cb("rm", pid, i))
        for i, _ in enumerate(all_images(post))
    ]
    rows = [buttons[n:n + 5] for n in range(0, len(buttons), 5)]
    rows.append([_btn("⬅️ Orqaga", cb("e", pid))])
    return (
        "🗑 Saytga yuborilmaydigan rasmlarni belgilang (🗑 — olib tashlash, ↩️ — qaytarish).\n\n"
        f"{_image_line(post)}",
        Markup(rows),
    )


# ------------------------------------------------------------------------------
# Natija
# ------------------------------------------------------------------------------

def sent_screen(post: dict, result: PublishResult | None = None) -> Screen:
    uploaded = result.images if result and result.images is not None else len(included(post))
    title = (result.title if result and result.title else None) or effective_title(post)
    lines = [
        "✅ Post saytda nashr etildi",
        "",
        f"📰 {title}",
        f"📂 Kategoriya: {_category_label(post)}",
        f"🖼 Yuklangan rasmlar: {uploaded} ta",
        f"🆔 Maqola ID: {post.get('article_id') if post.get('article_id') is not None else '—'}",
        "📌 Holat: nashr etilgan (saytda darhol ko'rinadi)",
    ]
    if result and result.url:
        lines += ["", f"🔗 {result.url}"]
    if result and result.duplicate:
        lines.insert(1, "♻️ Bu post saytda allaqachon mavjud edi — yangi maqola yaratilmadi.")
    return "\n".join(lines), None


def failed_screen(post: dict) -> Screen:
    pid = post["id"]
    text = (
        f"❌ Nashr etib bo'lmadi (#{pid})\n\n"
        f"📌 {preview(effective_title(post), 150)}\n\n"
        f"{post.get('last_error') or 'Noma‘lum xato.'}\n\n"
        f"Urinishlar: {post.get('attempts') or 0}. Post yo'qolmadi; qayta yuborish xavfsiz "
        "(dublikat yaratilmaydi)."
    )
    return text, Markup([
        [_btn("🔁 Qayta yuborish", cb("rt", pid))],
        [_btn("❌ Bekor qilish", cb("x", pid))],
    ])


def final_screen(post: dict) -> Screen:
    label = STATUS_LABELS.get(post["status"], post["status"])
    extra = {
        db.CANCELLED: "Saytga yuborilmadi.",
        db.SKIPPED: "Saytga yuborilmadi.",
    }.get(post["status"], "")
    return f"{label}\n\n📌 {effective_title(post)}\n\n{extra}".strip(), None


def render_post(post: dict) -> Screen:
    """Postning joriy holatiga mos ekran (kategoriya ekrani alohida: u tarmoq talab qiladi)."""
    status = post["status"]
    if status == db.PENDING:
        return notification_text(post), notification_keyboard(post["id"])
    if status == db.DRAFTING:
        return draft_screen(post)
    if status == db.AWAITING_CONFIRMATION:
        return confirmation_screen(post)
    if status == db.REVIEWING:
        return edit_menu_screen(post)
    if status == db.SENDING:
        return f"⏳ Saytga yuborilmoqda...\n\n📌 {effective_title(post)}", None
    if status == db.SENT:
        return sent_screen(post)
    if status == db.FAILED:
        return failed_screen(post)
    return final_screen(post)


# ------------------------------------------------------------------------------
# Menyu, ro'yxatlar, statistika, yordam
# ------------------------------------------------------------------------------

def main_menu() -> Screen:
    waiting = db.count_by_status(db.OPEN)
    failed = db.count_by_status((db.FAILED,))
    rows = [[_btn("➕ Yangi post yaratish", "m:new")], [_btn(f"📋 Kutilayotganlar ({waiting})", "m:pending")]]
    if failed:
        rows.append([_btn(f"⚠️ Xatolar ({failed})", "m:failed")])
    rows.append([_btn("📊 Statistika", "m:stats"), _btn("ℹ️ Yordam", "m:help")])
    rows.append([_btn("🆔 ID olish (yangi admin uchun)", "m:id")])
    return (
        "🏠 Asosiy menyu\n\nYangi post yarating: sarlavha, matn, kategoriya va rasm kiritasiz, "
        "ko'rib chiqasiz va «🚀 Nashr etish» ni bosasiz — post saytda darhol ko'rinadi.",
        Markup(rows),
    )


def list_screen(kind: str, page: int) -> Screen:
    statuses = db.OPEN if kind == "pending" else (db.FAILED,)
    total = db.count_by_status(statuses)
    title = "📋 Kutilayotgan postlar" if kind == "pending" else "⚠️ Xato bilan tugagan postlar"
    if total == 0:
        empty = "Kutilayotgan postlar yo'q." if kind == "pending" else "Xato bilan tugagan postlar yo'q."
        return f"{title}\n\n{empty}", Markup([[_btn("🏠 Menyu", "m:menu")]])

    pages = max(1, -(-total // LIST_PAGE_SIZE))
    page = min(max(page, 0), pages - 1)
    posts = db.list_by_status(statuses, limit=LIST_PAGE_SIZE, offset=page * LIST_PAGE_SIZE)
    rows = []
    for post in posts:
        images = len(all_images(post))
        label = f"#{post['id']} · {preview(effective_title(post) or '(sarlavhasiz)', 28)}" + (f" · 🖼{images}" if images else "")
        rows.append([_btn(label, cb("v", post["id"]))])
    if pages > 1:
        rows.append([
            _btn("◀️", f"lp:{kind}:{page - 1}") if page > 0 else _btn("·", "m:noop"),
            _btn(f"{page + 1}/{pages}", "m:noop"),
            _btn("▶️", f"lp:{kind}:{page + 1}") if page < pages - 1 else _btn("·", "m:noop"),
        ])
    rows.append([_btn("🏠 Menyu", "m:menu")])
    return f"{title} ({total})\n\nPostni ochish uchun tanlang:", Markup(rows)


def stats_text() -> str:
    counts = db.status_counts()
    lines = ["📊 Statistika", ""]
    total = 0
    for status in db.ALL_STATUSES:
        number = counts.get(status, 0)
        total += number
        if number:
            lines.append(f"{STATUS_LABELS[status]}: {number}")
    lines.append(f"\nJami postlar: {total}")
    return "\n".join(lines)


HELP_TEXT = (
    "ℹ️ Yordam\n\n"
    "Butun tizim bitta tilda — o'zbek (kirill) ishlaydi.\n\n"
    "Yangi post: /new → sarlavha → matn → kategoriya → rasm → ko'rib chiqish → 🚀 Nashr etish.\n"
    "Nashr etish tugmasi postni saytga yuboradi va u darhol ko'rinadi; admin panelda "
    "qo'shimcha tasdiqlash kerak emas.\n\n"
    "Kanalga post tushsa, bot sizga xabar beradi; uni ham shu tartibda nashr qilish mumkin.\n\n"
    "Qabul qilinadi: matn (5000 so'zgacha) va rasm (10 tagacha, JPEG/PNG/WebP, har biri ≤ 5 MB).\n"
    "Uzun matn: Telegram bitta xabarga ~4000 belgi sig'diradi (rasm izohiga 1024). Uzunroq matnni "
    "ketma-ket bir necha xabarda yuboring va «✅ Tayyor» ni bosing; kanal postining davomini "
    "«🛠 Tahrirlash → ➕ Matn qo'shish» orqali kiriting.\n"
    "Video, GIF, audio, hujjat va stikerlar saytga yuborilmaydi.\n\n"
    "Yangi administrator qo'shish: uning Telegram ID raqami kerak. U botga /id yuborsin, "
    "yoki uning xabarini/kontaktini shu botga yuboring — bot ID'ni yozib beradi.\n\n"
    "Buyruqlar:\n"
    "/new — yangi post yaratish\n"
    "/start — asosiy menyu\n"
    "/pending — kutilayotgan postlar\n"
    "/failed — xato bilan tugagan postlar\n"
    "/stats — statistika\n"
    "/id — Telegram ID raqamini olish\n"
    "/cancel — joriy jarayonni to'xtatish\n"
    "/help — shu yordam"
)
