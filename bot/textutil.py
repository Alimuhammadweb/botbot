"""Matn yordamchilari: so'zlarni sanash, limitni tekshirish va uzun matn bo'laklarini birlashtirish.

So'z = harf/raqamlardan iborat ketma-ketlik (Unicode: o'zbek lotin va kirill, rus, ...).
Apostrof va defis so'z ichida qolsa (o'zbek, g‘oya, Ўзбекистон, ва-ҳоказо) bitta so'z hisoblanadi.
Faqat emoji/belgilardan iborat bo'laklar so'z emas; havola (URL) bitta so'z hisoblanadi.
"""

import re

from bot.config import MAX_TEXT_LEN, MAX_TEXT_WORDS

_LETTER = r"(?:[^\W_]|[\u0300-\u036f])"
# so'z ichidagi birlashtiruvchilar: ' ’ ʻ ʼ ‘ ` ´ - ‐ ‑
_JOINER = "['\u2019\u02bb\u02bc\u2018`\u00b4\\-\u2010\u2011]"
_WORD_RE = re.compile(rf"{_LETTER}+(?:{_JOINER}{_LETTER}+)*")
_URL_RE = re.compile(r"(?:https?://|www\.)\S+", re.IGNORECASE)

_SENTENCE_END = (".", "!", "?", "…", "»", "”", '"', ")", ":", ";", "\n")


def count_words(text: str) -> int:
    """Matndagi so'zlar soni (URL = 1 so'z, emoji/tinish belgilari hisobga olinmaydi)."""
    if not text:
        return 0
    return len(_WORD_RE.findall(_URL_RE.sub(" havola ", text)))


def text_problem(text: str) -> str | None:
    """Matn limitdan oshsa -- administratorga ko'rsatiladigan tushunarli xabar, aks holda None."""
    words = count_words(text)
    if words > MAX_TEXT_WORDS:
        return (
            f"Matn {words} so'z; ruxsat etilgani {MAX_TEXT_WORDS} so'z "
            f"({words - MAX_TEXT_WORDS} so'z ortiqcha). Matnni qisqartiring."
        )
    if len(text) > MAX_TEXT_LEN:
        return (
            f"Matn {len(text)} belgi; ruxsat etilgani {MAX_TEXT_LEN} belgi. "
            "Matnni qisqartiring."
        )
    return None


def join_chunks(chunks: list[str]) -> str:
    """
    Telegram bitta xabarni 4096 belgidan oshirmaydi: uzun matn bir necha xabarga bo'linadi.
    Bo'laklarni tartibda birlashtiradi: oldingi bo'lak gap oxiri bilan tugagan bo'lsa --
    yangi abzats, aks holda (gap o'rtasida bo'lingan) -- bitta bo'shliq.
    """
    result = ""
    for chunk in chunks:
        chunk = chunk.strip()
        if not chunk:
            continue
        if not result:
            result = chunk
        elif result.endswith(_SENTENCE_END):
            result += "\n\n" + chunk
        else:
            result += " " + chunk
    return result
