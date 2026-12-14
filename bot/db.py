"""
Postlar, administrator holatlari va albom bo'laklari uchun doimiy saqlash (SQLite).

Sxema versiyasi PRAGMA user_version orqali yuritiladi:
  0/1 -- eski bot jadvali (posts: pending/sending/sent/rejected/failed)
  2   -- joriy sxema (til, kategoriya, tahrir, albom, idempotency, admin_state, album_parts)
Eski ma'lumotlar o'chirilmaydi: ustunlar ALTER TABLE bilan qo'shiladi, 'rejected' -> 'cancelled'
ga o'tkaziladi va migratsiyadan oldin bazaning zaxira nusxasi olinadi.
"""

import json
import logging
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from bot.config import DB_PATH
from bot.logging_setup import log_event

log = logging.getLogger(__name__)

SCHEMA_VERSION = 2

# --- holatlar ------------------------------------------------------------------
PENDING = "pending"
REVIEWING = "reviewing"
DRAFTING = "drafting"  # /new: administrator sarlavha, matn va rasmlarni kiritmoqda
LEGACY_AWAITING_LANGUAGE = "awaiting_language"  # eski versiya; init_db() uni kategoriya bosqichiga o'tkazadi
AWAITING_CATEGORY = "awaiting_category"
AWAITING_CONFIRMATION = "awaiting_confirmation"
SENDING = "sending"
SENT = "sent"
CANCELLED = "cancelled"
SKIPPED = "skipped"
FAILED = "failed"
LEGACY_REJECTED = "rejected"  # faqat migratsiya uchun

ALL_STATUSES = (
    PENDING, REVIEWING, DRAFTING, AWAITING_CATEGORY, AWAITING_CONFIRMATION,
    SENDING, SENT, CANCELLED, SKIPPED, FAILED,
)
# Administrator ko'rib chiqayotgan (hali yuborilmagan) bosqichlar
WORKFLOW = (REVIEWING, DRAFTING, AWAITING_CATEGORY, AWAITING_CONFIRMATION)
# /new orqali botda yaratilgan postlarning external_id prefiksi (kanal postlaridan farqlash uchun)
CREATED_PREFIX = "new:"
OPEN = (PENDING,) + WORKFLOW
TERMINAL = (SENT, CANCELLED, SKIPPED)

_COLUMNS = {  # posts jadvaliga qo'shiladigan ustunlar (migratsiya va yangi baza uchun bir xil)
    "media_group_id": "TEXT",
    "source_title": "TEXT",
    "source_date": "TEXT",
    "edited_title": "TEXT",
    "edited_content": "TEXT",
    "language": "TEXT",
    "category_key": "TEXT",
    "cover_index": "INTEGER NOT NULL DEFAULT 0",
    "excluded_images": "TEXT",
    "admin_id": "INTEGER",
    "article_id": "INTEGER",
    "article_status": "TEXT",
    "attempts": "INTEGER NOT NULL DEFAULT 0",
    "idempotency_key": "TEXT",
    "notes": "TEXT",
}
# transition()/update_fields() orqali o'zgartirish mumkin bo'lgan ustunlar (SQL in'ektsiyadan himoya)
_WRITABLE = set(_COLUMNS) | {
    "title", "content", "media", "last_error", "site_ref", "admin_message_id",
}

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _db() -> sqlite3.Connection:
    global _conn

    if _conn is None:
        Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)

        _conn = sqlite3.connect(
            DB_PATH,
            check_same_thread=False,
            isolation_level=None,
        )
        _conn.row_factory = sqlite3.Row
        # Ikkinchi nusxa tasodifan ochilsa ham "database is locked" bo'lmasligi uchun
        _conn.execute("PRAGMA busy_timeout = 5000")
        _conn.execute("PRAGMA journal_mode = WAL")

    return _conn


def close() -> None:
    global _conn
    with _lock:
        if _conn is not None:
            _conn.close()
            _conn = None


# ==============================================================================
# SXEMA VA MIGRATSIYA
# ==============================================================================

_CREATE_POSTS = """
CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_id TEXT NOT NULL UNIQUE,
    chat_id INTEGER,
    message_id INTEGER,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    media TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    admin_message_id INTEGER,
    site_ref TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
"""

_CREATE_AUX = """
CREATE TABLE IF NOT EXISTS admin_state (
    admin_id INTEGER PRIMARY KEY,
    post_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    chat_id INTEGER,
    message_id INTEGER,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS album_parts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    media_group_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    image TEXT,
    unsupported TEXT,
    source_title TEXT,
    msg_date TEXT,
    received_at TEXT NOT NULL,
    UNIQUE (chat_id, media_group_id, message_id)
);
CREATE TABLE IF NOT EXISTS text_chunks (
    post_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (post_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status);
CREATE INDEX IF NOT EXISTS idx_posts_group ON posts(chat_id, media_group_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_idempotency
    ON posts(idempotency_key) WHERE idempotency_key IS NOT NULL;
"""


def _columns(db: sqlite3.Connection) -> set[str]:
    return {row["name"] for row in db.execute("PRAGMA table_info(posts)")}


def _backup(db: sqlite3.Connection, version: int) -> str | None:
    """Migratsiyadan oldin SQLite backup API bilan (WAL uchun xavfsiz) nusxa oladi."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    target = f"{DB_PATH}.bak-v{version}-{stamp}"
    dest = sqlite3.connect(target)
    try:
        db.backup(dest)
    finally:
        dest.close()
    return target


def _migrate(db: sqlite3.Connection) -> None:
    version = db.execute("PRAGMA user_version").fetchone()[0]
    existing = db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='posts'"
    ).fetchone()

    if version >= SCHEMA_VERSION and existing:
        db.executescript(_CREATE_AUX)  # IF NOT EXISTS -- zararsiz
        return

    backup_path = None
    if existing:
        rows = db.execute("SELECT COUNT(*) FROM posts").fetchone()[0]
        if rows:
            backup_path = _backup(db, version)

    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute(_CREATE_POSTS)
        present = _columns(db)
        for name, decl in _COLUMNS.items():
            if name not in present:
                db.execute(f"ALTER TABLE posts ADD COLUMN {name} {decl}")
        # Eski 'rejected' = hozirgi 'cancelled' (ma'lumot saqlanadi, faqat nomi o'zgaradi)
        db.execute("UPDATE posts SET status = ? WHERE status = ?", (CANCELLED, LEGACY_REJECTED))
        # Eski postlar uchun idempotency kaliti: yangi formatdagi kalit bilan bir xil ("tg:<chat>:<msg>")
        db.execute(
            "UPDATE posts SET idempotency_key = 'tg:' || external_id WHERE idempotency_key IS NULL"
        )
    except Exception:
        db.execute("ROLLBACK")
        raise
    else:
        db.execute("COMMIT")

    db.executescript(_CREATE_AUX)
    db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    log_event(
        log, logging.INFO, "db_migrated",
        from_version=version, to_version=SCHEMA_VERSION, backup=backup_path,
    )


def init_db() -> int:
    """
    Bazani yaratadi/migratsiya qiladi va qotib qolgan 'sending' postlarni tiklaydi.
    Qaytaradi: tiklangan (failed ga o'tkazilgan) postlar soni.
    """
    with _lock:
        db = _db()
        _migrate(db)
        # Til bosqichi olib tashlandi (yagona til: o'zbek kirill). Hech narsa o'chirilmaydi:
        # kutayotgan postlar kategoriya bosqichiga o'tadi.
        db.execute("UPDATE posts SET status = ?, updated_at = ? WHERE status = ?",
                   (AWAITING_CATEGORY, _now(), LEGACY_AWAITING_LANGUAGE))
        return recover_stuck()


def recover_stuck() -> int:
    """Bot yuborish paytida to'xtagan bo'lsa: 'sending' -> 'failed'.

    Qayta yuborish xavfsiz: har bir post doimiy Idempotency-Key bilan yuboriladi, shuning
    uchun sayt allaqachon qabul qilgan bo'lsa ham dublikat yaratilmaydi."""
    with _lock:
        cur = _db().execute(
            "UPDATE posts SET status = ?, last_error = ?, updated_at = ? WHERE status = ?",
            (
                FAILED,
                "Bot yuborish paytida qayta ishga tushgan. Qayta yuborish xavfsiz "
                "(dublikat yaratilmaydi).",
                _now(),
                SENDING,
            ),
        )
        return cur.rowcount


# ==============================================================================
# POSTLAR
# ==============================================================================

def create_post(
    *,
    external_id: str,
    chat_id: int,
    message_id: int,
    title: str,
    content: str,
    media: dict | list | None = None,
    media_group_id: str | None = None,
    source_title: str | None = None,
    source_date: str | None = None,
    notes: str | None = None,
    idempotency_key: str | None = None,
) -> dict | None:
    """Yangi post yaratadi. Takroriy external_id bo'lsa None qaytaradi."""

    now = _now()
    key = idempotency_key or f"tg:{external_id}"

    with _lock:
        db = _db()

        cur = db.execute(
            """
            INSERT OR IGNORE INTO posts
            (
                external_id, chat_id, message_id, title, content, media, status,
                media_group_id, source_title, source_date, notes, idempotency_key,
                created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                external_id, chat_id, message_id, title, content,
                json.dumps(media, ensure_ascii=False) if media else None,
                PENDING, media_group_id, source_title, source_date, notes, key,
                now, now,
            ),
        )

        if cur.rowcount == 0:
            return None

        return get_post(cur.lastrowid)


def is_created(post: dict) -> bool:
    """Post botda /new orqali yaratilganmi (kanal posti emas)."""
    return str(post.get("external_id") or "").startswith(CREATED_PREFIX)


def create_draft(admin_id: int, chat_id: int) -> dict:
    """Bo'sh qoralama: administrator sarlavha, matn, kategoriya va rasmlarni bosqichma-bosqich kiritadi."""
    import uuid

    now = _now()
    token = uuid.uuid4().hex
    with _lock:
        cur = _db().execute(
            """
            INSERT INTO posts
            (external_id, chat_id, message_id, title, content, status, admin_id,
             idempotency_key, created_at, updated_at)
            VALUES (?, ?, 0, '', '', ?, ?, ?, ?, ?)
            """,
            (f"{CREATED_PREFIX}{token}", chat_id, DRAFTING, admin_id, f"tg:new:{token}", now, now),
        )
        return get_post(cur.lastrowid)


def abandon_drafts(admin_id: int) -> int:
    """Yangi /new boshlanganda administratorning eski tugallanmagan qoralamalarini bekor qiladi."""
    with _lock:
        cur = _db().execute(
            "UPDATE posts SET status = ?, updated_at = ? WHERE admin_id = ? AND status = ? "
            "AND external_id LIKE ?",
            (CANCELLED, _now(), admin_id, DRAFTING, f"{CREATED_PREFIX}%"),
        )
        return cur.rowcount


def add_draft_image(post_id: int, image: dict, max_images: int) -> str:
    """Qoralamaga rasm qo'shadi. 'added' | 'duplicate' | 'full' | 'closed'."""
    from bot.media import images_of

    with _lock:
        row = _db().execute(
            "SELECT media FROM posts WHERE id = ? AND status = ?", (post_id, DRAFTING)
        ).fetchone()
        if row is None:
            return "closed"
        images = images_of(json.loads(row["media"])) if row["media"] else []
        if any(i.get("file_unique_id") == image.get("file_unique_id") for i in images):
            return "duplicate"
        if len(images) >= max_images:
            return "full"
        images.append(image)
        _db().execute(
            "UPDATE posts SET media = ?, updated_at = ? WHERE id = ?",
            (json.dumps({"type": "album", "images": images}, ensure_ascii=False), _now(), post_id),
        )
        return "added"


def get_post(post_id: int) -> dict | None:
    with _lock:
        row = _db().execute("SELECT * FROM posts WHERE id = ?", (post_id,)).fetchone()
        return dict(row) if row else None


def get_by_external_id(external_id: str) -> dict | None:
    with _lock:
        row = _db().execute(
            "SELECT * FROM posts WHERE external_id = ?", (external_id,)
        ).fetchone()
        return dict(row) if row else None


def _in(statuses: Iterable[str]) -> tuple[str, list[str]]:
    values = list(statuses)
    return ",".join("?" * len(values)), values


def list_by_status(
    statuses: Iterable[str], *, limit: int = 50, offset: int = 0
) -> list[dict]:
    marks, values = _in(statuses)
    with _lock:
        rows = _db().execute(
            f"SELECT * FROM posts WHERE status IN ({marks}) ORDER BY id LIMIT ? OFFSET ?",
            (*values, limit, offset),
        ).fetchall()
        return [dict(row) for row in rows]


def count_by_status(statuses: Iterable[str]) -> int:
    marks, values = _in(statuses)
    with _lock:
        return _db().execute(
            f"SELECT COUNT(*) FROM posts WHERE status IN ({marks})", values
        ).fetchone()[0]


def status_counts() -> dict[str, int]:
    with _lock:
        rows = _db().execute(
            "SELECT status, COUNT(*) AS n FROM posts GROUP BY status"
        ).fetchall()
        return {row["status"]: row["n"] for row in rows}


def list_open() -> list[dict]:
    """Hali yuborilmagan (pending, ko'rib chiqilayotgan va failed) postlar."""
    return list_by_status(OPEN + (FAILED,), limit=1000)


def list_unannounced() -> list[dict]:
    """Adminga xabar hali yetib bormagan 'pending' postlar."""
    with _lock:
        rows = _db().execute(
            "SELECT * FROM posts WHERE status = ? AND admin_message_id IS NULL ORDER BY id",
            (PENDING,),
        ).fetchall()
        return [dict(row) for row in rows]


def set_admin_message(post_id: int, admin_message_id: int) -> None:
    update_fields(post_id, admin_message_id=admin_message_id)


def transition(
    post_id: int,
    expected: Iterable[str],
    new_status: str | None,
    *,
    actor: int | None = None,
    inc_attempts: bool = False,
    **fields: Any,
) -> bool:
    """
    Atomik holat o'zgartirish: faqat joriy holat `expected` ichida bo'lsa (va post boshqa
    administratorga biriktirilmagan bo'lsa) yangilaydi. True -- yangilandi.

    - actor berilsa: post actor'ga biriktiriladi (admin_id), boshqa admin'da bo'lsa rad etiladi.
    - fields: qo'shimcha ustunlar (faqat _WRITABLE). `admin_id=None` biriktirishni bo'shatadi.
    - new_status=None: holat o'zgarmaydi, faqat maydonlar yangilanadi (tahrirlash).
    """
    unknown = set(fields) - _WRITABLE
    if unknown:
        raise ValueError(f"Ruxsat etilmagan ustun(lar): {sorted(unknown)}")

    sets: list[str] = ["updated_at = ?"]
    params: list[Any] = [_now()]

    if new_status is not None:
        sets.append("status = ?")
        params.append(new_status)
    if inc_attempts:
        sets.append("attempts = attempts + 1")
    for column, value in fields.items():
        sets.append(f"{column} = ?")
        params.append(value)
    if actor is not None and "admin_id" not in fields:
        sets.append("admin_id = COALESCE(admin_id, ?)")
        params.append(actor)

    marks, values = _in(expected)
    where = f"id = ? AND status IN ({marks})"
    params += [post_id, *values]
    if actor is not None:
        where += " AND (admin_id IS NULL OR admin_id = ?)"
        params.append(actor)

    with _lock:
        cur = _db().execute(f"UPDATE posts SET {', '.join(sets)} WHERE {where}", params)
        return cur.rowcount == 1


def update_fields(post_id: int, **fields: Any) -> None:
    """Holatni tekshirmasdan maydonlarni yangilaydi (ichki foydalanish)."""
    unknown = set(fields) - _WRITABLE
    if unknown:
        raise ValueError(f"Ruxsat etilmagan ustun(lar): {sorted(unknown)}")
    assignments = ", ".join(f"{column} = ?" for column in fields)
    with _lock:
        _db().execute(
            f"UPDATE posts SET {assignments}, updated_at = ? WHERE id = ?",
            (*fields.values(), _now(), post_id),
        )


def mark_sent(
    post_id: int, article_id: int | None, article_status: str | None = None
) -> None:
    with _lock:
        _db().execute(
            """
            UPDATE posts
            SET status = ?, article_id = ?, article_status = ?, site_ref = ?,
                last_error = NULL, updated_at = ?
            WHERE id = ?
            """,
            (
                SENT, article_id, article_status,
                str(article_id) if article_id is not None else None,
                _now(), post_id,
            ),
        )


def mark_failed(post_id: int, error: str) -> None:
    """Yuborish muvaffaqiyatsiz: post yo'qolmaydi, 'failed' bo'lib qayta urinishga tayyor."""
    with _lock:
        _db().execute(
            """
            UPDATE posts SET status = ?, last_error = ?, updated_at = ?
            WHERE id = ? AND status NOT IN (?, ?, ?)
            """,
            (FAILED, error[:500], _now(), post_id, SENT, CANCELLED, SKIPPED),
        )


def release_workflows(admin_id: int) -> list[int]:
    """/cancel: tugallanmagan jarayonlar. Kanal postlari 'pending' ga qaytadi (post saqlanadi);
    /new orqali yaratilgan qoralamalar bekor qilinadi (ularning kanaldagi asli yo'q)."""
    marks, values = _in(WORKFLOW)
    with _lock:
        rows = _db().execute(
            f"SELECT id, external_id FROM posts WHERE admin_id = ? AND status IN ({marks})",
            (admin_id, *values),
        ).fetchall()
        released: list[int] = []
        for row in rows:
            created = str(row["external_id"]).startswith(CREATED_PREFIX)
            cur = _db().execute(
                "UPDATE posts SET status = ?, admin_id = ?, language = NULL, "
                "category_key = ?, updated_at = ? "
                f"WHERE id = ? AND status IN ({marks})",
                (CANCELLED if created else PENDING, admin_id if created else None,
                 None, _now(), row["id"], *values),
            )
            if cur.rowcount:
                released.append(row["id"])
        return released


def append_image(post_id: int, image: dict, extra_text: str = "") -> bool:
    """Albomga kech kelgan rasmni hali 'pending' postga qo'shadi (boshqa holatda -- False)."""
    from bot.media import images_of  # kech import: aylanma bog'liqlikdan qochish

    with _lock:
        row = _db().execute(
            "SELECT media, content FROM posts WHERE id = ? AND status = ?",
            (post_id, PENDING),
        ).fetchone()
        if row is None:
            return False
        images = images_of(json.loads(row["media"])) if row["media"] else []
        if any(i.get("file_unique_id") == image.get("file_unique_id") for i in images):
            return True
        images.append(image)
        cur = _db().execute(
            "UPDATE posts SET media = ?, content = ?, updated_at = ? "
            "WHERE id = ? AND status = ?",
            (
                json.dumps({"type": "album", "images": images}, ensure_ascii=False),
                row["content"] or extra_text,
                _now(), post_id, PENDING,
            ),
        )
        return cur.rowcount == 1


# ==============================================================================
# ADMINISTRATOR HOLATI (matn kiritishni kutish)
# ==============================================================================

def set_state(
    admin_id: int, post_id: int, action: str, chat_id: int | None, message_id: int | None
) -> None:
    with _lock:
        _db().execute(
            """
            INSERT INTO admin_state (admin_id, post_id, action, chat_id, message_id, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(admin_id) DO UPDATE SET
                post_id = excluded.post_id, action = excluded.action,
                chat_id = excluded.chat_id, message_id = excluded.message_id,
                updated_at = excluded.updated_at
            """,
            (admin_id, post_id, action, chat_id, message_id, _now()),
        )


def get_state(admin_id: int) -> dict | None:
    with _lock:
        row = _db().execute(
            "SELECT * FROM admin_state WHERE admin_id = ?", (admin_id,)
        ).fetchone()
        return dict(row) if row else None


def clear_state(admin_id: int) -> None:
    with _lock:
        _db().execute("DELETE FROM admin_state WHERE admin_id = ?", (admin_id,))


def clear_states_for_post(post_id: int) -> None:
    with _lock:
        _db().execute("DELETE FROM admin_state WHERE post_id = ?", (post_id,))
        _db().execute("DELETE FROM text_chunks WHERE post_id = ?", (post_id,))


# ==============================================================================
# UZUN MATN BO'LAKLARI (Telegram bitta xabarga ~4096 belgi sig'diradi)
# ==============================================================================

def add_text_chunk(post_id: int, message_id: int, text: str) -> None:
    """Bo'lak Telegram xabar ID'si bilan saqlanadi: xabarlar tartibsiz kelsa ham matn to'g'ri
    tartibda (ID bo'yicha) yig'iladi, takroriy xabar ikki marta qo'shilmaydi."""
    with _lock:
        _db().execute(
            "INSERT OR REPLACE INTO text_chunks (post_id, message_id, text) VALUES (?, ?, ?)",
            (post_id, message_id, text),
        )


def text_chunks(post_id: int) -> list[str]:
    with _lock:
        rows = _db().execute(
            "SELECT text FROM text_chunks WHERE post_id = ? ORDER BY message_id", (post_id,)
        ).fetchall()
        return [row["text"] for row in rows]


def clear_text_chunks(post_id: int, *, keep_base: bool = False) -> None:
    """keep_base=True: 0-raqamli bo'lak (qo'shishdan oldingi mavjud matn) qoladi."""
    with _lock:
        if keep_base:
            _db().execute("DELETE FROM text_chunks WHERE post_id = ? AND message_id <> 0", (post_id,))
        else:
            _db().execute("DELETE FROM text_chunks WHERE post_id = ?", (post_id,))


# ==============================================================================
# ALBOM BO'LAKLARI
# ==============================================================================

def add_album_part(
    *,
    chat_id: int,
    media_group_id: str,
    message_id: int,
    text: str,
    image: dict | None,
    unsupported: str | None,
    source_title: str | None,
    msg_date: str | None,
) -> bool:
    """Albom bo'lagini saqlaydi (restartdan keyin ham yo'qolmasligi uchun). Takror -- False."""
    with _lock:
        cur = _db().execute(
            """
            INSERT OR IGNORE INTO album_parts
            (chat_id, media_group_id, message_id, text, image, unsupported,
             source_title, msg_date, received_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                chat_id, media_group_id, message_id, text,
                json.dumps(image, ensure_ascii=False) if image else None,
                unsupported, source_title, msg_date, _now(),
            ),
        )
        return cur.rowcount == 1


def album_parts(chat_id: int, media_group_id: str) -> list[dict]:
    with _lock:
        rows = _db().execute(
            "SELECT * FROM album_parts WHERE chat_id = ? AND media_group_id = ? "
            "ORDER BY message_id",
            (chat_id, media_group_id),
        ).fetchall()
        parts = []
        for row in rows:
            part = dict(row)
            part["image"] = json.loads(part["image"]) if part["image"] else None
            parts.append(part)
        return parts


def delete_album_parts(part_ids: Iterable[int]) -> None:
    ids = list(part_ids)
    if not ids:
        return
    with _lock:
        _db().execute(
            f"DELETE FROM album_parts WHERE id IN ({','.join('?' * len(ids))})", ids
        )


def pending_album_groups() -> list[tuple[int, str]]:
    with _lock:
        rows = _db().execute(
            "SELECT DISTINCT chat_id, media_group_id FROM album_parts"
        ).fetchall()
        return [(row["chat_id"], row["media_group_id"]) for row in rows]
