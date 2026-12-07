# MIGRATION_AUDIT.md

Audit of the existing Python bot (**Antikor.uz / ForJob Telegram bot**, `python-telegram-bot 21.10`, long polling, SQLite) before migrating it to Next.js + TypeScript on Vercel with Telegram webhooks.

> Scope note: the `.env` file inside the uploaded archive was **deliberately not opened or read**. The list of environment variables below is derived from `bot/config.py` (names only, never values). The original Python sources are kept untouched in `legacy-python-reference/`.

---

## 1. Existing architecture

| File | Responsibility | LOC |
|---|---|---|
| `main.py` | Builds the PTB `Application`, registers handlers, `get_me`, `get_chat(ADMIN)`, `set_my_commands`, **`start_polling`**, startup recovery (`collector.recover`, `announce_unsent`) | 172 |
| `bot/config.py` | Env parsing/validation, limits, `redact()` for secrets | 138 |
| `bot/db.py` | SQLite (WAL) layer: schema v2 migration, posts, admin_state, album_parts, atomic `transition()` | 671 |
| `bot/handlers.py` | All handlers: channel posts, admin ID tools, commands, callbacks, admin text/photo input | 1080 |
| `bot/ui.py` | Every user-facing text and inline keyboard (pure functions) | 443 |
| `bot/posts.py` | Message → `Part` → `Assembled` post (title/text split, album assembly), effective-title/text, cover/excluded image logic | 225 |
| `bot/albums.py` | `AlbumCollector`: in-memory quiet-timer per `media_group_id` + DB-persisted parts + startup recovery | 82 |
| `bot/media.py` | Telegram photo download, magic-byte type check, size budget, disk cache (`media_cache/`) | 280 |
| `bot/api.py` | Website client: multipart `POST` + `GET categories`, retries, redirect policy, error mapping | 379 |
| `bot/publisher.py` | Publish orchestration: prepare images → API call → persist `sent`/`failed` | 89 |
| `bot/categories.py` | Category fetch + in-memory TTL cache + pagination | 44 |
| `bot/logging_setup.py` | key=value structured logging with redaction | 38 |
| `tests/test_bot.py` | 60+ unit/integration tests with fake bot + `httpx.MockTransport` | 1150 |

**Runtime model:** one permanent process; `Application.updater.start_polling(allowed_updates=["message","callback_query","channel_post"])`; `concurrent_updates=True`; in-memory timers, caches and `context.user_data`.

**Business purpose:** a private admin bot. (a) The admin creates a post in chat (`/new`: title → text → category → images → preview → 🚀 publish), or (b) a source channel post arrives (optionally filtered by `SOURCE_CHANNEL_ID`), the admin is notified and walks the same flow (category → preview → publish). Publishing = `multipart/form-data` `POST` to the website; the website publishes immediately (`status: "PUBLISHED"`), no admin approval step.

---

## 2. Complete feature inventory

### 2.1 Commands (registered via `set_my_commands`)
`/start`, `/new`, `/help`, `/pending`, `/failed`, `/stats`, `/cancel`, `/id`.

| Command | Who | Behaviour |
|---|---|---|
| `/start` | anyone | Non-admin: greeting with their Telegram ID + "Bu bot faqat administrator uchun." Admin: main menu |
| `/new` | admin (non-admin gets `NOT_ADMIN_TEXT`) | Clears state, abandons old drafts, creates draft, asks for title (step 1/4) |
| `/help` | admin (non-admin gets `NOT_ADMIN_TEXT`) | `HELP_TEXT` |
| `/pending` `/failed` | admin (non-admin ignored silently) | Paginated lists (8/page) |
| `/stats` | admin | Counts per status |
| `/cancel` | admin | Clears input state; releases workflows (channel posts → `pending`, `/new` drafts → `cancelled`) |
| `/id` | **anyone** | Own Telegram ID (admins also get the "how to add an admin" HTML guide) |

### 2.2 Callback data (inline keyboards) — formats must be preserved
* `m:<new|pending|failed|stats|help|id|menu|noop>` – menu
* `lp:<pending|failed>:<page>` – list pagination
* `approve:<id>` / `reject:<id>` – **legacy** buttons from very old messages → re-announce current post
* Post actions `<action>:<postId>[:<arg>]`, regex `^([a-z]{1,4}):(\d{1,12})(?::([A-Za-z0-9_-]{1,32}))?$`:

| Action | Meaning | Action | Meaning |
|---|---|---|---|
| `y` | start publishing flow (pending → awaiting_category) | `e` | open edit menu |
| `x` | cancel | `et` / `ex` | edit title / text (waits for text message) |
| `s` | skip | `ec` / `cv:<i>` | cover menu / set cover |
| `l`, `chl` | obsolete language buttons → stale | `ed` / `rm:<i>` | remove-images menu / toggle |
| `dn` | images done → confirmation | `rs` | reset edits |
| `chc` | change category | `ok` | **🚀 publish** (atomic claim → upload) |
| `c:<page>` | category page | `rt` | retry failed |
| `rf:<page>` | refresh categories | `v` | view post from list |
| `k:<categoryId>` | pick category | `b` | back |
| `noop` | no-op | | |

### 2.3 Post state machine (`posts.status`)
`pending → awaiting_category → awaiting_confirmation → sending → sent | failed`; `reviewing` (edit menu), `drafting` (`/new`), terminal `cancelled`, `skipped`. Legacy values `rejected` (→ `cancelled`) and `awaiting_language` (→ `awaiting_category`) are migrated. Every transition is an **atomic compare-and-set** (`db.transition`) restricted to the owning admin; a second admin gets "Bu postni boshqa administrator ko'rib chiqmoqda."; stale/double clicks re-render the current state.

### 2.4 Admin input state (`admin_state`)
Steps `new_title → new_content → (category via buttons) → new_images`, plus edit inputs `title` / `text`. Text messages are routed by this state; photos only accepted in `new_images`.

### 2.5 Admin-ID tools
Forwarded message → sender's ID (handles hidden senders / channel forwards); contact card → `user_id`; menu button "🆔 ID olish". If the admin is mid-input, a forwarded text/photo is treated as normal input instead.

### 2.6 Channel posts
`channel_post` updates → optional source filter (`SOURCE_CHANNEL_ID` numeric or `@username`) → `Part` → single post or **album** (media group). Unsupported media (video, GIF, audio, voice, video note, document, sticker, poll, contact, location, venue, dice, game, story, paid media) is ignored with a note; post with no text and no image → admin warning. Title = first line (≤200, else truncated with `…` and full text kept as content); one-line posts reuse the line as content; no text → `Telegram пост <id>`.

### 2.7 Media / albums
* Photos only (JPEG/PNG/WebP verified by **magic bytes**), ≤5 MB each, ≤10 per post, total ≤ `MAX_REQUEST_BYTES` (4.2 MB default – the website sits on Vercel with a 4.5 MB body limit). Largest size ≤5 MB is chosen; if the total is too big the biggest images are downgraded to smaller Telegram sizes; otherwise the admin is asked to remove images.
* Album parts are persisted immediately (`album_parts`), a **quiet timer** (2.5 s, max wait 20 s) decides when the album is complete, images are ordered by `message_id`, de-duplicated by `file_unique_id`, captions merged. A late part is merged into the still-`pending` post (or the admin is warned).
* Previews: `sendPhoto` / `sendMediaGroup` with captions `№N` (numbers match cover/remove buttons).
* Admin photo upload in `/new`: de-duplicate, "full" at 10, album replies collapsed to one message.
* Cover selection (`cover_index` → position among included images) and image exclusion.

### 2.8 Website API (`bot/api.py`)
* `POST {API_URL}` multipart: `text`, `title`, `category` (category **key**), optional `media_group_id`, `cover_index` (when images), `images` (files `photo_N.ext`). Headers: `Authorization: Bearer <secret>`, `Idempotency-Key` (stable per post), `X-Telegram-User-Id`.
* `GET {CATEGORIES_URL}?lang=uz` → `{ok:true, categories:[{id,key,order,names{},slugs{}}]}`; URL derived from `API_URL` (`…/posts` → `…/categories`) unless `CATEGORIES_URL` is set.
* Retries (same Idempotency-Key): timeout, transport error, 429 (honours `Retry-After`, ≤15 s), 500/502/503/504; backoff 1/3/6/10/15 s; max attempts 3 (1–6).
* Manual redirect handling: 307/308 only within the same origin (multipart rebuilt); 301/302/303 and cross-origin/downgrade → error; remembers resolved URL.
* Success only if JSON `ok:true`, `articleId`, `status:"PUBLISHED"` and `published:true`; `409 + articleId` = duplicate success; detailed Cyrillic error messages per status/code (`unknown_category`, `too_large`, `unsupported_type`, `empty_file`, `forbidden`, …).

### 2.9 Reliability features to keep
Idempotency (`tg:<external_id>` / `tg:new:<token>`), crash recovery of `sending → failed`, re-announce of posts the admin never saw, secret redaction (token/API secret/Bearer) in logs and error texts, error handler that never shows stack traces to users.

### 2.10 Scheduled / background jobs
None as such. Implicit background behaviour: **album quiet timers** (in-memory `asyncio` tasks), **startup recovery** (`recover_stuck`, `collector.recover`, `announce_unsent`), `purge_old_cache` (14-day disk cache cleanup).

### 2.11 Admin functionality / permissions
`ADMIN_ID` (comma/space separated list; first one receives channel notifications). Every update/callback re-checks `user.id in ADMIN_IDS`; callback data is never trusted. The website additionally checks `X-Telegram-User-Id` against its own `TELEGRAM_ADMIN_IDS`.

---

## 3. Environment variables (from `bot/config.py`; values not inspected)

| Python name | Required | Notes | TypeScript name (aliases accepted) |
|---|---|---|---|
| `BOT_TOKEN` | ✔ | must contain `:` | `BOT_TOKEN` |
| `API_URL` | ✔ | full posts endpoint, http(s) | `WEBSITE_API_URL` (alias `API_URL`) |
| `API_SECRET` / `BOT_API_SECRET` | ✔ | Bearer secret | `BOT_API_SECRET` (alias `API_SECRET`) |
| `ADMIN_ID` | ✔ | list of ints, first = notification target | `ADMIN_IDS` (alias `ADMIN_ID`) |
| `SOURCE_CHANNEL_ID` | – | `-100…` id or `@username` | same |
| `CATEGORIES_URL` | – | derived from `API_URL` | same |
| `DB_PATH`, `MEDIA_CACHE_DIR` | – | **dropped** (SQLite/disk) | `DATABASE_URL`, `DIRECT_URL` |
| `MAX_REQUEST_BYTES` | – | default 4 200 000 | same |
| `ALBUM_QUIET_SECONDS`, `ALBUM_MAX_WAIT_SECONDS` | – | 2.5 / 20 | same |
| `API_CONNECT_TIMEOUT`, `API_READ_TIMEOUT`, `API_WRITE_TIMEOUT`, `API_MAX_ATTEMPTS` | – | 10 / 60 / 60 / 3 | same (read+write merged into one request timeout) |
| `CATEGORY_CACHE_SECONDS` | – | 300 | same |
| `TZ_OFFSET_MIN` | – | 300 (Asia/Tashkent) | same |
| – | new | webhook | `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_WEBHOOK_URL`, `CRON_SECRET` |

---

## 4. Database audit (inspected on a **copy** of `bot_data.sqlite3`, schema `user_version = 2`)

Tables: `posts` (28 columns), `admin_state`, `album_parts`; indexes `idx_posts_status`, `idx_posts_group(chat_id, media_group_id)`, partial-unique `idx_posts_idempotency(idempotency_key)`.

Data present at audit time: **21 posts** (`sent` 8, `cancelled` 11, `failed` 1, `pending` 1; 19 channel posts, 2 created via `/new`), 0 `admin_state`, 0 `album_parts`. Post IDs go up to 21 and are embedded in existing inline-button `callback_data` → **IDs are preserved on import**.

Findings that shape the PostgreSQL schema:
* Telegram IDs (`chat_id` = `-100…`, admin id ≈ 7.7·10⁹) exceed 32-bit → `BIGINT`.
* `media` is JSON stored as TEXT → `JSONB`.
* Timestamps are ISO-8601 TEXT (UTC) → `timestamptz`.
* A partial unique index on a nullable column is equivalent to a normal `UNIQUE` on a nullable column in PostgreSQL (NULLs are distinct).
* The SQLite WAL file (`-wal`) contains recent writes: the import script opens the database through SQLite itself (so the WAL is applied) and read-only.

---

## 5. Python → TypeScript migration mapping

| Python | TypeScript |
|---|---|
| `main.py` (polling, startup) | `app/api/telegram/webhook/route.ts` + `scripts/set-webhook.ts` (+ `set_my_commands` in the script) |
| `bot/config.py` | `src/lib/env.ts` (Zod), `src/bot/config.ts` (limits), `src/lib/redact.ts` |
| `bot/logging_setup.py` | `src/lib/logger.ts` |
| `bot/db.py` | `prisma/schema.prisma` + `src/bot/db/{posts,state,albums,updates,cache}.ts` |
| `bot/handlers.py` | `src/bot/handlers/{router,channel,commands,callbacks,admin-input,id-tools,common}.ts` |
| `bot/ui.py` | `src/bot/ui.ts` (identical strings and keyboards) |
| `bot/posts.py` | `src/bot/posts.ts` |
| `bot/albums.py` | `src/bot/services/albums.ts` (DB-backed + `after()`; see §6) |
| `bot/media.py` | `src/services/media.ts` |
| `bot/api.py` | `src/services/website-api.ts` |
| `bot/publisher.py` | `src/bot/services/publisher.ts` |
| `bot/categories.py` | `src/bot/services/categories.ts` (cache in PostgreSQL) |
| `python-telegram-bot` | `src/lib/telegram.ts` (thin typed `fetch` client) |
| `httpx` | native `fetch` + `FormData`/`Blob`, `AbortSignal.timeout` |
| `tests/test_bot.py` | `tests/*.test.ts` (Vitest, real PostgreSQL for DB tests, injected fake Telegram/site) |

---

## 6. Compatibility problems and how each is solved

| # | Problem (Python, long-lived process) | Serverless solution |
|---|---|---|
| 1 | **Long polling** (`getUpdates`) | Webhook `POST /api/telegram/webhook`, secret-token header check, `allowed_updates` = `message, callback_query, channel_post` (exactly what the bot used) |
| 2 | Handlers run inline in the polling loop | Webhook validates + stores `update_id`, returns **200 immediately**, work continues in Next `after()` (Vercel `waitUntil`); `maxDuration = 300` (Hobby maximum) |
| 3 | `concurrent_updates=True` with atomic DB transitions | Same: atomic `updateMany` compare-and-set in PostgreSQL; Telegram may deliver in parallel |
| 4 | **In-memory album timers** | Each album part is persisted; its `after()` task sleeps `ALBUM_QUIET_SECONDS`, then finalizes only if it is the newest part (or max wait exceeded). Finalization is idempotent (`external_id` unique; late parts merge). A sweep (opportunistic on each update + daily cron) finalizes stuck groups |
| 5 | `recover_stuck()` / `announce_unsent()` / `collector.recover()` on boot | `runMaintenance()` called opportunistically and by the daily Vercel cron (Hobby = once/day) |
| 6 | SQLite file | PostgreSQL via Prisma 7 + `@prisma/adapter-pg`, singleton client, pooled `DATABASE_URL` |
| 7 | `context.user_data["last_group"]` (memory) | Persisted column `admin_state.last_media_group`, claimed atomically |
| 8 | Disk media cache | Removed (ephemeral FS); photos re-downloaded from Telegram when needed |
| 9 | In-memory category cache (`cached_name` is sync) | Category list cached in table `kv_cache`; UI receives a name map loaded before rendering |
| 10 | PTB `error_handler` (`Conflict`, `NetworkError`) | Not applicable to webhooks; errors are logged (redacted) and never shown to users |
| 11 | `get_me`, `get_chat(ADMIN)`, `set_my_commands` at start | `scripts/set-webhook.ts` / `webhook-info.ts` (+ commands) |
| 12 | Duplicate/retried deliveries | `processed_updates(update_id PK)` insert-or-ignore → each update processed once |
| 13 | Request body limit 4.5 MB (applies to the **website** on Vercel) | Kept: `MAX_REQUEST_BYTES = 4.2 MB`; this bot's own limit is irrelevant for outgoing requests |
| 14 | Timeouts of a webhook invocation | Whole publish has a hard deadline below `maxDuration`; a post stuck in `sending` is moved to `failed` by maintenance (retry is safe thanks to the Idempotency-Key) |

### Behaviour intentionally **not** changed
All texts, emojis, keyboards, callback formats, status machine, limits, error messages, website contract, idempotency keys and retry policy.

### Things that cannot be 1:1 (documented as limitations)
* **Album completion latency** is bound by function lifetime, not a process timer; if Vercel kills an invocation mid-sleep, the daily cron/next update finalizes the album (delay up to a day only in that rare failure case; the opportunistic sweep usually does it within seconds on the next incoming update).
* `edited_message`, inline queries, etc. were never handled by the original bot and stay unsupported.
* Webhook updates are acknowledged before processing; a function killed mid-processing loses that update (callbacks can simply be pressed again; publishing is protected by the `sending → failed` recovery + idempotency).

---

## 7. Implementation plan

1. Scaffold Next.js 16 (App Router) + strict TypeScript, Prisma 7, Zod 4, Vitest, ESLint.
2. Prisma schema + importer (`scripts/import-sqlite.ts`, preserves IDs, idempotent, never deletes).
3. Core libs: env, logger/redaction, Telegram client, website API client, media service.
4. DB repositories (atomic transitions), UI, post assembly.
5. Handlers (channel, albums, commands, callbacks, admin input, ID tools) + router with PTB-equivalent ordering.
6. Webhook route, health route, maintenance cron, webhook scripts.
7. Tests (auth, dedupe, commands, callbacks, admin permissions, media, website API, DB, albums, errors), lint, typecheck, production build.
8. Docs: `DEPLOYMENT.md`, `WEBHOOK_SETUP.md`, `.env.example`, `MIGRATION_REPORT.md`.
9. Keep the Python bot running until the webhook bot is verified (note: **polling and webhook cannot run at the same time for one token** – cut-over steps are in `DEPLOYMENT.md`).
