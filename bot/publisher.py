"""Tasdiqlangan postni saytga yuborish: rasmlarni tayyorlash, API chaqiruvi, natijani saqlash."""

import logging
from dataclasses import dataclass

from telegram.error import TelegramError

from bot import db
from bot.api import ApiError, PublishResult, publish_post
from bot.config import MAX_REQUEST_BYTES, redact
from bot.logging_setup import log_event
from bot.media import ImageError, forget_images, is_unsupported_media, prepare_images
from bot.textutil import text_problem
from bot.posts import (
    all_images, cover_position, effective_text, effective_title, included,
)

import json

log = logging.getLogger(__name__)


@dataclass
class Outcome:
    ok: bool
    result: PublishResult | None = None
    error: str = ""


def _fail(post_id: int, message: str, detail: str = "") -> Outcome:
    db.mark_failed(post_id, redact(message))
    log_event(log, logging.WARNING, "publish_failed", post_id=post_id,
              error=redact(message), detail=redact(detail))
    return Outcome(False, error=message)


async def publish(bot, post_id: int) -> Outcome:
    """
    Post 'sending' holatida bo'lishi kerak (chaqiruvchi atomik o'tkazgan).
    Natija bazaga yoziladi: 'sent' (article_id bilan) yoki 'failed' (last_error bilan).
    """
    post = db.get_post(post_id)
    if post is None or post["status"] != db.SENDING:
        return Outcome(False, error="Post yuborish holatida emas.")
    admin_id = post.get("admin_id")
    if not admin_id:
        return _fail(post_id, "Postga administrator biriktirilmagan.")

    try:
        raw = json.loads(post["media"]) if post.get("media") else None
        if is_unsupported_media(raw):
            raise ImageError(
                "Bu postdagi media turi qo'llab-quvvatlanmaydi (faqat rasm qabul qilinadi)."
            )
        text, title = effective_text(post), effective_title(post)
        problem = text_problem(text)
        if problem:  # limitdan oshgan matn saytga umuman yuborilmaydi
            return _fail(post_id, problem)
        # So'rov hajmi: matn + sarlavha + multipart sarlavhalari rasmlar bilan birga hisoblanadi
        reserve = len(text.encode("utf-8")) + len(title.encode("utf-8")) + 16_384
        if reserve >= MAX_REQUEST_BYTES:
            return _fail(post_id, "Matn hajmi saytga bir so‘rovda yuborish chegarasidan oshdi. Matnni qisqartiring.")
        chosen = [image for _, image in included(post)]
        images = await prepare_images(bot, chosen, reserve_bytes=reserve)

        result = await publish_post(
            text=text,
            title=title,
            category=post["category_key"],
            images=images,
            cover_index=cover_position(post),
            media_group_id=post.get("media_group_id"),
            idempotency_key=post["idempotency_key"] or f"tg:{post['external_id']}",
            telegram_user_id=int(admin_id),
        )
    except ImageError as error:
        return _fail(post_id, f"Rasm yaroqsiz: {error}", f"ImageError: {error}")
    except TelegramError as error:
        return _fail(post_id, "Rasmni Telegram'dan yuklab bo'lmadi. Biroz keyin qayta urinib ko'ring.",
                     f"Telegram: {error!r}")
    except ApiError as error:
        return _fail(post_id, error.message, f"{error.code} {error.status} {error.detail}")
    except Exception as error:  # noqa: BLE001 -- post yo'qolmasligi kerak
        log.exception("publish crashed (post %s)", post_id)
        return _fail(post_id, f"Kutilmagan xato: {type(error).__name__}", repr(error))

    # Sayt qabul qildi. Bazaga yozish xatosi 'failed' ga aylantirmasligi kerak: baribir qayta
    # yuborilsa, Idempotency-Key tufayli sayt dublikat yaratmaydi (duplicate:true qaytaradi).
    try:
        db.mark_sent(post_id, result.article_id, result.status)
    except Exception:  # noqa: BLE001
        log.critical("post %s saytga yuborildi (article %s), lekin bazaga yozib bo‘lmadi",
                     post_id, result.article_id, exc_info=True)

    await forget_images(all_images(post))
    log_event(log, logging.INFO, "post_sent", post_id=post_id, article_id=result.article_id,
              duplicate=result.duplicate, site_status=result.status, images=len(images))
    return Outcome(True, result=result)
