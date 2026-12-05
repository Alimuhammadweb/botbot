"""
Render uchun webhook serveri (ASGI / Starlette) -- python-telegram-bot bilan BITTA asyncio event loop'da.

Nima uchun Flask emas: Flask (WSGI) alohida oqimda ishlaydi, PTB esa asyncio'da. Ular orasida
update'ni uzatish `asyncio.Queue`ni boshqa oqimdan to'ldirishni talab qiladi -- bu thread-safe emas
(update'lar "yo'qolishi" yoki osilib qolishi mumkin). Starlette + uvicorn esa asyncio'ning o'zida
ishlaydi, shuning uchun muammo umuman paydo bo'lmaydi va qo'shimcha oqimlar kerak emas.

Yo'llar:
  POST <webhook_path>   Telegram update'lari (X-Telegram-Bot-Api-Secret-Token tekshiriladi)
  GET|HEAD /healthz     Render health check va tashqi "uyg'otuvchi" (ping) uchun
  GET|HEAD /            oddiy javob
"""

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import time
from collections import OrderedDict

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route
from telegram import Update

log = logging.getLogger("forjob_bot.web")

MAX_BODY_BYTES = 1_000_000  # Telegram update'lari kichik; bundan kattasi rad etiladi
SECRET_HEADER = "x-telegram-bot-api-secret-token"
ALLOWED_UPDATES = ["message", "callback_query", "channel_post"]  # polling bilan bir xil


def webhook_path(bot_token: str) -> str:
    """Token o'zi URL'da (va Render loglarida) ko'rinmasligi uchun undan hosil qilingan yo'l."""
    digest = hashlib.sha256(("forjob-webhook:" + bot_token).encode()).hexdigest()[:32]
    return f"/telegram/{digest}"


class _RecentIds:
    """Yaqinda ko'rilgan update_id'lar (Telegram qayta yuborganda takroriy ishlov bo'lmasin)."""

    def __init__(self, size: int = 2000):
        self._ids: OrderedDict[int, None] = OrderedDict()
        self._size = size

    def seen(self, update_id: int) -> bool:
        if update_id in self._ids:
            self._ids.move_to_end(update_id)
            return True
        self._ids[update_id] = None
        if len(self._ids) > self._size:
            self._ids.popitem(last=False)
        return False


def create_asgi_app(application, secret_token: str, path: str) -> Starlette:
    started = time.time()
    recent = _RecentIds()

    async def telegram(request: Request):
        supplied = request.headers.get(SECRET_HEADER, "")
        if not hmac.compare_digest(supplied.encode(), secret_token.encode()):
            log.warning("webhook: noto'g'ri secret token (403)")
            return PlainTextResponse("forbidden", status_code=403)
        body = await request.body()
        if len(body) > MAX_BODY_BYTES:
            return PlainTextResponse("too large", status_code=413)
        try:
            update = Update.de_json(json.loads(body), application.bot)
        except Exception:  # noqa: BLE001
            log.warning("webhook: update o'qib bo'lmadi (400)")
            return PlainTextResponse("bad request", status_code=400)
        if update is None:
            return PlainTextResponse("bad request", status_code=400)
        if recent.seen(update.update_id):
            log.info("webhook: takroriy update_id=%s e'tiborsiz qoldirildi", update.update_id)
            return PlainTextResponse("ok")
        await application.update_queue.put(update)
        return PlainTextResponse("ok")

    async def health(request: Request):
        return JSONResponse({"status": "ok", "uptime_seconds": int(time.time() - started)})

    async def index(request: Request):
        return PlainTextResponse("ForJob bot ishlayapti")

    return Starlette(
        routes=[
            Route(path, telegram, methods=["POST"]),
            Route("/healthz", health, methods=["GET", "HEAD"]),
            Route("/", index, methods=["GET", "HEAD"]),
        ]
    )


class _Server(uvicorn.Server):
    """Signal'larni uvicorn emas, main.py boshqaradi (toza to'xtatish: app.stop(), baza yopilishi)."""

    def install_signal_handlers(self) -> None:  # uvicorn < 0.29
        pass

    @contextlib.contextmanager
    def capture_signals(self):  # uvicorn >= 0.29
        yield


async def start_server(asgi_app, port: int) -> tuple[_Server, "asyncio.Task"]:
    config = uvicorn.Config(
        asgi_app, host="0.0.0.0", port=port, log_level="warning",
        access_log=False, log_config=None, lifespan="off", proxy_headers=True, forwarded_allow_ips="*",
    )
    server = _Server(config)
    task = asyncio.create_task(server.serve())
    while not server.started:
        if task.done():
            task.result()  # port band bo'lsa va h.k. -- xatoni ko'rsatadi
            raise RuntimeError("web server ishga tushmadi")
        await asyncio.sleep(0.05)
    return server, task
