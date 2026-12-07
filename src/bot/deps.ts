/** Everything handlers need from the outside world — injected so tests can fake Telegram and the site. */
import type { BotConfig } from "@/lib/env";
import type { SiteClient } from "@/services/website-api";
import type { Bot } from "./types";

export interface Deps {
  bot: Bot;
  site: SiteClient;
  config: BotConfig;
  sleep: (ms: number) => Promise<void>;
}
