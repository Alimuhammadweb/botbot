import asyncio
import logging
import os
import tempfile
from pathlib import Path

from telegram import BotCommand
from telegram.error import Conflict, TelegramError
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    MessageHandler,
    filters,
)

from bot import db
from bot.config import ADMIN_ID, API_URL, CATEGORIES_URL, MAX_REQUEST_BYTES
from bot.config import BOT_TOKEN
from bot.handlers import (
    admin_text_handler,
    announce_unsent,
    cancel_handler,
    channel_post_handler,
    collector,
    contact_id_handler,
    error_handler,
    failed_handler,
    forwarded_id_handler,
    help_handler,
    id_handler,
    admin_photo_handler,
    admin_unsupported_handler,
    legacy_callback,
    list_callback,
    menu_callback,
    new_handler,
    pending_handler,
    post_callback,
    start_handler,
    stats_handler,
)
from bot.logging_setup import setup_logging
from bot.media import purge_old_cache

setup_logging()
log = logging.getLogger("forjob_bot")

COMMANDS = [
    BotCommand("new", "Yangi post yaratish"),
    BotCommand("start", "Asosiy menyu"),
    BotCommand("pending", "Kutilayotgan postlar"),
    BotCommand("failed", "Xato bilan tugagan postlar"),
    BotCommand("stats", "Statistika"),
    BotCommand("id", "Telegram ID raqamini olish"),
    BotCommand("cancel", "Joriy jarayonni to'xtatish"),
    BotCommand("help", "Yordam"),
]


def build_application() -> Application:
    app = (
        Application.builder()
        .token(BOT_TOKEN)
        # Uzoq amal (saytga yuklash) boshqa tugmalarni to'sib qo'ymasligi uchun handlerlar
        # parallel ishlaydi; holat o'zgarishlari bazada atomik.
        .concurrent_updates(True)
        # Rasm yuklab olish uchun standart 5 soniya kam
        .connect_timeout(10)
        .read_timeout(30)
        .write_timeout(30)
        .pool_timeout(10)
        .build()
    )

    for name, handler in (
        ("start", start_handler), ("new", new_handler), ("help", help_handler), ("pending", pending_handler),
        ("failed", failed_handler), ("stats", stats_handler), ("cancel", cancel_handler),
        ("id", id_handler),
    ):
        app.add_handler(CommandHandler(name, handler))

    app.add_handler(CallbackQueryHandler(menu_callback, pattern=r"^m:[a-z]+$"))
    app.add_handler(CallbackQueryHandler(list_callback, pattern=r"^lp:(pending|failed):\d+$"))
    app.add_handler(CallbackQueryHandler(legacy_callback, pattern=r"^(approve|reject):\d+$"))
    # Qolgan barcha tugmalar: '<amal>:<post id>[:<arg>]' (noto'g'ri format handler ichida rad etiladi)
    app.add_handler(CallbackQueryHandler(post_callback))

    # Faqat kanal postlari
    app.add_handler(MessageHandler(filters.UpdateType.CHANNEL_POST, channel_post_handler))

    # Admin ID olish. MUHIM: bu handlerlar admin_text_handler / admin_photo_handler'dan OLDIN turishi
    # kerak (forward qilingan matn ikkala filtrga ham mos keladi; birinchisi ishlaydi).
    # Administrator matn/rasm kiritayotgan bo'lsa, forwarded_id_handler xabarni o'zi tegishli
    # handlerga uzatadi.
    app.add_handler(MessageHandler(
        filters.ChatType.PRIVATE & filters.FORWARDED, forwarded_id_handler
    ))
    app.add_handler(MessageHandler(
        filters.ChatType.PRIVATE & filters.CONTACT, contact_id_handler
    ))

    # Administratorning shaxsiy chatdagi matni (sarlavha/matn tahriri)
    app.add_handler(MessageHandler(
        filters.ChatType.PRIVATE & filters.TEXT & ~filters.COMMAND, admin_text_handler
    ))
    app.add_handler(MessageHandler(filters.ChatType.PRIVATE & filters.PHOTO, admin_photo_handler))
    app.add_handler(MessageHandler(
        filters.ChatType.PRIVATE & (filters.VIDEO | filters.ANIMATION | filters.Document.ALL
                                    | filters.AUDIO | filters.VOICE | filters.Sticker.ALL),
        admin_unsupported_handler,
    ))

    app.add_error_handler(error_handler)
    return app


class ProcessLock:
    """Prevent two polling processes in the same Railway container/filesystem."""

    def __init__(self, file_handle, lock_path: str):
        self.file_handle = file_handle
        self.lock_path = lock_path

    def release(self) -> None:
        try:
            if os.name == "nt":
                import msvcrt
                self.file_handle.seek(0)
                msvcrt.locking(self.file_handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.file_handle.fileno(), fcntl.LOCK_UN)
        except OSError:
            log.exception("Polling process lockni bo'shatishda xato")
        finally:
            self.file_handle.close()


def acquire_process_lock() -> ProcessLock:
    """Acquire a non-blocking OS lock; stale lock files are safe and reusable."""
    lock_path = os.getenv(
        "BOT_POLLING_LOCK_FILE",
        str(Path(tempfile.gettempdir()) / "antikorr_bot_polling.lock"),
    )
    handle = open(lock_path, "a+b")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0, os.SEEK_END)
            if handle.tell() == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()).encode("ascii"))
        handle.flush()
        log.info("Polling process lock olindi: path=%s pid=%s", lock_path, os.getpid())
        return ProcessLock(handle, lock_path)
    except (OSError, BlockingIOError):
        handle.seek(0)
        owner = handle.read().decode("ascii", errors="replace").strip() or "noma'lum"
        handle.close()
        raise RuntimeError(
            f"Shu muhitda botning boshqa polling jarayoni ishlayapti "
            f"(lock={lock_path}, pid={owner}). Ikkinchi nusxani ishga tushirmang."
        )


async def main():
    try:
        process_lock = acquire_process_lock()
    except RuntimeError as error:
        log.critical("BOT ISHGA TUSHMADI: %s", error)
        raise SystemExit(1) from error

    try:
        recovered = db.init_db()
        if recovered:
            log.warning(
                "%d ta 'sending' holatida qolgan post 'failed' ga o‘tkazildi "
                "(qayta yuborish xavfsiz: dublikat yaratilmaydi).", recovered,
            )
        purge_old_cache()

        app = build_application()

        log.info("ForJob/Antikor Telegram bot ishga tushmoqda")
        log.info("API_URL=%s CATEGORIES_URL=%s max_request_bytes=%d",
                 API_URL, CATEGORIES_URL, MAX_REQUEST_BYTES)

        polling_conflict = asyncio.Event()
        conflict_reported = False

        def polling_error_callback(error: TelegramError) -> None:
            nonlocal conflict_reported
            if isinstance(error, Conflict):
                if not conflict_reported:
                    conflict_reported = True
                    log.critical(
                        "TELEGRAM POLLING CONFLICT: boshqa server yoki jarayon ayni BOT_TOKEN "
                        "bilan getUpdates chaqiryapti. Railway'da bitta replica qoldiring; "
                        "PythonAnywhere, lokal kompyuter va eski deploymentdagi botni to'xtating. "
                        "Bu nusxa xavfsiz to'xtaydi, cheksiz retry qilmaydi."
                    )
                    polling_conflict.set()
            else:
                log.warning("Telegram polling vaqtinchalik xatosi: %r", error)

        log.info("Bot polling boshlanishidan oldin Telegram bilan bog'lanmoqda")
        async with app:
            me = await app.bot.get_me()
            log.info("Bot: @%s", me.username)

            admin_ok = False
            try:
                await app.bot.get_chat(ADMIN_ID)
                admin_ok = True
                log.info("Admin chat topildi: %s", ADMIN_ID)
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "Admin chatga (%s) ulanib bo‘lmadi: %r. "
                    "Admin botga kirib /start bosganiga ishonch hosil qiling.", ADMIN_ID, error,
                )

            try:
                await app.bot.set_my_commands(COMMANDS)
            except Exception as error:  # noqa: BLE001
                log.warning("Buyruqlar ro‘yxatini o‘rnatib bo‘lmadi: %r", error)

            await app.start()
            try:
                await app.updater.start_polling(
                    allowed_updates=["message", "callback_query", "channel_post"],
                    error_callback=polling_error_callback,
                )
            except Conflict:
                log.critical(
                    "TELEGRAM POLLING CONFLICT STARTUP: getUpdates boshqa bot instance tomonidan "
                    "ishlatilyapti. Boshqa hosting/lokal jarayonni to'xtating."
                )
                if app.running:
                    await app.stop()
                raise SystemExit(1)

            # Oldingi ishga tushishdan qolganlar: tugallanmagan albomlar va adminga yetmagan postlar
            await collector.recover(app.bot)
            if admin_ok:
                count = await announce_unsent(app.bot)
                if count:
                    log.info("%d ta post adminga qayta yuborildi.", count)

            try:
                await polling_conflict.wait()
                log.critical(
                    "Polling to'xtatilyapti: Telegram token boshqa getUpdates instance tomonidan ishlatilmoqda."
                )
            finally:
                if app.updater.running:
                    await app.updater.stop()
                if app.running:
                    await app.stop()

        if conflict_reported:
            raise SystemExit(1)
    finally:
        process_lock.release()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nBot to‘xtatildi.")
