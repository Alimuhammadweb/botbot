/** Wires real dependencies for the running application (route handlers use this). */
import { getConfig } from "@/lib/env";
import { createBot } from "@/lib/telegram";
import { createSiteClient } from "@/services/website-api";
import type { Deps } from "./deps";

let deps: Deps | undefined;

export function getDeps(): Deps {
  if (!deps) {
    const config = getConfig();
    deps = {
      config,
      // TELEGRAM_API_BASE is optional (self-hosted Bot API server / end-to-end tests); default: official API
      bot: createBot(config.botToken, { apiBase: process.env.TELEGRAM_API_BASE?.trim() || undefined }),
      site: createSiteClient(config),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    };
  }
  return deps;
}
