# MIGRATION_REPORT.md

**Legend** — `VERIFIED` = exercised by automated tests or a local end-to-end run in this migration (evidence given).
`NOT VERIFIED LIVE` = implemented and tested against fakes/local servers, but it needs your real credentials/accounts, so it could not be run here.

## Check results (final run)

| Check | Result |
|---|---|
| `tsc --noEmit` (strict, `noUncheckedIndexedAccess`) | 0 errors |
| `eslint .` (eslint-config-next, core-web-vitals + typescript) | 0 problems |
| `vitest run` | **185 / 185 passed**, 12 files (real PostgreSQL 16 + real local HTTP sockets) |
| `next build` (Next 16.5.0, Turbopack) | success; routes: `/api/telegram/webhook`, `/api/cron/maintenance`, `/api/health`; builds **without** `DATABASE_URL` |
| Local E2E: `next start` + mock Telegram server + PostgreSQL | health 200; no/wrong secret 401; GET 405; bad JSON 400; valid update **200 in 36 ms**; reply sent after response; duplicate update skipped; cron 401/200; server log contained **0** secrets |
| String parity Python ↔ TypeScript | 300 user-facing string literals compared by AST; 0 real differences |
| Data import (copy of your SQLite, 21 posts) | all columns compared one by one: 0 problems; sequence continues at 22; re-run inserts 0 (idempotent) |

## Feature table

| Feature | Original Python | New TypeScript | Status |
|---|---|---|---|
| `/start` `/new` `/help` `/pending` `/failed` `/stats` `/cancel` `/id` | PTB CommandHandlers, admin checks, `@botname` rule | `handlers/commands.ts` + router with PTB-equivalent matching | **VERIFIED** (`commands.test.ts`, 18 tests: admin vs non-admin replies, silent commands, `/cmd@other_bot`, unknown commands) |
| Menu / list / legacy / post callbacks (`m:`, `lp:`, `approve/reject`, 23 post actions) | `CallbackQueryHandler`s, same `callback_data` | `handlers/callbacks.ts`, identical formats and regex | **VERIFIED** (`flows.test.ts`, 36 tests incl. malformed data, unknown post, missing message, stale buttons) |
| Atomic state machine & ownership | SQLite compare-and-set | PostgreSQL `UPDATE … WHERE status IN (…)` | **VERIFIED** (16 DB tests; parallel double-click publishes once; second admin refused) |
| Admin permissions | `ADMIN_ID` list on every update | `ADMIN_IDS` (alias `ADMIN_ID`) on every update/callback | **VERIFIED** (strangers refused on every callback family, silent on commands/text/photos) |
| `/new` flow (title → text → category → images → preview → publish) | `admin_state` + text/photo handlers | same, state in PostgreSQL, album-reply collapse via atomic claim | **VERIFIED** (single + parallel 3-photo album → one reply, 10-image cap, duplicates, validation texts) |
| Editing: title/text/cover/remove/reset | edit menu | same | **VERIFIED** |
| Channel posts (text, photo, caption, large text, source filter, unsupported media) | `channel_post_handler` | `handlers/channel.ts` + `services/ingest.ts` | **VERIFIED** (large 2 000-char text kept whole; 8 unsupported kinds reported; video+caption keeps text) |
| Albums / media groups (ordering, de-dup, captions, late parts, cover) | in-memory `asyncio` timers | DB-persisted parts + `after()` quiet-wait using PostgreSQL clock + idempotent finalize + sweep | **VERIFIED** (parallel/out-of-order/staggered parts → 1 post, 1 notification; racing finalizers; late-part merge/warn; max-wait; abandoned-group sweep) |
| Photo handling (magic bytes, ≤5 MB, ≤10, request budget, size step-down) | `media.py` | `services/media.ts` (no disk cache) | **VERIFIED** (`media.test.ts`) |
| Website API: multipart, Bearer, Idempotency-Key, `X-Telegram-User-Id` | `api.py` (httpx) | `services/website-api.ts` (fetch/FormData) | **VERIFIED** over real sockets (field names/order, filenames, MIME, binary bytes, Cyrillic, 19 k-char text) |
| Website API: retries, 429 `Retry-After`, 307/308 same-origin only, error mapping, success rules, 409 duplicate | same | same, plus publish deadline | **VERIFIED** (25 + 5 tests; secret never in errors — a real leak was found by a test and fixed) |
| Categories (fetch, cache, pagination, refresh, fresh check on pick) | in-memory TTL cache | shared PostgreSQL cache | **VERIFIED** |
| Failure handling & retry (`failed` → 🔁 → same key) | `publisher.py` | `services/publisher.ts` | **VERIFIED** (site error, bad image, Telegram outage, unexpected exception, DB blip after site success) |
| Recovery on startup (`recover_stuck`, `announce_unsent`, album recovery) | run at boot | `runMaintenance` (opportunistic, throttled, + daily cron) | **VERIFIED** (stuck `sending` → `failed` only when old; unannounced posts re-sent; step failures isolated) |
| Database (SQLite → PostgreSQL, Prisma 7 + pg adapter, singleton, pooled) | `db.py` | `prisma/schema.prisma`, repositories | **VERIFIED** locally on PostgreSQL 16 (BigInt ids, JSONB, timestamptz, unique/idempotency, row-locked image lists) |
| Data import | – | `scripts/import-sqlite.ts` | **VERIFIED** on a copy of your real DB (21 posts) and by 5 tests (ids preserved, idempotent, `--upsert`, no deletions, sequences) |
| Webhook endpoint (secret check, validation, dedupe, fast 200, `after`) | n/a (polling) | `app/api/telegram/webhook/route.ts` | **VERIFIED** (13 route tests + local E2E against a real `next start`) |
| Webhook registration scripts | `start_polling` | `scripts/set-webhook.ts`, `webhook-info.ts`, `delete-webhook.ts` (`--yes` guard) | **NOT VERIFIED LIVE** — type-checked and argument-validated; they call the real Telegram API, which needs your bot token |
| Real Telegram API behaviour (actual `sendMediaGroup`, `getFile`, message edits) | PTB | `src/lib/telegram.ts` | **NOT VERIFIED LIVE** — client verified against mock servers/fakes (retry rules, errors, size cap); the sandbox cannot reach `api.telegram.org` |
| Real website publish | live site | same contract | **NOT VERIFIED LIVE** — wire format verified against a local server, not against antikor.uz (needs your secret/site) |
| Vercel deployment (Hobby, Fluid Compute, cron) | n/a | `vercel.json` (cron only), `maxDuration = 300` | **NOT VERIFIED LIVE** — build verified; limits checked in Vercel docs; deploy requires your account |

## Remaining limitations / things to know

1. **Not yet exercised live:** the four `NOT VERIFIED LIVE` rows. Follow `DEPLOYMENT.md` §4 (test bot) before cut-over.
2. **Prisma migration SQL was written by hand** (Prisma's schema engine could not be downloaded in the build sandbox). It follows Prisma's naming/type conventions and was applied to PostgreSQL 16 and exercised by all tests, but please confirm there is no drift once on your machine: `npx prisma migrate dev --create-only` against an empty scratch database should create nothing new.
3. **Polling and webhook cannot coexist for one token.** The Python bot must be stopped at cut-over (the script refuses to run without `--yes` for this reason). The original source and SQLite file are untouched, so rollback is `webhook:delete` + restart Python.
4. **Acknowledge-then-process:** the webhook returns 200 before work finishes (required by the "respond promptly" rule). If Vercel killed a function mid-processing, that single update is not retried by Telegram. Mitigations: callbacks can be pressed again; a publish interrupted in `sending` is moved to `failed` by maintenance and retried safely through the Idempotency-Key; interrupted album collection is finished by the sweep.
5. **Hobby cron = once a day.** It is only a safety net; the same sweep runs after incoming updates (≤ once a minute).
6. **No disk media cache** (ephemeral filesystem): photos are downloaded from Telegram when publishing.
7. **Album notification delay** is ≈ `ALBUM_QUIET_SECONDS` (2.5 s) after the last photo, same as before.
8. **Dev-tooling advisory:** `npm audit` reports 3 "high" items, all via `prisma` CLI → `@prisma/config` → `effect` (ReDoS in a schema regex). They are not part of the runtime bundle; the suggested "fix" is a downgrade to Prisma 6.12, which I did not apply. Prisma 7.10.1 was chosen because the newest `prisma` tag is a release candidate.
9. **Version choices:** TypeScript 6.0.3 and ESLint 9.39 (not the newest majors) because `eslint-config-next@16.5` declares compatibility only with those; Next 16.5.0, React 19.3.1, Zod 4.6.7, Vitest 5.1.2.
10. **Env names:** new names are used (`WEBSITE_API_URL`, `BOT_API_SECRET`, `ADMIN_IDS`) and the old ones (`API_URL`, `API_SECRET`, `ADMIN_ID`) are accepted, so your old values can be pasted unchanged. `DB_PATH` and `MEDIA_CACHE_DIR` no longer exist. The `.env` file in your archive was never opened.
11. **Intentional tiny changes:** log lines are JSON instead of `key=value`; the "album reply collapse" is now an atomic database claim (was process memory); `API_READ_TIMEOUT`/`API_WRITE_TIMEOUT` are accepted but one per-request timeout (`API_REQUEST_TIMEOUT_SECONDS`, 50 s) is used because `fetch` has no separate read/write timeouts.
