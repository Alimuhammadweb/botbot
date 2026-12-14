"""
Avtomatik testlar: Telegram va sayt kerak emas (soxta bot + soxta sayt, httpx.MockTransport).
Ishga tushirish:  python -m unittest discover -s tests -v
"""
import asyncio
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from datetime import datetime, timezone

_TMP = tempfile.mkdtemp()
os.environ.update(
    BOT_TOKEN="123456:TESTTOKEN",
    API_URL="https://site.test/api/bot/posts",
    API_SECRET="s3cret-test",
    ADMIN_ID="111,222",
    DB_PATH=os.path.join(_TMP, "t.sqlite3"),
    MEDIA_CACHE_DIR=os.path.join(_TMP, "cache"),
    ALBUM_QUIET_SECONDS="0.05",
    ALBUM_MAX_WAIT_SECONDS="1",
)
os.environ.pop("SOURCE_CHANNEL_ID", None)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx  # noqa: E402
from telegram.error import BadRequest  # noqa: E402

from bot import api, categories, config, db, handlers, media, ui  # noqa: E402
from bot.posts import assemble, included, Part, split_post_text, parse_message, unsupported_label  # noqa: E402

CH = -1001234567890
ADMIN, ADMIN2, STRANGER = 111, 222, 999
JPEG = b"\xff\xd8\xff\xe0" + b"jpegdata" * 20
PNG = b"\x89PNG\r\n\x1a\n" + b"pngdata" * 20
WEBP = b"RIFF\x10\x00\x00\x00WEBPVP8 " + b"x" * 20
CATS = [
    {"id": 1, "key": "legal", "order": 1, "names": {"uz": "Ҳуқуқий", "en": "Legal", "ru": "Право"}, "slugs": {}},
    {"id": 2, "key": "politics", "order": 2, "names": {"uz": "Сиёсат", "en": "Politics", "ru": "Политика"}, "slugs": {}},
]


# ------------------------------------------------------------------------------
# Soxta Telegram
# ------------------------------------------------------------------------------
class FakeFile:
    def __init__(self, data, counter, fid):
        self.data, self.file_size, self._c, self._id = data, len(data), counter, fid

    async def download_as_bytearray(self):
        self._c[self._id] = self._c.get(self._id, 0) + 1
        return bytearray(self.data)


class FakeBot:
    def __init__(self):
        self.sent, self.edits, self.photos, self.groups = [], [], [], []
        self.files, self.downloads, self._mid = {}, {}, 1000
        self.fail_edit = False

    async def send_message(self, chat_id, text, reply_markup=None, **kw):
        self._mid += 1
        self.sent.append(SimpleNamespace(chat_id=chat_id, text=text, markup=reply_markup, message_id=self._mid))
        return SimpleNamespace(message_id=self._mid)

    async def edit_message_text(self, chat_id, message_id, text, reply_markup=None, **kw):
        if self.fail_edit:
            raise BadRequest("message to edit not found")
        self.edits.append(SimpleNamespace(chat_id=chat_id, message_id=message_id, text=text, markup=reply_markup))

    async def send_photo(self, chat_id, photo, caption=None, **kw):
        self.photos.append((chat_id, photo, caption))

    async def send_media_group(self, chat_id, media, **kw):
        self.groups.append((chat_id, [m.caption for m in media]))

    async def get_file(self, file_id):
        if file_id not in self.files:
            raise BadRequest("Wrong file_id")
        return FakeFile(self.files[file_id], self.downloads, file_id)

    def last_text(self):
        return (self.edits[-1].text if self.edits else self.sent[-1].text)


def buttons(markup):
    return [b for row in markup.inline_keyboard for b in row] if markup else []


def find_cb(markup, label_part):
    for b in buttons(markup):
        if label_part in b.text:
            return b.callback_data
    raise AssertionError(f"{label_part!r} tugmasi yo'q: {[b.text for b in buttons(markup)]}")


def photo_sizes(uid, small=(100, 100, 500), big=(1000, 1000, 2000)):
    return [
        SimpleNamespace(file_id=f"{uid}_s", file_unique_id=f"{uid}s", width=small[0], height=small[1], file_size=small[2]),
        SimpleNamespace(file_id=f"{uid}_b", file_unique_id=f"{uid}b", width=big[0], height=big[1], file_size=big[2]),
    ]


def channel_msg(mid, text=None, caption=None, photo=None, group=None, **extra):
    chat = SimpleNamespace(id=CH, title="Kanal", username=None)
    return SimpleNamespace(
        message_id=mid, text=text, caption=caption, photo=photo or [], media_group_id=group,
        chat=chat, date=datetime(2026, 11, 23, 19, 30, tzinfo=timezone.utc), **extra,
    )


def channel_update(msg):
    return SimpleNamespace(channel_post=msg)


class FakeQuery:
    def __init__(self, data, user=ADMIN, chat_id=ADMIN, message_id=500):
        self.data, self.from_user = data, SimpleNamespace(id=user)
        self.message = SimpleNamespace(chat_id=chat_id, message_id=message_id)
        self.answers = []

    async def answer(self, text=None, show_alert=False, **kw):
        self.answers.append((text, show_alert))


def cb_update(query):
    return SimpleNamespace(callback_query=query)


class FakeMessage:
    def __init__(self, text):
        self.text, self.replies, self.chat_id = text, [], ADMIN

    async def reply_text(self, text, reply_markup=None, **kw):
        self.replies.append(text)


def msg_update(text, user=ADMIN):
    m = FakeMessage(text)
    return SimpleNamespace(message=m, effective_user=SimpleNamespace(id=user, first_name="A")), m


# ------------------------------------------------------------------------------
# Soxta sayt
# ------------------------------------------------------------------------------
class FakeSite:
    def __init__(self):
        self.requests, self.articles, self.script = [], {}, []
        self.categories = list(CATS)
        self.next_id = 100
        self.allowed = {"111", "222"}

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.script:
            action = self.script.pop(0)
            if isinstance(action, Exception):
                raise action
            if callable(action):
                return action(request)
            return action
        if request.method == "GET":
            return httpx.Response(200, json={"ok": True, "categories": self.categories})
        if request.headers.get("x-telegram-user-id") not in self.allowed:
            return httpx.Response(403, json={"error": "forbidden"})
        key = request.headers.get("idempotency-key")
        body = request.content.decode("latin-1")
        if f'name="category"\r\n\r\n' in body:
            cat = body.split('name="category"\r\n\r\n')[1].split("\r\n")[0]
            if cat not in {c["key"] for c in self.categories}:
                return httpx.Response(422, json={"error": "unknown_category"})
        if key in self.articles:
            return httpx.Response(200, json=self.ok(self.articles[key], duplicate=True))
        self.next_id += 1
        self.articles[key] = self.next_id
        return httpx.Response(201, json=self.ok(self.next_id, images=body.count('name="images"')))

    def ok(self, article_id, **extra):
        return {"ok": True, "articleId": article_id, "status": "PUBLISHED", "published": True, "title": "T",
                "path": f"/uz/article/t-{article_id}", "url": f"https://antikor.test/uz/article/t-{article_id}", **extra}

    def posts(self):
        return [r for r in self.requests if r.method == "POST"]


def form_fields(request: httpx.Request) -> dict:
    """multipart tanasini oddiy lug'atga ajratadi (rasmlar -- fayl nomlari ro'yxati)."""
    ctype = request.headers["content-type"]
    boundary = ctype.split("boundary=")[1].encode()
    out, files = {}, []
    for chunk in request.content.split(b"--" + boundary)[1:-1]:
        head, _, value = chunk.strip(b"\r\n").partition(b"\r\n\r\n")
        head = head.decode("latin-1")
        name = head.split('name="')[1].split('"')[0]
        if 'filename="' in head:
            files.append((name, head.split('filename="')[1].split('"')[0], value))
        else:
            out[name] = value.decode("utf-8")
    out["_files"] = files
    return out


class BaseCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        db.close()
        db.DB_PATH = os.path.join(tempfile.mkdtemp(), "t.sqlite3")
        db.init_db()
        categories.clear_cache()
        self.site = FakeSite()
        real = httpx.AsyncClient
        site = self.site
        api.httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(site.handler), **kw)
        self._real_client = real
        api._resolved_urls.clear()
        self.sleeps = []

        async def fake_sleep(s):
            self.sleeps.append(s)
        api._sleep = fake_sleep
        self.bot = FakeBot()
        self.user_data = {}

    async def asyncTearDown(self):
        api.httpx.AsyncClient = self._real_client
        await handlers.collector.wait_idle()
        db.close()

    # --- yordamchilar
    async def new_post(self, mid=1, text="Sarlavha\nMatn qatori", n_photos=0, group=None):
        for i in range(n_photos):
            for s in photo_sizes(f"p{mid}_{i}"):
                self.bot.files[s.file_id] = JPEG + bytes([i]) * (50 if s.file_id.endswith("s") else 200)
        if n_photos and not group:
            await handlers.channel_post_handler(channel_update(channel_msg(mid, caption=text, photo=photo_sizes(f"p{mid}_0"))), SimpleNamespace(bot=self.bot))
        else:
            await handlers.channel_post_handler(channel_update(channel_msg(mid, text=text)), SimpleNamespace(bot=self.bot))
        return db.get_by_external_id(f"{CH}:{mid}")

    async def click(self, data, user=ADMIN, message_id=500):
        q = FakeQuery(data, user=user, chat_id=user, message_id=message_id)
        await handlers.post_callback(cb_update(q), SimpleNamespace(bot=self.bot))
        return q

    async def to_confirmation(self, post, lang=None, cat_id=1):
        pid = post["id"]
        await self.click(f"y:{pid}")
        await self.click(f"k:{pid}:{cat_id}")
        return db.get_post(pid)


# ==============================================================================
class TestMigration(unittest.TestCase):
    def test_legacy_database_is_migrated_without_data_loss(self):
        db.close()
        path = os.path.join(tempfile.mkdtemp(), "old.sqlite3")
        con = sqlite3.connect(path)
        con.executescript("""
            CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, external_id TEXT NOT NULL UNIQUE,
              chat_id INTEGER, message_id INTEGER, title TEXT NOT NULL, content TEXT NOT NULL, media TEXT,
              status TEXT NOT NULL DEFAULT 'pending', admin_message_id INTEGER, site_ref TEXT, last_error TEXT,
              created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        """)
        rows = [
            ("-100:1", -100, 1, "A", "a", None, "pending", 5, None, None),
            ("-100:2", -100, 2, "B", "b", json.dumps({"type": "photo", "sizes": [{"file_id": "x", "width": 1, "height": 1}]}), "sent", 6, "77", None),
            ("-100:3", -100, 3, "C", "c", None, "rejected", 7, None, None),
            ("-100:4", -100, 4, "D", "d", json.dumps({"type": "видео", "file_id": "v"}), "sending", 8, None, None),
            ("-100:5", -100, 5, "E", "e", None, "failed", 9, None, "boom"),
        ]
        for r in rows:
            con.execute("INSERT INTO posts (external_id,chat_id,message_id,title,content,media,status,admin_message_id,site_ref,last_error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'t','t')", r)
        con.commit()
        con.close()

        db.DB_PATH = path
        recovered = db.init_db()
        self.assertEqual(recovered, 1)  # 'sending' -> 'failed'
        by = {p["external_id"]: p for p in db.list_by_status(db.ALL_STATUSES)}
        self.assertEqual(len(by), 5)
        self.assertEqual(by["-100:1"]["status"], "pending")
        self.assertEqual(by["-100:2"]["status"], "sent")
        self.assertEqual(by["-100:2"]["site_ref"], "77")
        self.assertEqual(by["-100:3"]["status"], "cancelled")  # eski 'rejected'
        self.assertEqual(by["-100:4"]["status"], "failed")
        self.assertEqual(by["-100:5"]["last_error"], "boom")
        self.assertEqual(by["-100:1"]["idempotency_key"], "tg:-100:1")
        self.assertEqual(by["-100:1"]["cover_index"], 0)
        self.assertEqual(by["-100:1"]["attempts"], 0)
        # eski bir rasmli format hamon o'qiladi, video "qo'llab-quvvatlanmaydi" deb tanishiladi
        self.assertEqual(len(media.images_of(json.loads(by["-100:2"]["media"]))), 1)
        self.assertTrue(media.is_unsupported_media(json.loads(by["-100:4"]["media"])))
        self.assertEqual(db._db().execute("PRAGMA user_version").fetchone()[0], db.SCHEMA_VERSION)
        backups = list(Path(path).parent.glob("old.sqlite3.bak-v0-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(sqlite3.connect(backups[0]).execute("SELECT COUNT(*) FROM posts").fetchone()[0], 5)
        # Ikkinchi marta ishga tushirish zararsiz (zaxira qayta olinmaydi, ma'lumot o'zgarmaydi)
        db.close()
        self.assertEqual(db.init_db(), 0)
        self.assertEqual(len(db.list_by_status(db.ALL_STATUSES)), 5)
        self.assertEqual(len([f for f in Path(path).parent.glob("old.sqlite3.bak-*") if not f.name.endswith(("-wal", "-shm"))]), 1)
        db.close()

    def test_transition_is_atomic_and_locked_to_admin(self):
        db.close()
        db.DB_PATH = os.path.join(tempfile.mkdtemp(), "n.sqlite3")
        db.init_db()
        p = db.create_post(external_id="1:1", chat_id=1, message_id=1, title="t", content="c")
        self.assertTrue(db.transition(p["id"], (db.PENDING,), db.AWAITING_CATEGORY, actor=111))
        self.assertFalse(db.transition(p["id"], (db.PENDING,), db.AWAITING_CATEGORY, actor=111))  # ikkinchi bosish
        self.assertFalse(db.transition(p["id"], (db.AWAITING_CATEGORY,), db.CANCELLED, actor=222))  # boshqa admin
        self.assertTrue(db.transition(p["id"], (db.AWAITING_CATEGORY,), db.CANCELLED, actor=111))
        with self.assertRaises(ValueError):
            db.transition(p["id"], (db.CANCELLED,), None, **{"status; DROP TABLE posts": 1})
        self.assertIsNone(db.create_post(external_id="1:1", chat_id=1, message_id=1, title="t", content="c"))
        db.close()


class TestPostParsing(unittest.TestCase):
    def test_split_text(self):
        self.assertEqual(split_post_text("Sarlavha\n\nMatn", 1), ("Sarlavha", "Matn"))
        self.assertEqual(split_post_text("Faqat bir qator", 1), ("Faqat bir qator", "Faqat bir qator"))
        t, c = split_post_text("x" * 300, 5)
        self.assertEqual(len(t), config.MAX_TITLE_LEN)
        self.assertEqual(c, "x" * 300)
        self.assertEqual(split_post_text("", 9), ("Telegram пост 9", ""))

    def test_album_assembly_order_dedupe_and_notes(self):
        sz = lambda u: media.image_entry(photo_sizes(u), 0)
        parts = [Part(12, "", sz("c")), Part(10, "Sarlavha\nMatn", sz("a")), Part(11, "", sz("b")),
                 Part(13, "", None, unsupported="видео"), Part(14, "", sz("a"))]
        a = assemble(CH, "G", parts)
        self.assertEqual([i["file_unique_id"] for i in a.images], ["ab", "bb", "cb"])  # xabar tartibi, takror yo'q
        self.assertEqual(a.external_id, f"{CH}:mg:G")
        self.assertEqual(a.message_id, 10)
        self.assertEqual(a.title, "Sarlavha")
        self.assertIn("видео", a.notes[0])
        many = [Part(i, "", sz(f"i{i}")) for i in range(1, 13)]
        self.assertEqual(len(assemble(CH, "G", many).images), 10)
        self.assertIsNone(assemble(CH, None, [Part(1, "", None, unsupported="sticker")]))


class TestMedia(BaseCase):
    async def test_signature_detection(self):
        self.assertEqual(media.detect_image_type(JPEG), "image/jpeg")
        self.assertEqual(media.detect_image_type(PNG), "image/png")
        self.assertEqual(media.detect_image_type(WEBP), "image/webp")
        self.assertIsNone(media.detect_image_type(b"GIF89a" + b"0" * 20))
        self.assertIsNone(media.detect_image_type(b"%PDF-1.4"))

    def img(self, uid, **kw):
        for s in photo_sizes(uid, **kw):
            pass
        return media.image_entry(photo_sizes(uid, **kw), 1)

    async def test_prepare_picks_largest_validates_and_caches(self):
        self.bot.files.update({"u1_b": JPEG + b"1" * 300, "u1_s": JPEG, "u2_b": PNG + b"2" * 300, "u2_s": PNG})
        images = [self.img("u1"), self.img("u2")]
        prepared = await media.prepare_images(self.bot, images)
        self.assertEqual([p.mime for p in prepared], ["image/jpeg", "image/png"])
        self.assertEqual([p.filename for p in prepared], ["photo_1.jpg", "photo_2.png"])  # tartib saqlanadi
        self.assertEqual(self.bot.downloads, {"u1_b": 1, "u2_b": 1})
        await media.prepare_images(self.bot, images)  # qayta urinish keshdan
        self.assertEqual(self.bot.downloads, {"u1_b": 1, "u2_b": 1})

    async def test_invalid_format_missing_file_and_too_large(self):
        self.bot.files["g_b"] = b"GIF89a" + b"0" * 50
        with self.assertRaisesRegex(media.ImageError, "formati"):
            await media.prepare_images(self.bot, [self.img("g")])
        with self.assertRaisesRegex(media.ImageError, "Telegram’dan olib bo‘l"):
            await media.prepare_images(self.bot, [self.img("missing")])
        big = media.image_entry(photo_sizes("big", small=(1, 1, 6 * 1024 * 1024), big=(9, 9, 7 * 1024 * 1024)), 1)
        with self.assertRaisesRegex(media.ImageError, "5.0 MB"):
            await media.prepare_images(self.bot, [big])

    async def test_oversized_size_falls_back_to_smaller_variant(self):
        e = media.image_entry(photo_sizes("f", small=(100, 100, 400), big=(900, 900, 6 * 1024 * 1024)), 1)
        self.bot.files["f_s"] = JPEG + b"s" * 10
        out = await media.prepare_images(self.bot, [e])
        self.assertEqual(len(out), 1)
        self.assertNotIn("f_b", self.bot.downloads)

    async def test_total_budget_downgrades_big_images(self):
        orig = media.MAX_REQUEST_BYTES
        media.MAX_REQUEST_BYTES = 1500
        try:
            for u in ("a", "b"):
                self.bot.files[f"{u}_b"] = JPEG + b"B" * 1000
                self.bot.files[f"{u}_s"] = JPEG + b"s" * 100
            out = await media.prepare_images(self.bot, [self.img("a"), self.img("b")])
            self.assertLessEqual(sum(len(p.data) for p in out), 1500)
            media.MAX_REQUEST_BYTES = 50
            with self.assertRaisesRegex(media.ImageError, "jami hajmi"):
                await media.prepare_images(self.bot, [self.img("a")])
        finally:
            media.MAX_REQUEST_BYTES = orig


class TestApiClient(BaseCase):
    async def publish(self, **over):
        args = dict(text="Матн", title="Сарлавҳа", category="legal", images=[], cover_index=0,
                    media_group_id=None, idempotency_key="tg:1:1", telegram_user_id=111)
        args.update(over)
        return await api.publish_post(**args)

    async def test_text_only_is_multipart_with_auth_and_idempotency(self):
        r = await self.publish()
        self.assertEqual((r.article_id, r.duplicate, r.status, r.published), (101, False, "PUBLISHED", True))
        self.assertEqual(r.url, "https://antikor.test/uz/article/t-101")
        req = self.site.posts()[0]
        self.assertTrue(req.headers["content-type"].startswith("multipart/form-data; boundary="))
        self.assertEqual(req.headers["authorization"], "Bearer s3cret-test")
        self.assertEqual(req.headers["idempotency-key"], "tg:1:1")
        self.assertEqual(req.headers["x-telegram-user-id"], "111")
        f = form_fields(req)
        self.assertEqual({k: f[k] for k in ("text", "title", "category")},
                         {"text": "Матн", "title": "Сарлавҳа", "category": "legal"})
        for banned in ("status", "external_id", "lang"):
            self.assertNotIn(banned, f)
        self.assertNotIn("images", f)
        self.assertNotIn("cover_index", f)

    async def test_images_cover_and_group(self):
        imgs = [media.PreparedImage("photo_1.jpg", "image/jpeg", JPEG), media.PreparedImage("photo_2.png", "image/png", PNG)]
        await self.publish(images=imgs, cover_index=1, media_group_id="G7")
        f = form_fields(self.site.posts()[0])
        self.assertEqual((f["cover_index"], f["media_group_id"]), ("1", "G7"))
        self.assertEqual([(n, fn) for n, fn, _ in f["_files"]], [("images", "photo_1.jpg"), ("images", "photo_2.png")])
        self.assertEqual(f["_files"][0][2], JPEG)  # fayl baytlari buzilmagan (Base64 emas)

    async def test_same_idempotency_key_on_every_retry_and_timeout_recovery(self):
        self.site.script = [httpx.ReadTimeout("slow"), httpx.ConnectError("down")]
        r = await self.publish()
        self.assertEqual(r.article_id, 101)
        keys = {q.headers["idempotency-key"] for q in self.site.posts()}
        self.assertEqual(keys, {"tg:1:1"})
        self.assertEqual(len(self.site.posts()), 3)
        self.assertEqual(self.sleeps, [1.0, 3.0])

    async def test_timeout_exhausted_then_retry_returns_duplicate_not_new_article(self):
        # Sayt postni qabul qiladi, lekin javob botga yetmaydi
        def accepted_but_lost(request):
            self.site.articles["tg:1:1"] = 555
            raise httpx.ReadTimeout("lost")
        self.site.script = [accepted_but_lost, httpx.ReadTimeout("x"), httpx.ReadTimeout("y")]
        with self.assertRaises(api.ApiError) as ctx:
            await self.publish()
        self.assertEqual(ctx.exception.code, "timeout")
        self.assertIn("dublikat yaratilmaydi", ctx.exception.message)
        again = await self.publish()
        self.assertEqual((again.article_id, again.duplicate), (555, True))
        self.assertEqual(len(self.site.articles), 1)

    async def test_http_errors_are_mapped(self):
        cases = [
            (400, {"error": "text required"}, "400"), (401, {"error": "unauthorized"}, "BOT_API_SECRET"),
            (403, {}, "403"), (403, {"error": "forbidden"}, "TELEGRAM_ADMIN_IDS"), (404, {}, "404"), (413, {}, "413"),
            (422, {"error": "unknown_category"}, "kategoriya"), (422, {"error": "unsupported_type"}, "JPEG"),
            (409, {"error": "x"}, "409"),
        ]
        for status, body, expect in cases:
            self.site.script = [httpx.Response(status, json=body)]
            with self.assertRaises(api.ApiError) as ctx:
                await self.publish()
            self.assertIn(expect, ctx.exception.message, status)
            self.assertEqual(ctx.exception.status, status)
            self.assertNotIn("s3cret-test", ctx.exception.message + ctx.exception.detail)

    async def test_retryable_statuses_retry_then_fail(self):
        self.site.script = [httpx.Response(500), httpx.Response(429, headers={"retry-after": "2"}), httpx.Response(503)]
        with self.assertRaises(api.ApiError) as ctx:
            await self.publish()
        self.assertEqual(ctx.exception.status, 503)
        self.assertTrue(ctx.exception.retryable)
        self.assertEqual(self.sleeps, [1.0, 2.0])
        self.site.script = [httpx.Response(502), httpx.Response(201, json=self.site.ok(7))]
        r = await self.publish(idempotency_key="k2")
        self.assertEqual((r.article_id, r.status, r.published), (7, "PUBLISHED", True))

    async def test_site_that_does_not_publish_is_an_error(self):
        for body in ({"ok": True, "articleId": 7, "status": "DRAFT", "published": False}, {"ok": True, "articleId": 7}):
            self.site.script = [httpx.Response(201, json=body)]
            with self.assertRaisesRegex(api.ApiError, "nashr qilmadi"):
                await self.publish(idempotency_key="k9")

    async def test_409_with_article_is_success_duplicate(self):
        self.site.script = [httpx.Response(409, json={"error": "exists", "articleId": 9})]
        r = await self.publish()
        self.assertEqual((r.article_id, r.duplicate), (9, True))

    async def test_non_json_success_is_error(self):
        self.site.script = [httpx.Response(200, text="<html>hi</html>")] * 3
        with self.assertRaises(api.ApiError):
            await self.publish()

    async def test_same_origin_redirect_followed_cross_origin_refused(self):
        self.site.script = [httpx.Response(308, headers={"location": "https://site.test/api/bot/posts/"})]
        r = await self.publish()
        self.assertEqual(r.article_id, 101)
        second = self.site.posts()[1]
        self.assertEqual(str(second.url), "https://site.test/api/bot/posts/")
        self.assertTrue(form_fields(second)["text"])  # multipart yo'qolmagan
        self.assertEqual(second.headers["authorization"], "Bearer s3cret-test")
        api._resolved_urls.clear()
        self.site.script = [httpx.Response(307, headers={"location": "https://evil.test/steal"})]
        with self.assertRaisesRegex(api.ApiError, "xavfsizlik"):
            await self.publish(idempotency_key="k3")
        self.assertFalse([r for r in self.site.requests if r.url.host == "evil.test"])

    async def test_categories(self):
        cats = await api.fetch_categories()
        self.assertEqual([c.key for c in cats], ["legal", "politics"])
        self.assertEqual(cats[0].name("en"), "Legal")  # eski ma'lumot o'qiladi
        self.assertEqual(cats[0].name("zz"), "Ҳуқуқий")
        self.assertEqual(str(self.site.requests[0].url), "https://site.test/api/bot/categories?lang=uz")
        self.assertEqual(self.site.requests[0].headers["authorization"], "Bearer s3cret-test")
        self.site.script = [httpx.Response(401, json={"error": "unauthorized"})]
        with self.assertRaisesRegex(api.ApiError, "401"):
            await api.fetch_categories()
        self.site.script = [httpx.Response(200, json={"hello": 1})]
        with self.assertRaises(api.ApiError):
            await api.fetch_categories()

    def test_derived_categories_url(self):
        self.assertEqual(config._derive_categories_url("https://x.uz/api/bot/posts"), "https://x.uz/api/bot/categories")
        self.assertEqual(config._derive_categories_url("https://x.uz/api/bot/posts/"), "https://x.uz/api/bot/categories")

    def test_redact(self):
        self.assertEqual(config.redact("Authorization: Bearer abc.def x s3cret-test 123456:TESTTOKEN"),
                         "Authorization: Bearer *** x *** ***")


class TestPagination(unittest.TestCase):
    def test_paginate(self):
        cats = [api.Category(i, f"k{i}", names={"uz": f"N{i}"}) for i in range(1, 20)]
        items, page, pages = categories.paginate(cats, 0)
        self.assertEqual((len(items), page, pages), (8, 0, 3))
        items, page, pages = categories.paginate(cats, 99)
        self.assertEqual((len(items), page), (3, 2))
        self.assertEqual(categories.paginate([], 0)[2], 1)
        post = {"id": 1, "status": db.AWAITING_CATEGORY, "title": "t", "content": "c", }
        text, markup = ui.category_screen(post, cats, 1)
        data = [b.callback_data for b in buttons(markup)]
        self.assertIn("c:1:0", data)
        self.assertIn("c:1:2", data)
        self.assertTrue(any(d.startswith("rf:1") for d in data))
        self.assertTrue(all(len(d.encode()) <= 64 for d in data))


# ==============================================================================
class TestWorkflow(BaseCase):
    async def test_channel_post_notifies_admin_with_three_buttons(self):
        post = await self.new_post(1, "Сарлавҳа\nМатн")
        self.assertEqual(post["status"], "pending")
        msg = self.bot.sent[-1]
        self.assertEqual(msg.chat_id, ADMIN)
        self.assertTrue(msg.text.startswith("🆕 Yangi post aniqlandi!"))
        for part in ("Сарлавҳа", "Матн", "Manba: Kanal", "24.11.2026 00:30", "Rasmlar: yo'q"):
            self.assertIn(part, msg.text)
        self.assertEqual([b.text for b in buttons(msg.markup)], ["📤 Nashr qilishga o'tish", "❌ Bekor qilish", "⏭ O'tkazib yuborish"])
        self.assertEqual(db.get_post(post["id"])["admin_message_id"], msg.message_id)
        self.assertEqual(self.site.requests, [])  # hech narsa avtomatik yuborilmadi

    async def test_full_flow_text_only(self):
        post = await self.new_post(1, "Сарлавҳа\nМатн қатори")
        pid = post["id"]
        await self.click(f"y:{pid}")
        p = db.get_post(pid)
        self.assertEqual(p["status"], "awaiting_category")  # til bosqichi yo'q
        cat_screen = self.bot.edits[-1]
        self.assertIn("Kategoriyani tanlang", cat_screen.text)
        self.assertEqual([b.text for b in buttons(cat_screen.markup)][:2], ["Ҳуқуқий", "Сиёсат"])  # сайт номлари (кирилл)
        await self.click(f"k:{pid}:2")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["category_key"]), ("awaiting_confirmation", "politics"))  # NOM emas, KALIT
        conf = self.bot.edits[-1]
        for part in ("📋 Postni tekshiring", "Сарлавҳа", "Сиёсат (politics)", "Матн қатори"):
            self.assertIn(part, conf.text)
        self.assertEqual([b.text for b in buttons(conf.markup)][0], "🚀 Nashr etish")
        self.assertEqual(self.site.posts(), [])  # tasdiqlanmaguncha yuborilmaydi
        await self.click(f"ok:{pid}")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["article_id"], p["article_status"], p["attempts"]), ("sent", 101, "PUBLISHED", 1))
        req = self.site.posts()[0]
        f = form_fields(req)
        self.assertEqual((f["category"], f["title"], f["text"]), ("politics", "Сарлавҳа", "Матн қатори"))
        self.assertNotIn("lang", f)
        self.assertEqual(req.headers["x-telegram-user-id"], str(ADMIN))
        self.assertEqual(req.headers["idempotency-key"], f"tg:{CH}:1")
        done = self.bot.edits[-1].text
        for part in ("✅ Post saytda nashr etildi", "101", "Сиёсат", "https://antikor.test/uz/article/t-101", "0 ta", "saytda darhol ko'rinadi"):
            self.assertIn(part, done)

    async def test_new_post_flow_in_bot_title_content_category_image_preview_publish(self):
        s = SimpleNamespace(bot=self.bot)
        upd, _ = msg_update("/new")
        upd.effective_chat = SimpleNamespace(id=ADMIN)
        await handlers.new_handler(upd, s)
        self.assertIn("Post sarlavhasini yuboring", self.bot.sent[-1].text)
        post = db.list_by_status((db.DRAFTING,))[0]
        pid = post["id"]
        self.assertEqual(db.get_state(ADMIN)["action"], "new_title")
        for bad in ("", "x" * 300):  # bo'sh/uzun sarlavha rad etiladi
            upd, m = msg_update(bad or "   ")
            await handlers.admin_text_handler(upd, s)
            self.assertTrue(m.replies)
        self.assertEqual(db.get_state(ADMIN)["action"], "new_title")
        upd, m = msg_update("Янги пост сарлавҳаси")
        await handlers.admin_text_handler(upd, s)
        self.assertEqual(db.get_state(ADMIN)["action"], "new_content")
        self.assertEqual(self.site.requests, [])
        upd, m = msg_update("Биринчи абзац\n\nИккинчи абзац")
        await handlers.admin_text_handler(upd, s)
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["title"], p["content"]), ("awaiting_category", "Янги пост сарлавҳаси", "Биринчи абзац\n\nИккинчи абзац"))
        self.assertIn("Kategoriyani tanlang", self.bot.sent[-1].text)
        # orqaga -> matnni qayta so'rash, so'ng yana kategoriya
        await self.click(f"b:{pid}")
        self.assertEqual(db.get_state(ADMIN)["action"], "new_content")
        upd, m = msg_update("Биринчи абзац\n\nИккинчи абзац")
        await handlers.admin_text_handler(upd, s)
        await self.click(f"k:{pid}:1")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["category_key"]), ("drafting", "legal"))
        self.assertEqual(db.get_state(ADMIN)["action"], "new_images")
        # rasm yuborish: albom (2 ta) bitta javob, so'ng ko'rib chiqish
        for u in ("n1", "n2"):
            for sz in photo_sizes(u):
                self.bot.files[sz.file_id] = JPEG + u.encode() * 20
        for k, u in enumerate(("n1", "n2")):
            m = FakeMessage(None)
            m.photo, m.message_id, m.media_group_id = photo_sizes(u), 700 + k, "NG"
            await handlers.admin_photo_handler(SimpleNamespace(message=m, effective_user=SimpleNamespace(id=ADMIN)), SimpleNamespace(bot=self.bot, user_data=self.user_data))
        self.assertEqual(len(handlers.all_images(db.get_post(pid))), 2)
        await self.click(f"dn:{pid}")
        p = db.get_post(pid)
        self.assertEqual(p["status"], "awaiting_confirmation")
        self.assertIsNone(db.get_state(ADMIN))
        self.assertIn("🚀 Nashr etish", [b.text for b in buttons(self.bot.sent[-1].markup)])
        self.assertIn("Rasmlar: 2 ta", self.bot.sent[-1].text)
        self.assertEqual(self.site.posts(), [])  # ko'rib chiqishda hali yuborilmagan
        await self.click(f"ok:{pid}")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["article_status"]), ("sent", "PUBLISHED"))
        req = self.site.posts()[0]
        f = form_fields(req)
        self.assertEqual((f["title"], f["category"], len(f["_files"])), ("Янги пост сарлавҳаси", "legal", 2))
        self.assertEqual(req.headers["x-telegram-user-id"], str(ADMIN))
        self.assertTrue(req.headers["idempotency-key"].startswith("tg:new:"))
        self.assertIn("https://antikor.test/uz/article/", self.bot.edits[-1].text)

    async def test_new_post_without_image_and_cancel(self):
        s = SimpleNamespace(bot=self.bot)
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        pid = post["id"]
        for text in ("Сарлавҳа", "Матн"):
            upd, _ = msg_update(text)
            await handlers.admin_text_handler(upd, s)
        await self.click(f"k:{pid}:1")
        await self.click(f"dn:{pid}")  # rasmsiz davom
        await self.click(f"ok:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "sent")
        self.assertEqual(form_fields(self.site.posts()[0])["_files"], [])
        # yangi /new eski tugallanmagan qoralamani bekor qiladi; /cancel qoralamani bekor qiladi
        a = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        b = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        self.assertEqual(db.get_post(a["id"])["status"], "cancelled")
        upd, m = msg_update("/cancel")
        await handlers.cancel_handler(upd, s)
        self.assertEqual(db.get_post(b["id"])["status"], "cancelled")
        self.assertIsNone(db.get_state(ADMIN))
        self.assertEqual(len(self.site.posts()), 1)

    async def test_new_post_rejects_non_admin_and_photo_outside_flow(self):
        s = SimpleNamespace(bot=self.bot)
        upd, m = msg_update("/new", user=STRANGER)
        upd.effective_chat = SimpleNamespace(id=STRANGER)
        await handlers.new_handler(upd, s)
        self.assertEqual(db.list_by_status(db.ALL_STATUSES), [])
        m = FakeMessage(None)
        m.photo, m.message_id, m.media_group_id = photo_sizes("z"), 1, None
        await handlers.admin_photo_handler(SimpleNamespace(message=m, effective_user=SimpleNamespace(id=ADMIN)), SimpleNamespace(bot=self.bot, user_data=self.user_data))
        self.assertIn("/new", m.replies[0])

    async def test_site_refusal_for_unlisted_telegram_id_is_shown(self):
        self.site.allowed = {"222"}  # sayt serveri bu ID ni tanimaydi (bot ro'yxati esa 111 ga ruxsat bergan)
        post = await self.to_confirmation(await self.new_post(1))
        await self.click(f"ok:{post['id']}")
        p = db.get_post(post["id"])
        self.assertEqual(p["status"], "failed")
        self.assertIn("TELEGRAM_ADMIN_IDS", p["last_error"])
        self.assertIn("TELEGRAM_ADMIN_IDS", self.bot.edits[-1].text)
        self.assertEqual(db.get_post(post["id"])["article_id"], None)

    async def test_double_click_confirm_sends_once(self):
        post = await self.to_confirmation(await self.new_post(1))
        await asyncio.gather(self.click(f"ok:{post['id']}"), self.click(f"ok:{post['id']}"), self.click(f"ok:{post['id']}"))
        self.assertEqual(len(self.site.posts()), 1)
        self.assertEqual(db.get_post(post["id"])["attempts"], 1)
        late = await self.click(f"ok:{post['id']}")  # yuborilgandan keyin ham
        self.assertEqual(len(self.site.posts()), 1)
        self.assertIn("allaqachon", late.answers[0][0])

    async def test_cancel_and_skip(self):
        a, b = await self.new_post(1), await self.new_post(2)
        await self.click(f"x:{a['id']}")
        self.assertEqual(db.get_post(a["id"])["status"], "cancelled")
        self.assertIn("Bekor qilingan", self.bot.edits[-1].text)
        await self.click(f"y:{a['id']}")  # bekor qilingan postni qayta ochib bo'lmaydi
        self.assertEqual(db.get_post(a["id"])["status"], "cancelled")
        await self.click(f"s:{b['id']}")
        self.assertEqual(db.get_post(b["id"])["status"], "skipped")
        await self.click(f"ok:{b['id']}")
        self.assertEqual(self.site.requests, [])
        c = await self.new_post(3)
        await self.click(f"y:{c['id']}")
        await self.click(f"x:{c['id']}")
        self.assertEqual(db.get_post(c["id"])["status"], "cancelled")
        stats = ui.stats_text()
        self.assertIn("Bekor qilingan: 2", stats)
        self.assertIn("O'tkazib yuborilgan: 1", stats)

    async def test_unauthorized_and_invalid_callbacks(self):
        post = await self.new_post(1)
        q = await self.click(f"y:{post['id']}", user=STRANGER)
        self.assertEqual(db.get_post(post["id"])["status"], "pending")
        self.assertTrue(q.answers[0][1])
        for bad in ("zz:1", "y:abc", "y:1:" + "a" * 40, "garbage", "ok:99999"):
            q = await self.click(bad)
            self.assertTrue(q.answers and q.answers[0][1], bad)
        self.assertEqual(db.get_post(post["id"])["status"], "pending")
        # xabar yuborish ham faqat adminga
        upd, m = msg_update("salom", user=STRANGER)
        await handlers.admin_text_handler(upd, SimpleNamespace(bot=self.bot))
        self.assertEqual(m.replies, [])

    async def test_stale_callbacks_do_not_change_state(self):
        post = await self.new_post(1)
        pid = post["id"]
        await self.click(f"ok:{pid}")  # pending'da tasdiqlash
        self.assertEqual(db.get_post(pid)["status"], "pending")
        self.assertEqual(self.site.requests, [])
        await self.click(f"k:{pid}:1")
        self.assertEqual(db.get_post(pid)["status"], "pending")
        await self.click(f"y:{pid}")
        q = await self.click(f"y:{pid}")  # takror bosish
        self.assertIn("eskirgan", q.answers[0][0])
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")
        for old in ("l", "chl"):  # eski "til" tugmalari zararsiz
            q = await self.click(f"{old}:{pid}:uz")
            self.assertEqual(db.get_post(pid)["status"], "awaiting_category")

    async def test_two_admins_cannot_work_on_same_post(self):
        post = await self.new_post(1)
        await self.click(f"y:{post['id']}", user=ADMIN)
        q = await self.click(f"k:{post['id']}:1", user=ADMIN2)
        self.assertIn("boshqa administrator", q.answers[0][0])
        await self.click(f"x:{post['id']}", user=ADMIN2)
        self.assertEqual(db.get_post(post["id"])["status"], "awaiting_category")
        self.assertEqual(db.get_post(post["id"])["admin_id"], ADMIN)
        await self.click(f"k:{post['id']}:1", user=ADMIN)
        self.assertEqual(db.get_post(post["id"])["category_key"], "legal")

    async def test_back_buttons_change_category(self):
        post = await self.to_confirmation(await self.new_post(1), None, 1)
        pid = post["id"]
        await self.click(f"chc:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")
        await self.click(f"k:{pid}:2")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["category_key"]), ("awaiting_confirmation", "politics"))
        other = await self.new_post(2)
        await self.click(f"y:{other['id']}")
        await self.click(f"b:{other['id']}")  # kategoriyadan orqaga -> pending, admin bo'shaydi
        o = db.get_post(other["id"])
        self.assertEqual((o["status"], o["admin_id"]), ("pending", None))

    async def test_category_error_refresh_and_stale_category(self):
        post = await self.new_post(1)
        pid = post["id"]
        self.site.script = [httpx.Response(500)] * 3
        await self.click(f"y:{pid}")
        err = self.bot.edits[-1]
        self.assertIn("Kategoriyalarni yuklab bo'lmadi", err.text)
        self.assertIn("🔄 Qayta urinish", [b.text for b in buttons(err.markup)])
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")  # holat saqlandi
        # tanlashga urinish ham ruxsat bermaydi
        self.site.script = [httpx.Response(500)] * 3
        await self.click(f"k:{pid}:1")
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")
        self.assertIsNone(db.get_post(pid)["category_key"])
        await self.click(f"rf:{pid}:0")  # yangilash tugmasi
        self.assertEqual([b.text for b in buttons(self.bot.edits[-1].markup)][:2], ["Ҳуқуқий", "Сиёсат"])
        # sayt kategoriyani o'chirib yuborgan
        self.site.categories = [CATS[1]]
        q = await self.click(f"k:{pid}:1")
        self.assertTrue(q.answers[0][1])
        self.assertIsNone(db.get_post(pid)["category_key"])
        self.assertEqual([b.text for b in buttons(self.bot.edits[-1].markup)][:1], ["Сиёсат"])
        # sayt kategoriyasiz
        self.site.categories = []
        await self.click(f"rf:{pid}:0")
        self.assertIn("faol kategoriya topilmadi", self.bot.edits[-1].text)
        await self.click(f"ok:{pid}")
        self.assertEqual(self.site.posts(), [])

    async def test_failure_keeps_post_and_retry_is_safe(self):
        post = await self.to_confirmation(await self.new_post(1))
        pid = post["id"]
        self.site.script = [httpx.Response(401, json={"error": "unauthorized"})]
        await self.click(f"ok:{pid}")
        p = db.get_post(pid)
        self.assertEqual(p["status"], "failed")
        self.assertIn("401", p["last_error"])
        self.assertNotIn("s3cret-test", p["last_error"])
        self.assertIn("🔁 Qayta yuborish", [b.text for b in buttons(self.bot.edits[-1].markup)])
        # /failed ro'yxati
        text, markup = ui.list_screen("failed", 0)
        self.assertIn(f"#{pid}", buttons(markup)[0].text)
        await self.click(f"rt:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "awaiting_confirmation")
        await self.click(f"ok:{pid}")
        p = db.get_post(pid)
        self.assertEqual((p["status"], p["attempts"], p["last_error"]), ("sent", 2, None))
        self.assertEqual({r.headers["idempotency-key"] for r in self.site.posts()}, {f"tg:{CH}:1"})
        self.assertEqual(len(self.site.articles), 1)

    async def test_website_duplicate_is_success(self):
        self.site.articles[f"tg:{CH}:1"] = 321
        post = await self.to_confirmation(await self.new_post(1))
        await self.click(f"ok:{post['id']}")
        p = db.get_post(post["id"])
        self.assertEqual((p["status"], p["article_id"]), ("sent", 321))
        self.assertIn("allaqachon mavjud", self.bot.edits[-1].text)

    async def test_site_not_publishing_is_reported_as_failure(self):
        post = await self.to_confirmation(await self.new_post(1))
        self.site.script = [lambda r: httpx.Response(201, json={"ok": True, "articleId": 5, "images": 0, "status": "DRAFT", "published": False})]
        await self.click(f"ok:{post['id']}")
        p = db.get_post(post["id"])
        self.assertEqual(p["status"], "failed")  # bot "yuborildi" demaydi
        self.assertIn("nashr qilmadi", self.bot.edits[-1].text)
        await self.click(f"rt:{post['id']}")
        await self.click(f"ok:{post['id']}")  # qayta yuborish: sayt dublikatni haqiqiy holat bilan qaytaradi
        self.assertEqual(db.get_post(post["id"])["status"], "sent")
        self.assertEqual(len(self.site.articles), 1)

    async def test_restart_recovers_sending_without_duplicates(self):
        post = await self.to_confirmation(await self.new_post(1))
        pid = post["id"]
        db.transition(pid, (db.AWAITING_CONFIRMATION,), db.SENDING, actor=ADMIN, inc_attempts=True)
        # sayt qabul qildi, bot esa yiqildi
        self.site.articles[f"tg:{CH}:1"] = 888
        db.close()
        self.assertEqual(db.init_db(), 1)
        self.assertEqual(db.get_post(pid)["status"], "failed")
        await self.click(f"rt:{pid}")
        await self.click(f"ok:{pid}")
        self.assertEqual((db.get_post(pid)["status"], db.get_post(pid)["article_id"]), ("sent", 888))
        self.assertEqual(len(self.site.articles), 1)
        # bekor qilingan/o'tkazilganlar hech qachon avtomatik yuborilmaydi
        c = await self.new_post(5)
        await self.click(f"x:{c['id']}")
        db.close()
        db.init_db()
        self.assertEqual(db.get_post(c["id"])["status"], "cancelled")
        self.assertEqual(db.list_unannounced(), [])

    async def test_unannounced_posts_are_announced_on_start(self):
        db.create_post(external_id=f"{CH}:77", chat_id=CH, message_id=77, title="Kechikkan", content="x")
        self.assertEqual(await handlers.announce_unsent(self.bot), 1)
        self.assertIn("Kechikkan", self.bot.sent[-1].text)
        self.assertEqual(await handlers.announce_unsent(self.bot), 0)

    async def test_legacy_buttons_are_redirected(self):
        post = await self.new_post(1)
        q = FakeQuery(f"approve:{post['id']}", chat_id=ADMIN)
        await handlers.legacy_callback(cb_update(q), SimpleNamespace(bot=self.bot))
        self.assertIn("Eski tugma", q.answers[0][0])
        self.assertIn("Yangi post aniqlandi", self.bot.sent[-1].text)
        self.assertEqual(db.get_post(post["id"])["status"], "pending")

    async def test_commands(self):
        post = await self.new_post(1)
        s = SimpleNamespace(bot=self.bot)
        for fn, expect in ((handlers.start_handler, "Asosiy menyu"), (handlers.help_handler, "Yordam"),
                           (handlers.pending_handler, "Kutilayotgan postlar (1)"), (handlers.failed_handler, "yo'q"),
                           (handlers.stats_handler, "Statistika")):
            upd, m = msg_update("/x")
            await fn(upd, s)
            self.assertIn(expect, m.replies[0], fn.__name__)
        upd, m = msg_update("/start", user=STRANGER)
        await handlers.start_handler(upd, s)
        self.assertIn("999", m.replies[0])
        self.assertNotIn("Asosiy menyu", m.replies[0])
        upd, m = msg_update("/pending", user=STRANGER)
        await handlers.pending_handler(upd, s)
        self.assertEqual(m.replies, [])
        # /cancel: ochiq jarayon pending'ga qaytadi, post saqlanadi
        await self.click(f"y:{post['id']}")
        upd, m = msg_update("/cancel")
        await handlers.cancel_handler(upd, s)
        self.assertIn("qaytdi", m.replies[0])
        self.assertEqual(db.get_post(post["id"])["status"], "pending")
        upd, m = msg_update("/cancel")
        await handlers.cancel_handler(upd, s)
        self.assertIn("yo'q", m.replies[0])
        # menyu tugmalari
        q = FakeQuery("m:pending", chat_id=ADMIN)
        await handlers.menu_callback(cb_update(q), s)
        self.assertIn("Kutilayotgan postlar", self.bot.edits[-1].text)

    async def test_source_channel_filter(self):
        orig = (handlers.SOURCE_CHANNEL_ID, handlers.SOURCE_CHANNEL_USERNAME)
        handlers.SOURCE_CHANNEL_ID = -100999
        try:
            await self.new_post(1)
            self.assertIsNone(db.get_by_external_id(f"{CH}:1"))
        finally:
            handlers.SOURCE_CHANNEL_ID, handlers.SOURCE_CHANNEL_USERNAME = orig


class TestEditing(BaseCase):
    async def test_edit_title_text_in_draft_only(self):
        post = await self.to_confirmation(await self.new_post(1))
        pid = post["id"]
        await self.click(f"e:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "reviewing")
        await self.click(f"et:{pid}")
        self.assertEqual(db.get_state(ADMIN)["action"], "title")
        s = SimpleNamespace(bot=self.bot)
        upd, m = msg_update("x" * 300)
        await handlers.admin_text_handler(upd, s)
        self.assertIn("ruxsat etilgani", m.replies[0])
        self.assertIsNone(db.get_post(pid)["edited_title"])
        upd, m = msg_update("Yangi sarlavha")
        await handlers.admin_text_handler(upd, s)
        self.assertEqual(db.get_post(pid)["edited_title"], "Yangi sarlavha")
        self.assertIsNone(db.get_state(ADMIN))
        await self.click(f"ex:{pid}")
        upd, m = msg_update("Yangi matn")
        await handlers.admin_text_handler(upd, s)
        p = db.get_post(pid)
        self.assertEqual((p["edited_content"], p["title"], p["content"]), ("Yangi matn", "Sarlavha", "Matn qatori"))  # asl saqlanadi
        # /cancel kiritishni to'xtatadi
        await self.click(f"et:{pid}")
        upd, m = msg_update("/cancel")
        await handlers.cancel_handler(upd, s)
        self.assertIsNone(db.get_state(ADMIN))
        self.assertEqual(db.get_post(pid)["status"], "pending")  # jarayon to'xtadi, post va tahrirlar saqlandi
        self.assertEqual(db.get_post(pid)["edited_title"], "Yangi sarlavha")
        await self.to_confirmation(db.get_post(pid))
        await self.click(f"e:{pid}")
        # matn holati yo'q bo'lsa -- xabar e'tiborsiz
        upd, m = msg_update("tasodifiy")
        await handlers.admin_text_handler(upd, s)
        self.assertIn("/start", m.replies[0])
        await self.click(f"b:{pid}")
        await self.click(f"ok:{pid}")
        f = form_fields(self.site.posts()[0])
        self.assertEqual((f["title"], f["text"]), ("Yangi sarlavha", "Yangi matn"))
        # reset
        self.assertEqual(db.get_post(pid)["title"], "Sarlavha")

    async def test_reset_edits(self):
        post = await self.to_confirmation(await self.new_post(1))
        await self.click(f"e:{post['id']}")
        db.transition(post["id"], (db.REVIEWING,), None, edited_title="Z", cover_index=1)
        await self.click(f"rs:{post['id']}")
        p = db.get_post(post["id"])
        self.assertEqual((p["edited_title"], p["cover_index"]), (None, 0))

    async def test_empty_text_blocks_confirmation(self):
        await handlers.channel_post_handler(channel_update(channel_msg(5, caption="", photo=photo_sizes("e5"))), SimpleNamespace(bot=self.bot))
        post = db.get_by_external_id(f"{CH}:5")
        self.assertEqual(post["content"], "")
        pid = (await self.to_confirmation(post))["id"]
        q = await self.click(f"ok:{pid}")
        self.assertTrue(q.answers[-1][1])
        self.assertEqual(db.get_post(pid)["status"], "awaiting_confirmation")
        self.assertEqual(self.site.posts(), [])


class TestImagesAndAlbums(BaseCase):
    async def album(self, group, count, caption="Albom\nMatni", start=40, order=None):
        ids = list(range(start, start + count))
        for mid in ids:
            for s in photo_sizes(f"a{mid}"):
                self.bot.files[s.file_id] = JPEG + bytes([mid % 250]) * (60 if s.file_id.endswith("s") else 300)
        for mid in (order or ids):
            await handlers.channel_post_handler(
                channel_update(channel_msg(mid, caption=caption if mid == ids[0] else None, photo=photo_sizes(f"a{mid}"), group=group)),
                SimpleNamespace(bot=self.bot))
        return ids

    async def test_single_image_post_sends_file_not_base64(self):
        post = await self.new_post(3, "Rasmli\nMatn", n_photos=1)
        self.assertEqual(len(handlers.all_images(post)), 1)
        self.assertEqual(self.bot.photos[0][2], "№1")
        post = await self.to_confirmation(post)
        await self.click(f"ok:{post['id']}")
        f = form_fields(self.site.posts()[0])
        self.assertEqual(len(f["_files"]), 1)
        self.assertEqual(f["_files"][0][1], "photo_1.jpg")
        self.assertTrue(f["_files"][0][2].startswith(b"\xff\xd8\xff"))
        self.assertEqual(f["cover_index"], "0")
        self.assertEqual(db.get_post(post["id"])["status"], "sent")
        self.assertIn("Yuklangan rasmlar: 1 ta", self.bot.edits[-1].text)

    async def test_album_becomes_one_post_in_order(self):
        await self.album("G1", 3, order=[40, 42, 41])  # kelish tartibi aralash
        self.assertEqual(db.list_by_status(db.ALL_STATUSES), [])  # hali yig'ilmoqda
        await handlers.collector.wait_idle()
        posts = db.list_by_status(db.ALL_STATUSES)
        self.assertEqual(len(posts), 1)  # 3 ta rasm = 1 ta post
        p = posts[0]
        self.assertEqual((p["external_id"], p["media_group_id"], p["title"], p["message_id"]), (f"{CH}:mg:G1", "G1", "Albom", 40))
        self.assertEqual([i["message_id"] for i in handlers.all_images(p)], [40, 41, 42])
        self.assertEqual(self.bot.groups[0][1], ["№1", "№2", "№3"])
        self.assertIn("Rasmlar: 3 ta", self.bot.sent[-1].text)
        self.assertEqual(db.pending_album_groups(), [])
        # yuborish: tartib va muqova
        p = await self.to_confirmation(p)
        await self.click(f"e:{p['id']}")
        await self.click(f"ec:{p['id']}")
        await self.click(f"cv:{p['id']}:2")
        self.assertEqual(db.get_post(p["id"])["cover_index"], 2)
        await self.click(f"b:{p['id']}")
        await self.click(f"ok:{p['id']}")
        f = form_fields(self.site.posts()[0])
        self.assertEqual([fn for _, fn, _ in f["_files"]], ["photo_1.jpg", "photo_2.jpg", "photo_3.jpg"])
        self.assertEqual(f["cover_index"], "2")
        self.assertEqual(f["media_group_id"], "G1")
        self.assertEqual(self.site.posts()[0].headers["idempotency-key"], f"tg:{CH}:mg:G1")
        self.assertEqual([x[2][-1] for x in f["_files"]], [40, 41, 42])  # asl tartib

    async def test_removing_images_and_cover_position(self):
        await self.album("G2", 4)
        await handlers.collector.wait_idle()
        p = db.get_by_external_id(f"{CH}:mg:G2")
        p = await self.to_confirmation(p)
        pid = p["id"]
        await self.click(f"e:{pid}")
        await self.click(f"cv:{pid}:3")        # muqova -- 4-rasm
        await self.click(f"rm:{pid}:0")        # 1-rasm olib tashlanadi
        await self.click(f"rm:{pid}:1")        # 2-rasm olib tashlanadi
        await self.click(f"rm:{pid}:1")        # ... va qaytariladi
        self.assertEqual(sorted(handlers.excluded_indexes(db.get_post(pid))), [0])
        q = await self.click(f"cv:{pid}:0")    # olib tashlangan rasm muqova bo'lolmaydi
        self.assertTrue(q.answers[-1][1])
        self.assertEqual(db.get_post(pid)["cover_index"], 3)
        await self.click(f"b:{pid}")
        self.assertIn("3 ta (asl nusxada 4 ta, 1 tasi olib tashlangan)", self.bot.edits[-1].text)
        await self.click(f"ok:{pid}")
        f = form_fields(self.site.posts()[0])
        self.assertEqual(len(f["_files"]), 3)
        self.assertEqual(f["cover_index"], "2")  # [2-,3-,4-] ichida 4-rasm = indeks 2
        self.assertEqual([x[2][-1] for x in f["_files"]], [41, 42, 43])
        # olib tashlangan muqova -> birinchi qolgani
        db.update_fields(pid, excluded_images=json.dumps([3]))
        self.assertEqual(included(db.get_post(pid))[0][0], 0)
        from bot.posts import cover_position
        self.assertEqual(cover_position(db.get_post(pid)), 0)

    async def test_late_album_part_is_merged_into_pending_post(self):
        await self.album("G3", 2)
        await handlers.collector.wait_idle()
        p = db.get_by_external_id(f"{CH}:mg:G3")
        self.bot.files.update({"late_s": JPEG, "late_b": JPEG + b"L"})
        late = channel_msg(99, photo=photo_sizes("late"), group="G3")
        await handlers.channel_post_handler(channel_update(late), SimpleNamespace(bot=self.bot))
        await handlers.collector.wait_idle()
        self.assertEqual(len(db.list_by_status(db.ALL_STATUSES)), 1)
        self.assertEqual(len(handlers.all_images(db.get_post(p["id"]))), 3)
        self.assertIn("Rasmlar: 3 ta", self.bot.edits[-1].text)
        # tasdiqlash boshlangandan keyin kelgan bo'lak qo'shilmaydi, admin ogohlantiriladi
        await self.to_confirmation(db.get_post(p["id"]))
        self.bot.files.update({"l2_s": JPEG, "l2_b": JPEG + b"M"})
        await handlers.channel_post_handler(channel_update(channel_msg(100, photo=photo_sizes("l2"), group="G3")), SimpleNamespace(bot=self.bot))
        await handlers.collector.wait_idle()
        self.assertEqual(len(handlers.all_images(db.get_post(p["id"]))), 3)
        self.assertIn("kech", self.bot.sent[-1].text)

    async def test_album_survives_restart(self):
        for mid in (20, 21):
            db.add_album_part(chat_id=CH, media_group_id="G4", message_id=mid, text="Qolgan\nalbom" if mid == 20 else "",
                              image=media.image_entry(photo_sizes(f"r{mid}"), mid), unsupported=None, source_title="K", msg_date=None)
        self.assertEqual(await handlers.collector.recover(self.bot), 1)
        p = db.get_by_external_id(f"{CH}:mg:G4")
        self.assertEqual(len(handlers.all_images(p)), 2)
        self.assertEqual(db.pending_album_groups(), [])

    async def test_unknown_new_telegram_media_field_is_reported_by_name(self):
        msg = channel_msg(29)
        msg.api_kwargs = {"new_telegram_media_type": {"id": "x"}}
        part = parse_message(msg)
        self.assertEqual(part.unsupported, "new_telegram_media_type")
        self.assertEqual(unsupported_label(part.unsupported), "new_telegram_media_type")

    async def test_empty_service_message_is_not_reported_as_unknown_type(self):
        msg = channel_msg(28)
        msg.api_kwargs = {}
        part = parse_message(msg)
        self.assertEqual(part.unsupported, "empty_message")
        self.assertEqual(unsupported_label(part.unsupported), "matn yoki rasm mavjud emas")

    async def test_unsupported_media(self):
        s = SimpleNamespace(bot=self.bot)
        await handlers.channel_post_handler(channel_update(channel_msg(30, video=object())), s)  # faqat video
        self.assertIsNone(db.get_by_external_id(f"{CH}:30"))
        self.assertIn("qo'llab-quvvatlanmaydigan", self.bot.sent[-1].text)
        self.assertIn("video", self.bot.sent[-1].text)
        await handlers.channel_post_handler(channel_update(channel_msg(31, caption="Video izoh\nmatn", video=object())), s)
        p = db.get_by_external_id(f"{CH}:31")  # izohli video -> faqat matn post + ogohlantirish
        self.assertEqual(handlers.all_images(p), [])
        self.assertIn("video", self.bot.sent[-1].text)
        await handlers.channel_post_handler(channel_update(channel_msg(32, sticker=object())), s)
        self.assertIsNone(db.get_by_external_id(f"{CH}:32"))
        # eski bazadagi video yozuvi saytga rasm sifatida yuborilmaydi
        legacy = db.create_post(external_id="x:1", chat_id=1, message_id=1, title="V", content="v", media={"type": "видео", "file_id": "v"})
        db.update_fields(legacy["id"], category_key="legal")
        db.transition(legacy["id"], (db.PENDING,), db.SENDING, actor=ADMIN)
        out = await handlers.publish(self.bot, legacy["id"])
        self.assertFalse(out.ok)
        self.assertEqual(db.get_post(legacy["id"])["status"], "failed")
        self.assertEqual(self.site.posts(), [])

    async def test_invalid_and_missing_telegram_files_fail_cleanly(self):
        post = await self.new_post(40, "Rasmli\nMatn", n_photos=1)
        self.bot.files["p40_0_b"] = b"GIF89a" + b"0" * 30
        post = await self.to_confirmation(post)
        await self.click(f"ok:{post['id']}")
        p = db.get_post(post["id"])
        self.assertEqual(p["status"], "failed")
        self.assertIn("formati", p["last_error"])
        self.assertEqual(self.site.posts(), [])
        del self.bot.files["p40_0_b"]
        await self.click(f"rt:{post['id']}")
        await self.click(f"ok:{post['id']}")
        self.assertIn("Telegram’dan olib bo‘l", db.get_post(post["id"])["last_error"])


class TestSecretsNeverLeak(BaseCase):
    async def test_no_secret_in_messages_or_logs(self):
        post = await self.to_confirmation(await self.new_post(1))
        self.site.script = [httpx.Response(500, text="Bearer s3cret-test 123456:TESTTOKEN")] * 3
        with self.assertLogs(level="DEBUG") as logs:
            import logging
            logging.getLogger("probe").warning("x")
            await self.click(f"ok:{post['id']}")
        blob = " ".join(e.text for e in self.bot.edits) + " ".join(m.text for m in self.bot.sent) + db.get_post(post["id"])["last_error"]
        self.assertNotIn("s3cret-test", blob)
        self.assertNotIn("TESTTOKEN", blob)
        from bot.logging_setup import RedactingFormatter
        fmt = RedactingFormatter("%(message)s")
        for rec in logs.records:
            self.assertNotIn("s3cret-test", fmt.format(rec))


if __name__ == "__main__":
    unittest.main()
