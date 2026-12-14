"""
Rasmlarni Telegramdan yuklab olish, haqiqiy formatini (fayl imzosi) tekshirish, hajm
chegaralariga moslash va diskda keshlash.

Saytga rasmlar multipart/form-data orqali FAYL sifatida yuboriladi (Base64 emas).
"""

import asyncio
import hashlib
import logging
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path

from telegram.error import BadRequest

from bot.config import CACHE_DIR, MAX_IMAGE_BYTES, MAX_REQUEST_BYTES

log = logging.getLogger(__name__)

EXTENSIONS = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}


class ImageError(Exception):
    """Rasm yaroqsiz (format/hajm/yo'q). Qayta urinish o'zi foyda bermaydi."""


@dataclass(frozen=True)
class PreparedImage:
    """Saytga yuborishga tayyor rasm (tekshirilgan)."""

    filename: str
    mime: str
    data: bytes


# ------------------------------------------------------------------------------
# Format
# ------------------------------------------------------------------------------

def detect_image_type(data: bytes | bytearray) -> str | None:
    """Fayl sarlavhasiga (magic bytes) qarab haqiqiy formatni aniqlaydi."""
    head = bytes(data[:12])
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


# ------------------------------------------------------------------------------
# Bazadagi rasm ma'lumoti (JSON)
#   yangi:  {"type": "album", "images": [ {message_id, file_unique_id, sizes:[...]}, ... ]}
#   eski:   {"type": "photo", "sizes": [...]}  yoki  {"type": "photo", "file_id": "..."}
# ------------------------------------------------------------------------------

def _size_dict(size) -> dict:
    return {
        "file_id": size.file_id,
        "file_unique_id": size.file_unique_id,
        "width": size.width,
        "height": size.height,
        "file_size": size.file_size,
    }


def image_entry(photo_sizes, message_id: int | None) -> dict:
    """Telegram PhotoSize ro'yxatidan bitta rasm yozuvi."""
    sizes = [_size_dict(size) for size in photo_sizes]
    best = max(sizes, key=lambda s: (s["width"] or 0) * (s["height"] or 0))
    return {
        "message_id": message_id,
        "file_unique_id": best["file_unique_id"],
        "sizes": sizes,
    }


def build_media(images: list[dict]) -> dict | None:
    return {"type": "album", "images": images} if images else None


def images_of(media: dict | None) -> list[dict]:
    """Saqlangan media ma'lumotidan rasmlar ro'yxati (eski formatlar bilan ham ishlaydi)."""
    if not isinstance(media, dict):
        return []
    if media.get("type") == "album":
        return list(media.get("images") or [])
    if media.get("type") == "photo":
        sizes = media.get("sizes")
        if not sizes and media.get("file_id"):
            sizes = [{"file_id": media["file_id"]}]
        if not sizes:
            return []
        first = sizes[0]
        return [{
            "message_id": None,
            "file_unique_id": first.get("file_unique_id") or first.get("file_id"),
            "sizes": sizes,
        }]
    return []


def is_unsupported_media(media: dict | None) -> bool:
    """Eski bazadagi rasm bo'lmagan media (masalan video) yozuvimi."""
    return isinstance(media, dict) and media.get("type") not in (None, "photo", "album")


def sizes_of(image: dict) -> list[dict]:
    """Rasm o'lchamlari, kattasidan kichigiga."""
    return sorted(
        image.get("sizes") or [],
        key=lambda s: (s.get("width") or 0) * (s.get("height") or 0),
        reverse=True,
    )


def preview_file_id(image: dict) -> str | None:
    sizes = sizes_of(image)
    return sizes[0].get("file_id") if sizes else None


# ------------------------------------------------------------------------------
# Disk keshi (bir rasm qayta-qayta yuklanmasligi uchun)
# ------------------------------------------------------------------------------

def _cache_path(size: dict) -> Path:
    ident = size.get("file_unique_id") or size.get("file_id") or ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", ident):
        ident = hashlib.sha1(ident.encode()).hexdigest()
    return Path(CACHE_DIR) / f"{ident}.img"


def _read_cache(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except OSError:
        return None


def _write_cache(path: Path, data: bytes) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
    except OSError as error:  # kesh -- ixtiyoriy; yozilmasa ham ish davom etadi
        log.warning("media cache write failed: %s", error)


async def forget_images(images: list[dict]) -> None:
    """Post yakunlanganda (yuborildi/bekor/o'tkazildi) uning kesh fayllarini o'chiradi."""
    def _remove() -> None:
        for image in images:
            for size in image.get("sizes") or []:
                try:
                    _cache_path(size).unlink()
                except OSError:
                    pass

    await asyncio.to_thread(_remove)


def purge_old_cache(max_age_days: int = 14) -> int:
    """Eskirgan kesh fayllarini tozalaydi (ishga tushishda chaqiriladi)."""
    removed = 0
    cutoff = time.time() - max_age_days * 86400
    try:
        for entry in Path(CACHE_DIR).glob("*.img"):
            if entry.stat().st_mtime < cutoff:
                entry.unlink()
                removed += 1
    except OSError:
        pass
    return removed


# ------------------------------------------------------------------------------
# Yuklab olish va tekshirish
# ------------------------------------------------------------------------------

def _mb(n: int) -> str:
    return f"{n / 1024 / 1024:.1f} MB"


async def _download(bot, size: dict) -> tuple[bytes | None, bool]:
    """(bayt, keshdanmi). Bitta o'lchamni keshdan yoki Telegramdan oladi; 5 MB dan katta -- None.
    Keshga faqat TEKSHIRILGAN (yaroqli) rasm yoziladi (load() ichida)."""
    path = _cache_path(size)
    cached = await asyncio.to_thread(_read_cache, path)
    if cached:
        return (cached if len(cached) <= MAX_IMAGE_BYTES else None), True

    tg_file = await bot.get_file(size["file_id"])
    if tg_file.file_size and tg_file.file_size > MAX_IMAGE_BYTES:
        return None, False
    data = bytes(await tg_file.download_as_bytearray())
    if len(data) > MAX_IMAGE_BYTES:
        return None, False
    return data, False


async def prepare_images(bot, images: list[dict], reserve_bytes: int = 0) -> list[PreparedImage]:
    """
    Saytga yuboriladigan rasmlarni tayyorlaydi (tartib saqlanadi).

    - Har bir rasm uchun 5 MB dan oshmaydigan eng katta o'lcham tanlanadi.
    - Format fayl imzosi bo'yicha tekshiriladi (faqat JPEG/PNG/WebP).
    - Jami hajm (rasmlar + reserve_bytes: matn, sarlavha va multipart sarlavhalari) MAX_REQUEST_BYTES
      dan oshsa, eng katta rasmlar bosqichma-bosqich kichikroq o'lchamga almashtiriladi
      (Vercel so'rov hajmi chegarasi).
    - Yaroqsiz/yo'q rasm -> ImageError. Tarmoq xatolari (telegram.error) tashqariga chiqadi.
    """
    if not images:
        return []

    usable: list[list[dict]] = []
    for position, image in enumerate(images, start=1):
        sizes = [
            size for size in sizes_of(image)
            if not (size.get("file_size") and size["file_size"] > MAX_IMAGE_BYTES)
        ]
        if not sizes:
            raise ImageError(f"{position}-rasm hajmi {_mb(MAX_IMAGE_BYTES)} dan katta.")
        usable.append(sizes)

    chosen = [0] * len(images)
    payload: list[tuple[bytes, str]] = [(b"", "")] * len(images)

    async def load(i: int) -> None:
        while True:
            if chosen[i] >= len(usable[i]):
                raise ImageError(f"{i + 1}-rasm hajmi {_mb(MAX_IMAGE_BYTES)} dan katta.")
            try:
                data, cached = await _download(bot, usable[i][chosen[i]])
            except BadRequest as error:
                raise ImageError(
                    f"{i + 1}-rasmni Telegram’dan olib bo‘lmadi ({error.message})."
                ) from None
            if data is None:  # katta ekan -- keyingi (kichikroq) o'lcham
                chosen[i] += 1
                continue
            if not data:
                raise ImageError(f"{i + 1}-rasm: Telegram’dan bo‘sh fayl keldi.")
            mime = detect_image_type(data)
            if mime is None:
                raise ImageError(
                    f"{i + 1}-rasm formati qo‘llab-quvvatlanmaydi (faqat JPEG, PNG, WebP)."
                )
            if not cached:
                await asyncio.to_thread(_write_cache, _cache_path(usable[i][chosen[i]]), data)
            payload[i] = (data, mime)
            return

    for i in range(len(images)):
        await load(i)

    def total() -> int:
        return sum(len(data) for data, _ in payload) + reserve_bytes

    while total() > MAX_REQUEST_BYTES:
        smaller = [i for i in range(len(images)) if chosen[i] + 1 < len(usable[i])]
        if not smaller:
            raise ImageError(
                f"Rasmlar va matn jami hajmi {_mb(total())}: saytga bir so‘rovda "
                f"{_mb(MAX_REQUEST_BYTES)} dan ortiq yuborib bo‘lmaydi. "
                "Ba’zi rasmlarni olib tashlang (🛠 Tahrirlash)."
            )
        biggest = max(smaller, key=lambda k: len(payload[k][0]))
        chosen[biggest] += 1
        await load(biggest)

    return [
        PreparedImage(
            filename=f"photo_{i + 1}.{EXTENSIONS[mime]}", mime=mime, data=data
        )
        for i, (data, mime) in enumerate(payload)
    ]
