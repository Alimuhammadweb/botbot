"""Sayt kategoriyalarini yuklash, keshlash va sahifalash. Kategoriya nomlari hech qachon qattiq yozilmaydi."""

import time

from bot.api import Category, fetch_categories
from bot.config import CATEGORY_CACHE_SECONDS, CATEGORY_PAGE_SIZE

_cache: tuple[float, list[Category]] | None = None


def clear_cache() -> None:
    global _cache
    _cache = None


async def get_categories(force: bool = False) -> list[Category]:
    """Keshdan (muddati o'tmagan bo'lsa) yoki saytdan. Xatoda ApiError ko'tariladi."""
    global _cache
    now = time.monotonic()
    if not force and _cache and now - _cache[0] < CATEGORY_CACHE_SECONDS:
        return _cache[1]
    categories = await fetch_categories()
    _cache = (time.monotonic(), categories)
    return categories


def cached_name(key: str | None, lang: str | None) -> str:
    """Kesh bo'yicha kategoriya nomi (tarmoqsiz). Topilmasa -- kalitning o'zi."""
    if not key:
        return "—"
    if _cache:
        for category in _cache[1]:
            if category.key == key:
                return category.name(lang or "uz")
    return key


def paginate(
    categories: list[Category], page: int, size: int = CATEGORY_PAGE_SIZE
) -> tuple[list[Category], int, int]:
    """(sahifadagi kategoriyalar, to'g'rilangan sahifa raqami, jami sahifalar)"""
    pages = max(1, -(-len(categories) // size))
    page = min(max(page, 0), pages - 1)
    return categories[page * size:(page + 1) * size], page, pages
