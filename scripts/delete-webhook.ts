/** Deletes the webhook (explicit operation: needs --yes). Use it to go back to polling. */
import { fail, flag } from "./_common";
import { createBot } from "@/lib/telegram";
import { redact } from "@/lib/redact";

async function main() {
  const token = process.env.BOT_TOKEN?.trim();
  if (!token) fail("BOT_TOKEN is not set");
  if (!flag("yes")) fail("Refusing without --yes. Re-run: npm run webhook:delete -- --yes [--drop-pending]");
  await createBot(token).deleteWebhook(flag("drop-pending"));
  console.log("✔ Webhook deleted" + (flag("drop-pending") ? " (pending updates dropped)" : ""));
}

main().catch((error) => fail(redact(error)));
