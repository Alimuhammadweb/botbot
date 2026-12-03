"""
Telegram albomlarini (media_group_id) yig'ish.

Telegram albomning har bir rasmini ALOHIDA xabar qilib, deyarli bir vaqtda yetkazadi va albom
oxirini bildirmaydi. Shuning uchun:
  1. har bir bo'lak darhol bazaga yoziladi (bot qayta ishga tushsa ham yo'qolmaydi);
  2. har yangi bo'lak "jimlik taymerini" qayta boshlaydi; ALBUM_QUIET_SECONDS davomida yangi
     bo'lak kelmasa albom tugagan hisoblanadi (ALBUM_MAX_WAIT_SECONDS -- qat'iy yuqori chegara);
  3. qayta ishga tushganda bazadagi tugallanmagan albomlar darhol yakunlanadi.
Albomga juda kech kelgan rasm esa mavjud postga qo'shiladi (handlers.merge_late_part).
"""

import asyncio
import logging
import time
from typing import Awaitable, Callable

from bot import db
from bot.logging_setup import log_event
from bot.posts import Part

log = logging.getLogger(__name__)

Key = tuple[int, str]
Finalizer = Callable[[object, int, str], Awaitable[None]]


class AlbumCollector:
    def __init__(self, finalize: Finalizer, quiet: float, max_wait: float):
        self._finalize = finalize
        self.quiet = quiet
        self.max_wait = max_wait
        self._tasks: dict[Key, asyncio.Task] = {}
        self._first_seen: dict[Key, float] = {}

    async def add(self, bot, chat_id: int, group: str, part: Part) -> None:
        db.add_album_part(
            chat_id=chat_id, media_group_id=group, message_id=part.message_id,
            text=part.text, image=part.image, unsupported=part.unsupported,
            source_title=part.source_title, msg_date=part.msg_date,
        )
        self._schedule(bot, (chat_id, group))

    def _schedule(self, bot, key: Key) -> None:
        now = time.monotonic()
        first = self._first_seen.setdefault(key, now)
        delay = min(self.quiet, max(0.0, first + self.max_wait - now))
        previous = self._tasks.get(key)
        if previous:
            previous.cancel()
        self._tasks[key] = asyncio.create_task(self._run(bot, key, delay))

    async def _run(self, bot, key: Key, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return  # yangi bo'lak keldi: taymer qayta boshlandi
        # Shu nuqtadan boshlab bekor qilib bo'lmaydi: yozuv o'chirildi, kech bo'lak yangi albom
        # sifatida qaraladi (va mavjud postga qo'shiladi).
        self._tasks.pop(key, None)
        self._first_seen.pop(key, None)
        try:
            await self._finalize(bot, *key)
        except Exception:  # noqa: BLE001
            log.exception("album finalize failed (%s)", key)

    async def recover(self, bot) -> int:
        """Ishga tushganda: bazada qolgan albom bo'laklarini darhol yakunlaydi."""
        groups = db.pending_album_groups()
        for chat_id, group in groups:
            try:
                await self._finalize(bot, chat_id, group)
            except Exception:  # noqa: BLE001
                log.exception("album recovery failed (%s, %s)", chat_id, group)
        if groups:
            log_event(log, logging.INFO, "albums_recovered", count=len(groups))
        return len(groups)

    async def wait_idle(self) -> None:
        """Testlar va to'xtatish uchun: kutilayotgan barcha albomlar yakunlanguncha kutadi."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks.values()), return_exceptions=True)
