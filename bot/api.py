"""
Antikor.uz sayti bilan aloqa (httpx.AsyncClient).

  POST {API_URL}            multipart/form-data  -- postni yuborish (Idempotency-Key bilan)
  GET  {CATEGORIES_URL}     JSON                  -- faol kategoriyalar

Xavfsizlik va ishonchlilik:
- Authorization: Bearer <API_SECRET> har so'rovda; maxfiy kalit loglarga/xabarlarga chiqmaydi.
- 307/308 redirect qo'lda va FAQAT o'sha origin ichida kuzatiladi (multipart qayta quriladi).
- Content-Type sarlavhasi qo'lda yozilmaydi: httpx multipart boundary'ni o'zi qo'yadi.
- Vaqtinchalik xatolar (timeout, ulanish, 429, 5xx) bir xil Idempotency-Key bilan qayta
  uriniladi, shuning uchun sayt javobi yo'qolsa ham dublikat maqola yaratilmaydi.
"""

import asyncio
import logging
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

import httpx

from bot.config import (
    API_CONNECT_TIMEOUT, API_MAX_ATTEMPTS, API_READ_TIMEOUT, API_SECRET, API_URL,
    API_WRITE_TIMEOUT, CATEGORIES_URL, redact,
)
from bot.logging_setup import log_event
from bot.media import PreparedImage

log = logging.getLogger(__name__)

MAX_REDIRECTS = 3
RETRY_STATUSES = {429, 500, 502, 503, 504}
BACKOFF_SECONDS = (1.0, 3.0, 6.0, 10.0, 15.0)
MAX_RETRY_AFTER = 15.0

_sleep = asyncio.sleep  # testlarda almashtiriladi
_resolved_urls: dict[str, str] = {}  # Vercel 308 qaytargan to'g'ri manzilni eslab qolamiz


class ApiError(Exception):
    """Sayt bilan aloqadagi xato. `message` -- administratorga ko'rsatiladigan (maxfiy kalitsiz)."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
        retryable: bool = False,
        detail: str = "",
    ):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.retryable = retryable
        self.detail = detail


@dataclass(frozen=True)
class PublishResult:
    article_id: int
    duplicate: bool = False
    status: str | None = None       # sayt tasdiqlagan haqiqiy holat (muvaffaqiyatda doim "PUBLISHED")
    published: bool | None = None
    images: int | None = None
    title: str | None = None
    url: str | None = None          # jamoat manzili (sayt qaytargan)


@dataclass(frozen=True)
class Category:
    id: int
    key: str
    order: int = 0
    names: dict = field(default_factory=dict)
    slugs: dict = field(default_factory=dict)

    def name(self, lang: str = "uz") -> str:
        value = self.names.get(lang) or self.names.get("uz") or self.key
        return str(value)


# ------------------------------------------------------------------------------
# Past darajali so'rov
# ------------------------------------------------------------------------------

def _timeout() -> httpx.Timeout:
    return httpx.Timeout(
        connect=API_CONNECT_TIMEOUT, read=API_READ_TIMEOUT,
        write=API_WRITE_TIMEOUT, pool=10.0,
    )


def _origin(url: str) -> tuple[str, str]:
    parts = urlsplit(url)
    return parts.scheme, parts.netloc.lower()


def _same_site(host_a: str, host_b: str) -> bool:
    """Bir xil sayt: faqat 'www.' qo'shilishi/olib tashlanishi farq qilsa ham (antikorr.uz <-> www.antikorr.uz)."""
    strip = lambda host: host[4:] if host.startswith("www.") else host  # noqa: E731
    return strip(host_a) == strip(host_b)


def _json_body(response: httpx.Response):
    try:
        return response.json()
    except ValueError:
        return None


async def _send_once(client: httpx.AsyncClient, method: str, url: str, make_kwargs):
    """Bitta urinish; 307/308 ni faqat o'sha origin ichida kuzatadi."""
    current = _resolved_urls.get(url, url)
    for _ in range(MAX_REDIRECTS + 1):
        response = await client.request(method, current, **make_kwargs())

        if response.status_code in (307, 308):
            location = response.headers.get("location")
            if not location:
                raise ApiError(f"Sayt {response.status_code} yo‘naltirish (redirect) qaytardi, lekin Location yo‘q.")
            target = urljoin(current, location)
            old, new = _origin(current), _origin(target)
            if not _same_site(old[1], new[1]) or (old[0] == "https" and new[0] != "https"):
                raise ApiError(
                    "Sayt boshqa manzilga yo‘naltirdi; xavfsizlik uchun kuzatilmadi. "
                    ".env dagi API_URL ni yangi manzilga o‘zgartiring.",
                    detail=f"{current} -> {target}",
                )
            _resolved_urls[url] = target
            current = target
            continue

        if response.status_code in (301, 302, 303):
            raise ApiError(
                f"Sayt {response.status_code} yo‘naltirish qaytardi. .env dagi API_URL ni "
                "to‘g‘ri manzilga o‘zgartiring.",
                status=response.status_code,
            )
        return response

    raise ApiError("Juda ko‘p yo‘naltirish (API_URL ni tekshiring).")


async def _call(method: str, url: str, make_kwargs, *, headers: dict | None = None,
                attempts: int | None = None) -> httpx.Response:
    """Vaqtinchalik xatolarda qayta uriniladi; oxirgi urinishdan keyin ApiError/javob qaytadi."""
    attempts = attempts or API_MAX_ATTEMPTS
    request_headers = {"Authorization": f"Bearer {API_SECRET}", **(headers or {})}

    def kwargs() -> dict:
        return {**make_kwargs(), "headers": request_headers}

    async with httpx.AsyncClient(timeout=_timeout(), follow_redirects=False) as client:
        for attempt in range(1, attempts + 1):
            delay = BACKOFF_SECONDS[min(attempt - 1, len(BACKOFF_SECONDS) - 1)]
            try:
                response = await _send_once(client, method, url, kwargs)
            except httpx.TimeoutException as error:
                failure = ApiError(
                    "Sayt vaqtida javob bermadi (timeout). Qayta yuborish xavfsiz: "
                    "dublikat yaratilmaydi.",
                    code="timeout", retryable=True, detail=repr(error),
                )
            except httpx.TransportError as error:
                failure = ApiError(
                    "Saytga ulanib bo‘lmadi (tarmoq xatosi yoki internet uzilgan).",
                    code="connection", retryable=True, detail=repr(error),
                )
            else:
                if response.status_code in RETRY_STATUSES and attempt < attempts:
                    if response.status_code == 429:
                        try:
                            delay = min(float(response.headers.get("retry-after", delay)), MAX_RETRY_AFTER)
                        except ValueError:
                            pass
                    log_event(log, logging.WARNING, "api_retry", method=method,
                              status=response.status_code, attempt=attempt, delay=delay)
                    await _sleep(delay)
                    continue
                return response

            log_event(log, logging.WARNING, "api_retry", method=method, code=failure.code,
                      attempt=attempt, detail=redact(failure.detail))
            if attempt >= attempts:
                raise failure
            await _sleep(delay)

    raise AssertionError("unreachable")  # pragma: no cover


# ------------------------------------------------------------------------------
# Javoblarni xatoga aylantirish
# ------------------------------------------------------------------------------

def _server_message(body) -> str:
    if isinstance(body, dict):
        return str(body.get("message") or body.get("error") or "")[:200]
    return ""


def _http_error(response: httpx.Response, body, *, what: str) -> ApiError:
    status = response.status_code
    code = body.get("error") if isinstance(body, dict) and isinstance(body.get("error"), str) else None
    server = _server_message(body)
    detail = f"HTTP {status}: {redact(response.text[:300])}"

    if status == 400:
        text = f"So‘rov noto‘g‘ri (400): {server or 'ma’lumot formati'}."
    elif status == 401:
        text = ("API kaliti qabul qilinmadi (401). Botdagi API_SECRET saytdagi "
                "BOT_API_SECRET bilan bir xil bo‘lishi kerak.")
        if body is None:
            text += " (Javob JSON emas: Vercel Deployment Protection yoqilgan bo‘lishi mumkin.)"
    elif status == 403 and code == "forbidden":
        text = ("Sayt sizga nashr qilishga ruxsat bermadi (403): Telegram ID saytdagi "
                "TELEGRAM_ADMIN_IDS ro‘yxatida yo‘q.")
    elif status == 403:
        text = "API ruxsat bermadi (403). Sayt himoyasi/firewall sozlamalarini tekshiring."
    elif status == 404:
        text = f"{what} manzili topilmadi (404). .env dagi API_URL / CATEGORIES_URL ni tekshiring."
    elif status == 409:
        text = f"Ziddiyat (409): {server or 'sayt so‘rovni qabul qilmadi'}."
    elif status == 413:
        text = ("So‘rov hajmi juda katta (413): sayt matn + rasmlarni birga qabul qila olmadi. "
                "Rasmlar sonini kamaytiring (🛠 Tahrirlash → rasmni olib tashlash) yoki matnni "
                "qisqartiring. Matn juda uzun bo‘lsa, sayt tomonidagi so‘rov hajmi chegarasini "
                "ham tekshiring.")
    elif status == 422:
        if code == "unknown_category":
            text = "Tanlangan kategoriya saytda topilmadi yoki faol emas. Boshqa kategoriya tanlang."
        elif code == "too_large":
            text = "Rasm hajmi sayt chegarasidan oshdi."
        elif code in ("unsupported_type", "empty_file"):
            text = "Rasm formati saytda qabul qilinmadi (faqat JPEG, PNG, WebP)."
        else:
            text = f"Sayt ma’lumotni rad etdi (422): {server or 'sabab ko‘rsatilmagan'}."
    elif status == 429:
        text = "Sayt so‘rovlarni vaqtincha cheklayapti (429). Birozdan keyin qayta urinib ko‘ring."
    elif status >= 500:
        text = f"Saytda ichki xato ({status}). Birozdan keyin qayta urinib ko‘ring (post saqlanib qoldi)."
    else:
        text = f"Kutilmagan javob ({status})."

    return ApiError(
        text, status=status, code=code,
        retryable=status in RETRY_STATUSES, detail=detail,
    )


# ------------------------------------------------------------------------------
# Kategoriyalar
# ------------------------------------------------------------------------------

async def fetch_categories() -> list[Category]:
    """Saytdan faol kategoriyalarni oladi (GET /api/bot/categories)."""
    response = await _call("GET", CATEGORIES_URL, lambda: {"params": {"lang": "uz"}})
    body = _json_body(response)

    if not 200 <= response.status_code < 300:
        raise _http_error(response, body, what="Kategoriyalar API")

    items = body.get("categories") if isinstance(body, dict) else None
    if not isinstance(body, dict) or body.get("ok") is not True or not isinstance(items, list):
        raise ApiError(
            "Sayt kategoriyalar o‘rniga kutilmagan javob qaytardi "
            "(CATEGORIES_URL to‘g‘ri ekanini tekshiring).",
            status=response.status_code, detail=redact(response.text[:200]),
        )

    categories: list[Category] = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("key"), str) or not item["key"]:
            continue
        try:
            ident = int(item["id"])
        except (KeyError, TypeError, ValueError):
            continue
        names = item.get("names") if isinstance(item.get("names"), dict) else {}
        if not names and item.get("name"):
            names = {"uz": str(item["name"])}
        slugs = item.get("slugs") if isinstance(item.get("slugs"), dict) else {}
        categories.append(Category(
            id=ident, key=item["key"], order=int(item.get("order") or 0),
            names=names, slugs=slugs,
        ))
    return categories


# ------------------------------------------------------------------------------
# Postni yuborish
# ------------------------------------------------------------------------------

def build_form_parts(
    *,
    text: str,
    title: str,
    category: str,
    images: list[PreparedImage],
    cover_index: int,
    media_group_id: str | None,
) -> list[tuple[str, tuple]]:
    """
    multipart/form-data qismlari. Matn maydonlari ham `files` ro'yxati orqali beriladi:
    shunda httpx rasmsiz postda ham albatta multipart yuboradi (urlencoded emas).
    """
    parts: list[tuple[str, tuple]] = [
        ("text", (None, text)),
        ("title", (None, title)),
        ("category", (None, category)),
    ]
    if media_group_id:
        parts.append(("media_group_id", (None, media_group_id)))
    if images:
        parts.append(("cover_index", (None, str(cover_index))))
    for image in images:
        parts.append(("images", (image.filename, image.data, image.mime)))
    return parts


async def publish_post(
    *,
    text: str,
    title: str,
    category: str,
    images: list[PreparedImage],
    cover_index: int,
    media_group_id: str | None,
    idempotency_key: str,
    telegram_user_id: int,
) -> PublishResult:
    """Postni saytga yuboradi. Bir xil idempotency_key bilan qayta yuborish dublikat yaratmaydi."""
    parts = build_form_parts(
        text=text, title=title, category=category, images=images,
        cover_index=cover_index, media_group_id=media_group_id,
    )
    response = await _call(
        "POST", API_URL, lambda: {"files": parts},
        headers={"Idempotency-Key": idempotency_key, "X-Telegram-User-Id": str(telegram_user_id)},
    )
    body = _json_body(response)
    status = response.status_code

    article_id = None
    if isinstance(body, dict):
        try:
            article_id = int(body["articleId"])
        except (KeyError, TypeError, ValueError):
            article_id = None

    # 409 + articleId: sayt shu postni allaqachon qabul qilgan (dublikat sifatida muvaffaqiyat)
    if status == 409 and article_id is not None:
        return PublishResult(article_id, duplicate=True, status="PUBLISHED", published=True)

    if not 200 <= status < 300:
        raise _http_error(response, body, what="Post API")

    if not isinstance(body, dict) or body.get("ok") is not True or article_id is None:
        raise ApiError(
            "Sayt kutilgan JSON javobini qaytarmadi (API_URL to‘g‘ri ekanini tekshiring). "
            "Qayta yuborish xavfsiz: dublikat yaratilmaydi.",
            status=status, retryable=True, detail=redact(response.text[:200]),
        )

    site_status = body.get("status") if isinstance(body.get("status"), str) else None
    published = body.get("published") if isinstance(body.get("published"), bool) else (
        (site_status == "PUBLISHED") if site_status else None
    )
    images_count = body.get("images") if isinstance(body.get("images"), int) else None
    # Muvaffaqiyat faqat sayt postni HAQIQATDA e'lon qilganini tasdiqlasa hisoblanadi
    if site_status != "PUBLISHED" or published is not True:
        raise ApiError(
            f"Sayt postni saqladi, lekin nashr qilmadi (holat: {site_status or 'noma’lum'}). "
            "Sayt sozlamalarini tekshiring.",
            status=status, detail=redact(response.text[:200]),
        )
    url = body.get("url") if isinstance(body.get("url"), str) and body["url"].startswith(("http://", "https://")) else None
    return PublishResult(
        article_id=article_id,
        duplicate=bool(body.get("duplicate")),
        status=site_status,
        published=published,
        images=images_count,
        title=body.get("title") if isinstance(body.get("title"), str) else None,
        url=url,
    )
