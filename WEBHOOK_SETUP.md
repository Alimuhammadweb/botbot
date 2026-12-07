# WEBHOOK_SETUP.md

## How the webhook works here
`POST /api/telegram/webhook`

1. **Authentication** — header `X-Telegram-Bot-Api-Secret-Token` must equal `TELEGRAM_WEBHOOK_SECRET` (constant-time compare). Anything else → `401`, nothing is read or stored. If the secret is not configured the endpoint fails closed (`500`).
2. **Validation** — body ≤ 1 MB, JSON, Zod-checked envelope. Malformed → `400` (never a crash).
3. **Idempotency** — `update_id` is inserted into `processed_updates` (primary key). A repeated delivery returns `200 {"duplicate":true}` and is not processed again; parallel duplicates are safe (atomic insert). If the database is down the endpoint answers `500`, so Telegram retries later (nothing had been processed).
4. **Fast acknowledgement** — `200` is returned immediately (~40 ms measured); the work runs in Next.js `after()` (Vercel `waitUntil`), with `maxDuration = 300`.
5. **Processing** — router with the same handler order as the Python bot; any error is caught, logged with secrets redacted, recorded in `processed_updates.status = failed`, and never shown to Telegram users.

Handled update types = `allowed_updates` = **`message`, `callback_query`, `channel_post`** (exactly what the Python bot used).
Not used by the original, so not handled: `edited_message`, inline queries, etc.

## Register the webhook
Set in `.env.local` (or the shell): `BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (same value as in Vercel), `TELEGRAM_WEBHOOK_URL=https://YOUR_DOMAIN.vercel.app/api/telegram/webhook`.

```bash
npm run webhook:set -- --yes                 # setWebhook (+secret_token, allowed_updates) + setMyCommands + getWebhookInfo
npm run webhook:set -- --yes --drop-pending  # additionally discards updates queued while no webhook was set
npm run webhook:info                         # url, pending_update_count, last_error_message, allowed_updates
npm run webhook:delete -- --yes              # explicit removal (add --drop-pending to discard the queue)
```

* The script **refuses to run without `--yes`**, because activating a webhook stops a polling bot that uses the same token.
* The webhook is registered by these scripts only — never from a request handler.
* `--drop-pending` is the only way updates are discarded.
* Health check after registering: `pending_update_count` should fall to 0 and `last_error_message` must be empty.

## Troubleshooting
| Symptom (`npm run webhook:info`) | Cause / fix |
|---|---|
| `last_error_message: Wrong response from the webhook: 401` | `TELEGRAM_WEBHOOK_SECRET` differs between Vercel and the script → set both to the same value, redeploy, run `webhook:set` again |
| `… 500` | missing/invalid env var in Vercel (log line `webhook_config_error` lists variable **names**), or database unreachable (`webhook_claim_failed`) |
| `… 404` / SSL errors | wrong `TELEGRAM_WEBHOOK_URL` (must end with `/api/telegram/webhook`, https) |
| `… 401` HTML page, big `pending_update_count` | Vercel Deployment Protection is blocking Telegram → use the production domain / disable protection |
| Python bot prints `Conflict` | it is still running with the same token → stop it |
| No reply from the bot, webhook OK | open Vercel logs: `update_handler_failed` / `update_processed … ok:false` |

## Manual test (replace values)
```bash
curl -i -X POST https://YOUR_DOMAIN.vercel.app/api/telegram/webhook \
  -H 'content-type: application/json' -H 'x-telegram-bot-api-secret-token: WRONG' -d '{"update_id":1}'
# → 401
```
