# Antikor Telegram bot — Next.js + TypeScript (webhook edition)

Migration of the Python long-polling bot (`legacy-python-reference/`, untouched) to Next.js 16 (App Router) + strict TypeScript,
PostgreSQL (Prisma 7) and Telegram **webhooks**, deployable to Vercel Hobby.

| Document | Content |
|---|---|
| [MIGRATION_AUDIT.md](MIGRATION_AUDIT.md) | audit of the Python bot, feature inventory, compatibility problems |
| [MIGRATION_REPORT.md](MIGRATION_REPORT.md) | what was migrated, how it was verified, limitations |
| [DEPLOYMENT.md](DEPLOYMENT.md) | step-by-step Vercel + database + data import + cut-over |
| [WEBHOOK_SETUP.md](WEBHOOK_SETUP.md) | webhook registration, verification, rollback |

## Layout

```
app/api/telegram/webhook/route.ts   POST webhook (secret check → dedupe → 200 → work in after())
app/api/cron/maintenance/route.ts   daily safety net (Vercel Cron)
app/api/health/route.ts             liveness + DB ping
src/bot/handlers/                   commands, callbacks, channel posts, admin input, ID tools, router
src/bot/db/                         Prisma repositories (atomic transitions, albums, idempotency)
src/bot/services/                   albums (no in-memory timers), ingest, publisher, categories, maintenance
src/services/                       website-api.ts (multipart client), media.ts (photo handling)
src/lib/                            env (Zod), telegram client, logger, redaction, prisma singleton
prisma/                             schema + SQL migration
scripts/                            set-webhook, webhook-info, delete-webhook, import-sqlite
tests/                              180+ Vitest tests (real PostgreSQL, real sockets for the website client)
```

## Local development

```bash
cp .env.example .env.local        # fill in values (use a TEST bot token)
npm install                       # also runs `prisma generate`
npm run db:migrate:deploy         # applies prisma/migrations to DATABASE_URL (or DIRECT_URL)
npm run check                     # typecheck + lint + tests + production build
```

Tests need a PostgreSQL database with the migration applied; they use
`DATABASE_URL` (default `postgresql://forjob:forjob@localhost:5432/forjob_test`) and **truncate its tables** — never point it at real data.

```bash
createdb forjob_test && psql forjob_test -f prisma/migrations/20261207000000_init/migration.sql
npm test
```

## Scripts

| Command | What it does |
|---|---|
| `npm run webhook:set -- --yes [--drop-pending]` | registers the webhook + bot commands |
| `npm run webhook:info` | shows webhook status / last error |
| `npm run webhook:delete -- --yes` | removes the webhook (back to polling) |
| `npm run db:import-sqlite -- ./bot_data.sqlite3 [--dry-run] [--upsert]` | imports the Python bot's data |
