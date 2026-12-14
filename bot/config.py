"""Konfiguratsiya (.env / muhit o'zgaruvchilari) va maxfiy qiymatlarni yashirish."""

import os
import re
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


def _env(name: str) -> str | None:
    """Qiymatni o'qiydi; bo'shliq, \\r va tirnoqlarni olib tashlaydi."""
    value = os.getenv(name)
    if value is None:
        return None
    value = value.strip().strip('"').strip("'").strip()
    return value or None


def _env_number(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = _env(name)
    if raw is None:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise ValueError(f"{name} son bo'lishi kerak (hozir: {raw!r})!") from None
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} {minimum} va {maximum} oralig'ida bo'lishi kerak!")
    return value


BOT_TOKEN = _env("BOT_TOKEN")
API_URL = _env("API_URL")
# Saytdagi BOT_API_SECRET bilan bir xil qiymat. Eski nom (API_SECRET) ham qabul qilinadi.
API_SECRET = _env("API_SECRET") or _env("BOT_API_SECRET")
_ADMIN_RAW = _env("ADMIN_ID")
_SOURCE_RAW = _env("SOURCE_CHANNEL_ID")
DB_PATH = _env("DB_PATH") or str(BASE_DIR / "bot_data.sqlite3")
CACHE_DIR = _env("MEDIA_CACHE_DIR") or str(BASE_DIR / "media_cache")

# ---- Post qoidalari -------------------------------------------------------
MAX_TITLE_LEN = 200            # sayt: title.slice(0, 200)
# Matn limiti SO'Z bilan o'lchanadi. MAX_TEXT_LEN -- faqat g'ayritabiiy (masalan, bo'shliqsiz
# juda uzun) matnlardan himoya uchun belgilar bo'yicha yuqori chegara.
MAX_TEXT_WORDS = int(_env_number("MAX_TEXT_WORDS", 5000, 1, 100_000))
MAX_TEXT_LEN = int(_env_number("MAX_TEXT_LEN", 120_000, 1_000, 5_000_000))
# Sayt API'si ilgari text.slice(0, 20000) bilan kesgan. Matn shundan uzun bo'lsa bot
# ko'rib chiqish ekranida ogohlantiradi (sayt kodi yangilanmagan bo'lsa matn kesilishi mumkin).
# Sayt yangilangach SITE_TEXT_WARN_CHARS=0 qilib ogohlantirishni o'chiring.
SITE_TEXT_WARN_CHARS = int(_env_number("SITE_TEXT_WARN_CHARS", 20000, 0, 5_000_000))
MAX_IMAGES = 10                # sayt: bir so'rovda 10 tagacha rasm
MAX_IMAGE_BYTES = 5 * 1024 * 1024
# Vercel funksiyalari so'rov tanasini 4.5 MB bilan cheklaydi (rasmlar + matn + multipart
# sarlavhalari). Shuning uchun jami hajm uchun xavfsiz chegara:
MAX_REQUEST_BYTES = int(_env_number("MAX_REQUEST_BYTES", 4_200_000, 100_000, 100_000_000))

# ---- Albomlar ----------------------------------------------------------------
# Telegram albom xabarlarini deyarli bir vaqtda yetkazadi. Oxirgi xabardan keyin shuncha
# jim turilsa, albom tugagan deb hisoblanadi (har yangi xabar kutishni qayta boshlaydi).
ALBUM_QUIET_SECONDS = _env_number("ALBUM_QUIET_SECONDS", 2.5, 0.0, 60.0)
ALBUM_MAX_WAIT_SECONDS = _env_number("ALBUM_MAX_WAIT_SECONDS", 20.0, 1.0, 300.0)

# ---- Sayt API ----------------------------------------------------------------
API_CONNECT_TIMEOUT = _env_number("API_CONNECT_TIMEOUT", 10.0, 1.0, 120.0)
API_READ_TIMEOUT = _env_number("API_READ_TIMEOUT", 60.0, 1.0, 600.0)
API_WRITE_TIMEOUT = _env_number("API_WRITE_TIMEOUT", 60.0, 1.0, 600.0)
API_MAX_ATTEMPTS = int(_env_number("API_MAX_ATTEMPTS", 3, 1, 6))
CATEGORY_CACHE_SECONDS = _env_number("CATEGORY_CACHE_SECONDS", 300.0, 0.0, 86400.0)
CATEGORY_PAGE_SIZE = 8

# Yangiliklar xonasi vaqt zonasi (Asia/Tashkent = UTC+5, yozgi vaqt yo'q)
TZ_OFFSET_MIN = int(_env_number("TZ_OFFSET_MIN", 300, -720, 840))

if not BOT_TOKEN:
    raise ValueError("BOT_TOKEN .env faylida topilmadi!")

if ":" not in BOT_TOKEN:
    raise ValueError(
        "BOT_TOKEN formati noto'g'ri (123456:ABC... ko'rinishida bo'lishi kerak)!"
    )

if not API_URL:
    raise ValueError(
        "API_URL .env faylida topilmadi! "
        "(API_URL=https://<sayt>/api/bot/posts ko'rinishida bo'lsin)"
    )

if not API_URL.startswith(("http://", "https://")):
    raise ValueError("API_URL http:// yoki https:// bilan boshlanishi kerak!")

if not API_SECRET:
    raise ValueError("API_SECRET (yoki BOT_API_SECRET) .env faylida topilmadi!")

if not _ADMIN_RAW:
    raise ValueError("ADMIN_ID .env faylida topilmadi!")

try:
    # Bir nechta administrator vergul bilan: ADMIN_ID=111,222 (birinchisiga xabar boradi)
    ADMIN_IDS: tuple[int, ...] = tuple(
        int(part) for part in re.split(r"[,\s]+", _ADMIN_RAW) if part
    )
except ValueError:
    raise ValueError(
        f"ADMIN_ID butun son(lar) bo'lishi kerak (hozir: {_ADMIN_RAW!r})!"
    ) from None

if not ADMIN_IDS:
    raise ValueError("ADMIN_ID bo'sh bo'lmasligi kerak!")

ADMIN_ID = ADMIN_IDS[0]

# Ixtiyoriy: faqat shu kanaldan kelgan postlar qabul qilinadi (-100... ID yoki @username).
SOURCE_CHANNEL_ID: int | None = None
SOURCE_CHANNEL_USERNAME: str | None = None
if _SOURCE_RAW:
    if re.fullmatch(r"-?\d+", _SOURCE_RAW):
        SOURCE_CHANNEL_ID = int(_SOURCE_RAW)
    else:
        SOURCE_CHANNEL_USERNAME = _SOURCE_RAW.lstrip("@").lower()


def _derive_categories_url(api_url: str) -> str:
    """https://sayt/api/bot/posts  ->  https://sayt/api/bot/categories"""
    parts = urlsplit(api_url.rstrip("/"))
    head, _, last = parts.path.rpartition("/")
    path = f"{head}/categories" if last else "/categories"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


CATEGORIES_URL = _env("CATEGORIES_URL") or _derive_categories_url(API_URL)

_BEARER_RE = re.compile(r"(?i)(bearer\s+)[^\s'\"]+")


def redact(text) -> str:
    """Xato matnlaridan maxfiy kalitlarni (token, API secret, Bearer) yashiradi."""
    result = str(text)
    for secret in (BOT_TOKEN, API_SECRET):
        if secret:
            result = result.replace(secret, "***")
    return _BEARER_RE.sub(r"\1***", result)
