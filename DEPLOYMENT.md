# DEPLOYMENT.md — Vercel (Hobby) + PostgreSQL

> Golden rule: **do not touch the running Python bot until the new one is verified.**
> One bot token can use *either* polling *or* a webhook, never both. So first verify with a **separate test bot**, then cut over.

## 0. What you need
* GitHub repo with this project (the `.env`, `*.sqlite3*` files are git-ignored — keep it that way).
* A free PostgreSQL: **Neon** or **Supabase** (both have free plans; no paid service is required).
* Vercel account (Hobby is enough: functions up to 300 s with Fluid Compute, one cron run per day).
* `@BotFather`: a second, throw-away bot for the test phase (`/newbot`).

## 1. Create the database
1. Create a project/database in Neon (or Supabase).
2. Copy two connection strings:
   * **pooled** → `DATABASE_URL` (runtime, many short serverless connections)
   * **direct** → `DIRECT_URL` (migrations / import)
3. Apply the schema from your computer (needs Node 20.19+):
   ```bash
   cp .env.example .env.local   # fill DATABASE_URL and DIRECT_URL
   npm install
   npm run db:migrate:deploy
   ```
   This applies `prisma/migrations/20261207000000_init` (tables `posts`, `admin_state`, `album_parts`, `processed_updates`, `kv_cache`).

## 2. Import the existing data (nothing is deleted)
```bash
# Copy bot_data.sqlite3 *together with* bot_data.sqlite3-wal / -shm (they hold the newest writes),
# or checkpoint first:  sqlite3 bot_data.sqlite3 "PRAGMA wal_checkpoint(TRUNCATE);"
npm run db:import-sqlite -- ./bot_data.sqlite3 --dry-run   # preview
npm run db:import-sqlite -- ./bot_data.sqlite3             # insert missing rows (repeatable)
```
Post IDs are preserved (old inline buttons keep working). The tool prints SQLite vs PostgreSQL counts per status — they must match.
Tested on a copy of your database: 21 posts (sent 8, cancelled 11, failed 1, pending 1), every column compared.

## 3. Create the Vercel project
1. *Add New → Project →* import the repo. Framework: **Next.js** (auto-detected). Build command: default (`npm run build`, which runs `prisma generate`).
2. *Settings → Functions:* keep **Fluid Compute** enabled (default for new projects) — it allows the 300 s `maxDuration` used by the webhook. (Without it the Hobby limit is much lower and album/publish work could be cut off.)
3. *Settings → Environment Variables* (Production; add Preview only if you want preview deployments to work):

| Variable | Value |
|---|---|
| `BOT_TOKEN` | token of the bot (test bot first!) |
| `TELEGRAM_WEBHOOK_SECRET` | `openssl rand -hex 32` |
| `DATABASE_URL` | pooled connection string |
| `WEBSITE_API_URL` | same as the old `API_URL` |
| `BOT_API_SECRET` | same as the old `API_SECRET` |
| `ADMIN_IDS` | same as the old `ADMIN_ID` |
| `CRON_SECRET` | `openssl rand -hex 24` |
| `SOURCE_CHANNEL_ID` | optional, same as before |

   Values from your old `.env` can be pasted as they are (old names `API_URL`, `API_SECRET`, `ADMIN_ID` are accepted too).
4. Deploy. Check `https://YOUR_DOMAIN.vercel.app/api/health` → `{"ok":true,"db":true,…}`.
5. **Deployment Protection:** Telegram must reach `/api/telegram/webhook` without a Vercel login. Use the *production* domain (Hobby production deployments are public by default) or disable "Vercel Authentication" for the environment you register.

## 4. Verify with the TEST bot
1. Set `BOT_TOKEN` (test bot) in Vercel, put the test bot's webhook URL into local `.env.local` (`TELEGRAM_WEBHOOK_URL`) and run:
   ```bash
   npm run webhook:set -- --yes
   npm run webhook:info
   ```
2. In Telegram: `/start`, `/new` … go through a whole post. **Careful:** pressing 🚀 publishes to the REAL website (`WEBSITE_API_URL`). Use a staging site/secret, or stop before 🚀 / only `❌ Bekor qilish`.
3. Add the test bot as admin of a test channel (or the real one without `SOURCE_CHANNEL_ID`) and post text, a photo and an album. Check the admin notification, previews, categories, edit/cover/remove, and a publish on staging.
4. Check Vercel → *Logs*: lines are JSON (`update_processed`, `post_sent`, …) and never contain tokens.

## 5. Production cut-over (short downtime, ~2 minutes)
1. Switch Vercel `BOT_TOKEN` to the **production** token and redeploy (or add it for Production only).
2. **Stop the Python bot** (otherwise it fails with `409 Conflict` as soon as the webhook is set).
3. Take the final SQLite copy and refresh PostgreSQL from it:
   ```bash
   npm run db:import-sqlite -- ./bot_data.sqlite3 --upsert
   ```
4. Put the production values into `.env.local` (`BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_WEBHOOK_URL`) and run:
   ```bash
   npm run webhook:set -- --yes          # add --drop-pending only if you want to discard queued updates
   npm run webhook:info
   ```
5. Send `/start` and `/stats` to the bot; post in the channel; publish one real post.

### Rollback (any time)
```bash
npm run webhook:delete -- --yes     # removes the webhook
# then start the Python bot again — its SQLite file was never modified
```
Posts created meanwhile exist only in PostgreSQL; if you roll back after publishing, copy them over manually (they are in the site as well).

## 6. Operations
* **Logs:** Vercel → Logs (JSON lines; filter by `event`: `webhook_unauthorized`, `update_handler_failed`, `publish_failed`, `api_retry`, `albums_recovered`, …).
* **Daily cron** `/api/cron/maintenance` (03:17 UTC, `vercel.json`) + the same sweep after incoming updates (at most once a minute): finalizes stuck albums, moves posts stuck in `sending` for > 6 min to `failed` (retry is safe — Idempotency-Key), re-sends notifications the admin never received, purges `processed_updates` older than 14 days.
* **Secret rotation:** change the variable in Vercel, redeploy; for `TELEGRAM_WEBHOOK_SECRET` also run `npm run webhook:set -- --yes`.
* **Adding an admin:** the new person sends `/id` to the bot (or forward their message to the bot); add the number to `ADMIN_IDS`, redeploy.

## 7. Limits to keep in mind (Hobby)
* Function duration ≤ 300 s (webhook acknowledges in ~40 ms; processing continues afterwards, publish is capped at 270 s by `PUBLISH_DEADLINE_SECONDS`).
* Cron: once a day (not a reliability dependency — the opportunistic sweep does the real work).
* The *website* (also on Vercel) accepts ≤ 4.5 MB per request; the bot keeps total images ≤ `MAX_REQUEST_BYTES` (4.2 MB) exactly as before.
