"""
Uzun matn (5000 so'zgacha), rasmlar bilan birga yuborish va API xatolari testlari.
Telegram va sayt kerak emas: soxta bot + soxta sayt (test_bot.py yordamchilari).
Ishga tushirish:  python -m unittest discover -s tests -v
"""
import json
import random
import unittest
from types import SimpleNamespace

import test_bot as tb  # muhit o'zgaruvchilarini o'rnatadi: bot modullaridan OLDIN import qilinadi
from test_bot import ADMIN, CH, BaseCase, form_fields, photo_sizes

import httpx  # noqa: E402

from bot import api, config, db, handlers, media  # noqa: E402
from bot.posts import Part, assemble  # noqa: E402
from bot.textutil import count_words, join_chunks, text_problem  # noqa: E402

WORDS = ["O'zbekiston", "qonun", "ustuvorligi", "korrupsiyaga", "qarshi", "kurash", "g‘oya",
         "Ўзбекистон", "Республикасида", "қонун", "коррупция", "борьба", "общество", "ochiq-oydin"]


def make_text(n: int, per_para: int = 60) -> str:
    """Aniq n ta so'zli matn: abzatslar nuqta bilan tugaydi, ba'zi so'zlardan keyin emoji (so'z emas)."""
    paras, i = [], 0
    while i < n:
        k = min(per_para, n - i)
        words = [WORDS[(i + j) % len(WORDS)] for j in range(k)]
        words[k // 2] += " 🙂"
        paras.append(" ".join(words) + ".")
        i += k
    return "\n\n".join(paras)


def split_like_telegram(text: str, limit: int = 4096) -> list[str]:
    """Telegram uzun matnni ~4096 belgilik xabarlarga bo'lganidek (abzats chegarasida)."""
    chunks, cur = [], ""
    for para in text.split("\n\n"):
        cand = para if not cur else cur + "\n\n" + para
        if len(cand) > limit and cur:
            chunks.append(cur)
            cur = para
        else:
            cur = cand
    if cur:
        chunks.append(cur)
    return chunks


class Msg:
    _next = 7000

    def __init__(self, text, user=ADMIN, mid=None):
        Msg._next += 1
        self.text, self.message_id = text, mid or Msg._next
        self.from_user, self.chat_id, self.replies = SimpleNamespace(id=user), user, []

    async def reply_text(self, text, reply_markup=None, **kw):
        self.replies.append(text)
        return SimpleNamespace(message_id=90000 + self.message_id)


# ------------------------------------------------------------------------------
class TestWordCounting(unittest.TestCase):
    def test_counts_unicode_words(self):
        cases = {
            "Salom dunyo": 2,
            "O'zbekiston g‘oya oʻqish": 3,              # o'zbek lotin (turli apostroflar)
            "Ўзбекистон — менинг ватаним!": 3,           # kirill
            "Привет, мир! Как дела?": 4,                 # rus
            "🙂 🙂 ok👍 🔥🔥": 1,                          # emoji so'z emas
            "Qarang https://antikorr.uz/uz/a?b=1 va www.x.uz.": 4,   # havola = 1 so'z
            "ва-ҳоказо 2026-yil 3,5": 4,
            "": 0, "  \n\t ": 0,
        }
        for text, expected in cases.items():
            self.assertEqual(count_words(text), expected, text)

    def test_generator_is_exact(self):
        for n in (1, 200, 1000, 3000, 5000, 5001):
            self.assertEqual(count_words(make_text(n)), n)

    def test_limit_boundaries(self):
        self.assertEqual(config.MAX_TEXT_WORDS, 5000)
        for n in (200, 1000, 3000, 5000):
            self.assertIsNone(text_problem(make_text(n)), n)
        problem = text_problem(make_text(5001))
        self.assertIn("5001 so'z", problem)
        self.assertIn("5000", problem)
        self.assertIn("1 so'z ortiqcha", problem)
        self.assertIn("belgi", text_problem("x" * (config.MAX_TEXT_LEN + 1)))  # himoya chegarasi

    def test_old_200_word_or_20000_char_limit_is_gone(self):
        text = make_text(3000)
        self.assertGreater(len(text), 20000)
        self.assertIsNone(text_problem(text))

    def test_join_chunks(self):
        self.assertEqual(join_chunks(["Bir.", "Ikki"]), "Bir.\n\nIkki")           # gap oxiri -> abzats
        self.assertEqual(join_chunks(["Gap o'rtasida", "davom etdi."]), "Gap o'rtasida davom etdi.")
        self.assertEqual(join_chunks(["", "  ", "A."]), "A.")


# ------------------------------------------------------------------------------
class LongTextBase(BaseCase):
    async def say(self, text, mid=None):
        m = Msg(text, mid=mid)
        upd = SimpleNamespace(message=m, effective_user=SimpleNamespace(id=ADMIN, first_name="A"))
        await handlers.admin_text_handler(upd, SimpleNamespace(bot=self.bot, user_data={}))
        return m

    def sent_text(self, index=-1):
        return form_fields(self.site.posts()[index])["text"]

    async def new_flow_to_confirmation(self, title, text, *, order=None):
        """/new -> sarlavha -> matn (bo'laklar) -> Tayyor -> kategoriya -> (rasmsiz) -> tasdiqlash."""
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        pid = post["id"]
        await self.say(title)
        chunks = split_like_telegram(text)
        mids = list(range(1000, 1000 + len(chunks)))
        sequence = order(list(zip(mids, chunks))) if order else list(zip(mids, chunks))
        collecting = len(chunks[0]) >= handlers.LONG_CHUNK_CHARS
        for mid, chunk in sequence:
            await self.say(chunk, mid=mid)
        if collecting:
            q = await self.click(f"cd:{pid}")
            self.assertEqual(q.answers[-1][1], False, q.answers)
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")
        await self.click(f"k:{pid}:1")
        await self.click(f"dn:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "awaiting_confirmation")
        return pid


class TestTextSizesViaNewFlow(LongTextBase):
    async def test_post_sizes_200_1000_3000_5000_words(self):
        for n in (200, 1000, 3000, 5000):
            with self.subTest(words=n):
                self.site.requests.clear()
                text = make_text(n)
                pid = await self.new_flow_to_confirmation(f"Sarlavha {n}", text)
                await self.click(f"ok:{pid}")
                self.assertEqual(db.get_post(pid)["status"], "sent")
                sent = self.sent_text()
                self.assertEqual(count_words(sent), n)
                self.assertEqual(sent, text)  # bo'laklar yo'qolmasdan, tartibda birlashgan
                self.assertIn(f"{n} so'z", self.bot.sent[-1].text)  # ko'rib chiqish ekrani so'zlarni ko'rsatadi
                self.assertIn("Post saytda nashr etildi", self.bot.edits[-1].text)

    async def test_long_first_chunk_starts_collecting_short_one_does_not(self):
        text = make_text(1000)
        self.assertGreaterEqual(len(split_like_telegram(text)[0]), handlers.LONG_CHUNK_CHARS)
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        await self.say("Sarlavha")
        await self.say(split_like_telegram(text)[0])
        self.assertEqual(db.get_state(ADMIN)["action"], "new_collect")
        self.assertEqual(db.get_post(post["id"])["status"], "drafting")  # hali tugamagan
        # qisqa matn avvalgidek darhol kategoriyaga o'tadi
        post2 = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        await self.say("Sarlavha 2")
        await self.say(make_text(200))
        self.assertEqual(db.get_post(post2["id"])["status"], "awaiting_category")

    async def test_chunks_out_of_order_and_duplicates(self):
        text = make_text(3000)
        rng = random.Random(7)

        def shuffled(pairs):
            first, rest = pairs[0], pairs[1:]
            rng.shuffle(rest)
            out = [first] + rest
            return out + [rest[0]]  # bitta xabar ikki marta yetkazildi

        pid = await self.new_flow_to_confirmation("Aralash", text, order=shuffled)
        await self.click(f"ok:{pid}")
        self.assertEqual(self.sent_text(), text)
        self.assertEqual(db.text_chunks(pid), [])  # bo'laklar tozalangan


class TestConcurrentDelivery(LongTextBase):
    async def test_chunks_processed_concurrently_like_ptb_concurrent_updates(self):
        """Bot concurrent_updates(True) bilan ishlaydi: Telegram bo'laklarni bir paytda yetkazsa ham matn butun qoladi."""
        import asyncio
        text = make_text(4000)
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        pid = post["id"]
        await self.say("Parallel")
        chunks = split_like_telegram(text)
        await asyncio.gather(*(self.say(c, mid=8000 + i) for i, c in enumerate(chunks)))
        self.assertEqual(db.get_state(ADMIN)["action"], "new_collect")
        await self.click(f"cd:{pid}")
        self.assertEqual(db.get_post(pid)["content"], text)


class TestOverLimit(LongTextBase):
    async def test_5001_words_refused_with_clear_message_then_recovers(self):
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        pid = post["id"]
        await self.say("Juda uzun")
        for i, chunk in enumerate(split_like_telegram(make_text(5001))):
            await self.say(chunk, mid=2000 + i)
        self.assertIn("5001 so'z", self.bot.edits[-1].text)       # holat xabarida ko'rinadi
        self.assertIn("Limitdan 1 so'z ortiq", self.bot.edits[-1].text)
        q = await self.click(f"cd:{pid}")
        toast, alert = q.answers[-1]
        self.assertTrue(alert)
        self.assertIn("5001 so'z", toast)
        self.assertIn("5000", toast)
        self.assertLessEqual(len(toast), 200)                      # Telegram alert chegarasi
        self.assertEqual(db.get_post(pid)["status"], "drafting")   # post ilgarilamadi
        self.assertEqual(self.site.posts(), [])
        # qaytadan boshlash va to'g'ri hajm
        await self.click(f"cr:{pid}")
        self.assertEqual(db.text_chunks(pid), [])
        for i, chunk in enumerate(split_like_telegram(make_text(5000))):
            await self.say(chunk, mid=3000 + i)
        q = await self.click(f"cd:{pid}")
        self.assertFalse(q.answers[-1][1], q.answers)
        self.assertEqual(db.get_post(pid)["status"], "awaiting_category")
        self.assertEqual(count_words(db.get_post(pid)["content"]), 5000)

    async def test_done_with_nothing_collected_is_refused(self):
        post = await handlers.begin_new_post(self.bot, ADMIN, ADMIN)
        await self.say("S")
        await self.say(split_like_telegram(make_text(1000))[0])
        await self.click(f"cr:{post['id']}")
        q = await self.click(f"cd:{post['id']}")
        self.assertTrue(q.answers[-1][1])
        self.assertIn("Hali matn yuborilmadi", q.answers[-1][0])

    async def test_confirm_and_publisher_block_over_limit_text(self):
        post = await self.to_confirmation(await self.new_post(1))
        pid = post["id"]
        db.update_fields(pid, edited_content=make_text(5001))      # tahrirlash chetlab o'tilgan holat
        q = await self.click(f"ok:{pid}")
        self.assertTrue(q.answers[-1][1])
        self.assertIn("5001", q.answers[-1][0])
        self.assertEqual(db.get_post(pid)["status"], "awaiting_confirmation")
        self.assertEqual(self.site.posts(), [])
        # publisher o'zi ham tekshiradi (himoya)
        from bot.publisher import publish
        self.assertTrue(db.transition(pid, ("awaiting_confirmation",), "sending", actor=ADMIN))
        outcome = await publish(self.bot, pid)
        self.assertFalse(outcome.ok)
        self.assertIn("5001", outcome.error)
        self.assertEqual(db.get_post(pid)["status"], "failed")
        self.assertEqual(self.site.posts(), [])


class TestLongTextEditing(LongTextBase):
    async def test_append_long_continuation_to_channel_post(self):
        post = await self.to_confirmation(await self.new_post(5, "Sarlavha\nBirinchi qism."))
        pid = post["id"]
        await self.click(f"e:{pid}")
        await self.click(f"ea:{pid}")
        self.assertEqual(db.get_state(ADMIN)["action"], "text_append")
        extra = make_text(3000)
        for i, chunk in enumerate(split_like_telegram(extra)):
            await self.say(chunk, mid=4000 + i)
        await self.click(f"cd:{pid}")
        self.assertIsNone(db.get_state(ADMIN))
        final = db.get_post(pid)["edited_content"]
        self.assertTrue(final.startswith("Birinchi qism.\n\n"))
        self.assertEqual(count_words(final), 2 + 3000)
        self.assertEqual(db.get_post(pid)["content"], "Birinchi qism.")  # asl nusxa o'zgarmagan
        await self.click(f"b:{pid}")
        await self.click(f"ok:{pid}")
        self.assertEqual(self.sent_text(), final)
        self.assertEqual(db.get_post(pid)["status"], "sent")

    async def test_replace_text_with_long_one(self):
        post = await self.to_confirmation(await self.new_post(6))
        pid = post["id"]
        await self.click(f"e:{pid}")
        await self.click(f"ex:{pid}")
        text = make_text(2500)
        for i, chunk in enumerate(split_like_telegram(text)):
            await self.say(chunk, mid=4500 + i)
        self.assertEqual(db.get_state(ADMIN)["action"], "text_collect")
        await self.click(f"cd:{pid}")
        self.assertEqual(db.get_post(pid)["edited_content"], text)

    async def test_append_reset_keeps_existing_text_and_back_discards_pending_chunks(self):
        post = await self.to_confirmation(await self.new_post(7, "Sarlavha\nAsos matn."))
        pid = post["id"]
        await self.click(f"e:{pid}")
        await self.click(f"ea:{pid}")
        await self.say("Qo'shimcha.")
        await self.click(f"cr:{pid}")
        self.assertEqual(db.text_chunks(pid), ["Asos matn."])
        await self.say("Yana.")
        await self.click(f"e:{pid}")            # Orqaga: saqlamasdan chiqish
        self.assertEqual(db.text_chunks(pid), [])
        self.assertIsNone(db.get_state(ADMIN))
        self.assertIsNone(db.get_post(pid)["edited_content"])

    async def test_two_flows_do_not_mix_chunks_between_posts(self):
        a = await self.to_confirmation(await self.new_post(8, "Sarlavha A\nBir."))
        await self.click(f"e:{a['id']}")
        await self.click(f"ea:{a['id']}")
        await self.say("Faqat A uchun.")
        self.assertEqual(db.text_chunks(a["id"]), ["Bir.", "Faqat A uchun."])
        b = await self.new_post(9, "Sarlavha B\nIkki.")
        self.assertEqual(db.text_chunks(b["id"]), [])


class TestImagesWithLongText(LongTextBase):
    async def test_ten_images_with_long_text_one_post_one_request(self):
        await self.album_of(10)
        await handlers.collector.wait_idle()
        post = db.get_by_external_id(f"{CH}:mg:G10")
        self.assertEqual(len(handlers.all_images(post)), 10)
        post = await self.to_confirmation(post)
        pid = post["id"]
        await self.click(f"e:{pid}")
        await self.click(f"ec:{pid}")
        await self.click(f"cv:{pid}:4")                     # muqova: 5-rasm
        await self.click(f"e:{pid}")
        await self.click(f"ea:{pid}")
        for i, chunk in enumerate(split_like_telegram(make_text(3000))):
            await self.say(chunk, mid=6000 + i)
        await self.click(f"cd:{pid}")
        await self.click(f"b:{pid}")
        await self.click(f"ok:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "sent")
        self.assertEqual(len(self.site.posts()), 1)         # media group = BITTA post, BITTA so'rov
        request = self.site.posts()[0]
        f = form_fields(request)
        self.assertEqual([fn for _, fn, _ in f["_files"]], [f"photo_{i}.jpg" for i in range(1, 11)])
        self.assertEqual(f["cover_index"], "4")
        self.assertEqual(f["media_group_id"], "G10")
        self.assertEqual(f["category"], "legal")
        self.assertEqual(f["title"], "Albom")
        self.assertEqual(count_words(f["text"]), 3000 + 3)
        self.assertLessEqual(len(request.content), config.MAX_REQUEST_BYTES)
        self.assertIn("Yuklangan rasmlar: 10 ta", self.bot.edits[-1].text)

    async def album_of(self, count):
        ids = list(range(40, 40 + count))
        for mid in ids:
            for s in photo_sizes(f"a{mid}"):
                self.bot.files[s.file_id] = tb.JPEG + bytes([mid % 250]) * (60 if s.file_id.endswith("s") else 300)
        for mid in ids:
            cap = "Albom\nUch so'zli matn." if mid == ids[0] else None
            msg = tb.channel_msg(mid, caption=cap, photo=photo_sizes(f"a{mid}"), group="G10")
            await handlers.channel_post_handler(tb.channel_update(msg), SimpleNamespace(bot=self.bot))

    async def test_request_budget_counts_text_bytes(self):
        orig = media.MAX_REQUEST_BYTES
        media.MAX_REQUEST_BYTES = 1500
        try:
            self.bot.files["f_b"] = tb.JPEG + b"B" * 1000
            self.bot.files["f_s"] = tb.JPEG + b"s" * 100
            entry = media.image_entry(photo_sizes("f", small=(100, 100, 400), big=(900, 900, 1500)), 1)
            out = await media.prepare_images(self.bot, [entry])                       # matnsiz: katta rasm sig'adi
            self.assertGreater(len(out[0].data), 1000)
            out = await media.prepare_images(self.bot, [entry], reserve_bytes=800)    # matn joyi hisobga olinadi
            self.assertLess(len(out[0].data), 200)
            with self.assertRaisesRegex(media.ImageError, "jami hajmi"):
                await media.prepare_images(self.bot, [entry], reserve_bytes=1450)
        finally:
            media.MAX_REQUEST_BYTES = orig


class TestChannelTruncationNote(unittest.TestCase):
    def _part(self, text, photo):
        return Part(10, text, {"file_unique_id": "u", "sizes": []} if photo else None)

    def test_caption_near_1024_limit_warns_admin(self):
        a = assemble(CH, None, [self._part("Sarlavha\n" + "a" * 1100, True)])
        self.assertTrue(any("1024" in n for n in a.notes), a.notes)

    def test_text_near_4096_limit_warns_admin(self):
        a = assemble(CH, None, [self._part("Sarlavha\n" + "a" * 4000, False)])
        self.assertTrue(any("4096" in n for n in a.notes), a.notes)

    def test_short_posts_have_no_note(self):
        a = assemble(CH, None, [self._part("Sarlavha\nQisqa matn", True)])
        self.assertEqual(a.notes, [])


# ------------------------------------------------------------------------------
class TestApiFailuresInWorkflow(LongTextBase):
    """Muvaffaqiyatsiz yuborish hech qachon 'nashr etildi' deb ko'rsatilmaydi; post yo'qolmaydi."""

    async def failing_publish(self, script):
        post = await self.new_post(1, "Sarlavha\n" + make_text(3000))
        post = await self.to_confirmation(post)
        pid = post["id"]
        self.site.script = script
        await self.click(f"ok:{pid}")
        row = db.get_post(pid)
        self.assertEqual(row["status"], "failed", self.bot.edits[-1].text)
        self.assertNotIn("Post saytda nashr etildi", self.bot.edits[-1].text)
        self.assertIn("Nashr etib bo'lmadi", self.bot.edits[-1].text)
        return pid, row

    async def test_413_request_too_large(self):
        pid, row = await self.failing_publish([httpx.Response(413, text="Request Entity Too Large")])
        self.assertIn("413", row["last_error"])
        self.assertIn("qisqartiring", row["last_error"])

    async def test_422_invalid_data(self):
        _, row = await self.failing_publish([httpx.Response(422, json={"error": "validation", "message": "text too long"})])
        self.assertIn("422", row["last_error"])
        self.assertIn("text too long", row["last_error"])

    async def test_500_retried_with_same_idempotency_key_then_reported(self):
        _, row = await self.failing_publish([httpx.Response(500)] * 3)
        self.assertIn("500", row["last_error"])
        keys = {r.headers["idempotency-key"] for r in self.site.posts()}
        self.assertEqual(len(self.site.posts()), 3)
        self.assertEqual(len(keys), 1)

    async def test_timeout_then_safe_retry_creates_no_duplicate(self):
        def accepted_but_response_lost(request):
            self.site.articles[request.headers["idempotency-key"]] = 777
            raise httpx.ReadTimeout("lost")

        pid, row = await self.failing_publish([accepted_but_response_lost, httpx.ReadTimeout("x"), httpx.ReadTimeout("y")])
        self.assertIn("timeout", row["last_error"])
        await self.click(f"rt:{pid}")
        await self.click(f"ok:{pid}")
        self.assertEqual(db.get_post(pid)["status"], "sent")
        self.assertEqual(len(self.site.articles), 1)
        self.assertEqual(db.get_post(pid)["article_id"], 777)

    async def test_internet_down(self):
        _, row = await self.failing_publish([httpx.ConnectError("down")] * 3)
        self.assertIn("tarmoq", row["last_error"])

    async def test_unreadable_or_incomplete_api_answers(self):
        _, row = await self.failing_publish([httpx.Response(200, text="<html>Vercel</html>")])
        self.assertIn("JSON", row["last_error"])
        self.site.requests.clear()
        pid2, row2 = None, None
        post = await self.to_confirmation(await self.new_post(2, "Boshqa\nMatn"))
        self.site.script = [httpx.Response(201, json={"ok": True, "articleId": 5})]   # holat yo'q
        await self.click(f"ok:{post['id']}")
        row2 = db.get_post(post["id"])
        self.assertEqual(row2["status"], "failed")
        self.assertIn("nashr qilmadi", row2["last_error"])

    async def test_cloudinary_style_upstream_errors_surface_site_message(self):
        post = await self.to_confirmation(await self.new_post(3, "Rasmli\nMatn", n_photos=1))
        self.site.script = [httpx.Response(502, json={"error": "upload_failed", "message": "Cloudinary"})] * 3
        await self.click(f"ok:{post['id']}")
        row = db.get_post(post["id"])
        self.assertEqual(row["status"], "failed")
        self.assertIn("502", row["last_error"])
        self.assertEqual(len(handlers.all_images(row)), 1)   # post va rasm yo'qolmagan
        await self.click(f"rt:{post['id']}")
        await self.click(f"ok:{post['id']}")
        self.assertEqual(db.get_post(post["id"])["status"], "sent")

    async def test_apex_to_www_redirect_is_followed_other_hosts_are_not(self):
        self.site.script = [httpx.Response(308, headers={"location": "https://www.site.test/api/bot/posts"})]
        result = await api.publish_post(
            text="Matn", title="T", category="legal", images=[], cover_index=0,
            media_group_id=None, idempotency_key="k-www", telegram_user_id=ADMIN)
        self.assertEqual(result.status, "PUBLISHED")
        second = self.site.posts()[1]
        self.assertEqual(second.url.host, "www.site.test")
        self.assertEqual(second.headers["authorization"], "Bearer s3cret-test")
        api._resolved_urls.clear()
        self.site.script = [httpx.Response(308, headers={"location": "https://site.test.evil.com/x"})]
        with self.assertRaisesRegex(api.ApiError, "xavfsizlik"):
            await api.publish_post(
                text="Matn", title="T", category="legal", images=[], cover_index=0,
                media_group_id=None, idempotency_key="k-evil", telegram_user_id=ADMIN)

    async def test_no_secrets_in_admin_messages(self):
        _, row = await self.failing_publish([httpx.Response(401, json={"error": "unauthorized"})])
        shown = row["last_error"] + self.bot.edits[-1].text
        self.assertNotIn("s3cret-test", shown)
        self.assertNotIn("TESTTOKEN", shown)


if __name__ == "__main__":
    unittest.main()
