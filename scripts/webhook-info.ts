/** Shows the current webhook status (read-only). */
import { fail } from "./_common";
import { createBot } from "@/lib/telegram";
import { redact } from "@/lib/redact";

async function main() {
  const token = process.env.BOT_TOKEN?.trim();
  if (!token) fail("BOT_TOKEN is not set");
  const bot = createBot(token);
  const me = await bot.getMe();
  const info = await bot.getWebhookInfo();
  console.log(`Bot: @${me.username ?? me.id}`);
  console.log(`  url:               ${info.url || "(none — polling mode)"}`);
  console.log(`  pending updates:   ${info.pending_update_count}`);
  console.log(`  max connections:   ${info.max_connections ?? "default"}`);
  console.log(`  allowed_updates:   ${(info.allowed_updates ?? []).join(", ") || "(all)"}`);
  console.log(`  ip address:        ${info.ip_address ?? "-"}`);
  if (info.last_error_date) {
    console.log(`  last error:        ${new Date(info.last_error_date * 1000).toISOString()}  ${info.last_error_message}`);
  } else {
    console.log("  last error:        none");
  }
  const expected = process.env.TELEGRAM_WEBHOOK_URL?.trim().replace(/\/$/, "");
  if (expected && info.url !== expected) console.log(`  ⚠ differs from TELEGRAM_WEBHOOK_URL (${expected})`);
}

main().catch((error) => fail(redact(error)));
