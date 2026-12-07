/** Post rules and UI constants (values identical to the Python bot). */
import type { BotCommand } from "./types";

export const MAX_TITLE_LEN = 200; // site: title.slice(0, 200)
export const MAX_TEXT_LEN = 20_000; // site: text.slice(0, 20000)
export const MAX_IMAGES = 10; // site: up to 10 images per request
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CATEGORY_PAGE_SIZE = 8;
export const LIST_PAGE_SIZE = 8;

export const NOT_ADMIN_TEXT = "Bu bot faqat administrator uchun.";
export const NO_RIGHTS_TEXT = "Sizda bu amalni bajarish huquqi yo'q!";

/** Registered with setMyCommands by scripts/set-webhook.ts. */
export const COMMANDS: BotCommand[] = [
  { command: "new", description: "Yangi post yaratish" },
  { command: "start", description: "Asosiy menyu" },
  { command: "pending", description: "Kutilayotgan postlar" },
  { command: "failed", description: "Xato bilan tugagan postlar" },
  { command: "stats", description: "Statistika" },
  { command: "id", description: "Telegram ID raqamini olish" },
  { command: "cancel", description: "Joriy jarayonni to'xtatish" },
  { command: "help", description: "Yordam" },
];
