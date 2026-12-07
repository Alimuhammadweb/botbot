/**
 * Registers the Telegram webhook (run ONCE per deployment/URL change — never per request).
 *
 *   npm run webhook:set -- --yes                 register
 *   npm run webhook:set -- --yes --drop-pending  also discard updates queued while no webhook was set
 *
 * WARNING: a bot token can use EITHER getUpdates polling OR a webhook. Setting the webhook makes the
 * old Python polling bot (same token) fail with 409 Conflict. That is why --yes is mandatory.
 */
import { fail, flag } from "./_common";
import { COMMANDS } from "@/bot/constants";
import { ALLOWED_UPDATES } from "@/bot/types";
import { EnvError, loadWebhookScriptEnv } from "@/lib/env";
import { createBot } from "@/lib/telegram";
import { redact } from "@/lib/redact";

async function main() {
  let env;
  try {
    env = loadWebhookScriptEnv();
  } catch (error) {
    fail(error instanceof EnvError ? error.message : redact(error));
  }
  if (!flag("yes")) {
    fail(
      "Refusing to continue without --yes.\n  This switches the bot token from polling to webhook; a running Python bot with the same token will stop working.\n  Re-run with: npm run webhook:set -- --yes   (add --drop-pending to discard queued updates)",
    );
  }

  const bot = createBot(env.BOT_TOKEN);
  const me = await bot.getMe();
  console.log(`Bot: @${me.username ?? me.id}`);

  const url = env.TELEGRAM_WEBHOOK_URL.replace(/\/$/, "");
  await bot.setWebhook({
    url,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ALLOWED_UPDATES,
    drop_pending_updates: flag("drop-pending"),
  });
  await bot.setMyCommands(COMMANDS);

  const info = await bot.getWebhookInfo();
  console.log("✔ Webhook registered");
  console.log(`  url:                ${info.url}`);
  console.log(`  allowed_updates:    ${(info.allowed_updates ?? []).join(", ") || "(all)"}`);
  console.log(`  pending updates:    ${info.pending_update_count}`);
  console.log(`  last error:         ${info.last_error_message ?? "none"}`);
  if (info.url !== url) fail("Telegram reports a different URL than requested — check TELEGRAM_WEBHOOK_URL.");
}

main().catch((error) => fail(redact(error)));
