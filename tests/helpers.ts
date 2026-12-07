import { loadConfig, type BotConfig } from "@/lib/env";
import { TelegramApiError } from "@/lib/telegram";
import { getPrisma } from "@/lib/prisma";
import type { Deps } from "@/bot/deps";
import type { Bot, BotCommand, EditMessageParams, InlineKeyboard, SendMessageParams, TgFile, TgUpdate, WebhookInfo } from "@/bot/types";
import { ApiError, Category, type PublishParams, type PublishResult, type SiteClient } from "@/services/website-api";

export const ADMIN = 1001;
export const ADMIN2 = 1002;
export const STRANGER = 5555;
export const CHANNEL = -1002392250915;

export const testConfig = (extra: Record<string, string | undefined> = {}): BotConfig => loadConfig({ ...process.env, ...extra });

// ---- fake Telegram ------------------------------------------------------------------------------

export interface Sent {
  chat_id: number;
  message_id: number;
  text: string;
  markup: InlineKeyboard | null;
  parse_mode?: string | null;
}

export class FakeBot implements Bot {
  messages: Sent[] = [];
  answers: { id: string; text: string | null; alert: boolean }[] = [];
  photos: { chat_id: number; photo: string; caption?: string }[] = [];
  groups: { chat_id: number; media: { media: string; caption?: string }[] }[] = [];
  files = new Map<string, { path: string; data: Uint8Array; reportedSize?: number }>();
  failSend = false;
  failEditWith: TelegramApiError | null = null;
  downloads: string[] = [];
  private nextId = 100;

  sendMessage = async (p: SendMessageParams) => {
    if (this.failSend) throw new TelegramApiError("sendMessage", 403, "Forbidden: bot was blocked");
    const message_id = this.nextId++;
    this.messages.push({ chat_id: p.chat_id, message_id, text: p.text, markup: p.reply_markup ?? null, parse_mode: p.parse_mode });
    return { message_id };
  };
  editMessageText = async (p: EditMessageParams) => {
    if (this.failEditWith) throw this.failEditWith;
    const m = this.messages.find((x) => x.chat_id === p.chat_id && x.message_id === p.message_id);
    if (!m) throw new TelegramApiError("editMessageText", 400, "Bad Request: message to edit not found");
    if (m.text === p.text && JSON.stringify(m.markup) === JSON.stringify(p.reply_markup ?? null)) {
      throw new TelegramApiError("editMessageText", 400, "Bad Request: message is not modified: specified new message content and reply markup are exactly the same");
    }
    m.text = p.text;
    m.markup = p.reply_markup ?? null;
    m.parse_mode = p.parse_mode;
  };
  answerCallbackQuery = async (id: string, text?: string | null, alert = false) => {
    this.answers.push({ id, text: text ?? null, alert });
  };
  sendPhoto = async (p: { chat_id: number; photo: string; caption?: string }) => void this.photos.push(p);
  sendMediaGroup = async (p: { chat_id: number; media: { type: "photo"; media: string; caption?: string }[] }) => void this.groups.push(p);
  getFile = async (fileId: string): Promise<TgFile> => {
    const f = this.files.get(fileId);
    if (!f) throw new TelegramApiError("getFile", 400, "Bad Request: invalid file_id");
    return { file_id: fileId, file_path: f.path, file_size: f.reportedSize ?? f.data.byteLength };
  };
  downloadFile = async (path: string, max: number) => {
    this.downloads.push(path);
    const f = [...this.files.values()].find((x) => x.path === path);
    if (!f) throw new TelegramApiError("downloadFile", 404, "HTTP 404");
    return f.data.byteLength > max ? null : f.data;
  };
  getMe = async () => ({ id: 777, username: "forjob_test_bot" });
  getChat = async () => ({});
  setMyCommands = async (_c: BotCommand[]) => undefined;
  setWebhook = async () => undefined;
  getWebhookInfo = async (): Promise<WebhookInfo> => ({ url: "", pending_update_count: 0 });
  deleteWebhook = async () => undefined;

  /** last message sent to a chat */
  last(chatId = ADMIN): Sent {
    const list = this.messages.filter((m) => m.chat_id === chatId);
    return list[list.length - 1] as Sent;
  }
  textsTo(chatId = ADMIN): string[] {
    return this.messages.filter((m) => m.chat_id === chatId).map((m) => m.text);
  }
  /** callback_data of every button on a message */
  buttons(m: Sent): string[] {
    return (m.markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
  }
  addPhoto(fileId: string, data: Uint8Array, reportedSize?: number) {
    this.files.set(fileId, { path: `photos/${fileId}.jpg`, data, reportedSize });
  }
}

// ---- fake website -------------------------------------------------------------------------------

export const CATEGORIES = [
  new Category(1, "news", 1, { uz: "Янгиликлар" }),
  new Category(2, "society", 2, { uz: "Жамият" }),
];

export class FakeSite implements SiteClient {
  categories: Category[] = CATEGORIES;
  categoriesError: ApiError | null = null;
  publishError: ApiError | null = null;
  publishDelay: Promise<void> | null = null;
  publishCalls: PublishParams[] = [];
  categoryFetches = 0;
  result: Partial<PublishResult> = {};
  private nextArticle = 900;

  fetchCategories = async () => {
    this.categoryFetches++;
    if (this.categoriesError) throw this.categoriesError;
    return this.categories;
  };
  publishPost = async (p: PublishParams): Promise<PublishResult> => {
    this.publishCalls.push(p);
    if (this.publishDelay) await this.publishDelay;
    if (this.publishError) throw this.publishError;
    return {
      articleId: this.nextArticle++, duplicate: false, status: "PUBLISHED", published: true,
      images: p.images.length, title: p.title, url: "https://site.test/uz/news/abc", ...this.result,
    };
  };
}

export function makeDeps(over: Partial<Deps> & { env?: Record<string, string | undefined> } = {}): Deps & { bot: FakeBot; site: FakeSite } {
  const bot = (over.bot as FakeBot) ?? new FakeBot();
  const site = (over.site as FakeSite) ?? new FakeSite();
  return { bot, site, config: over.config ?? testConfig(over.env), sleep: over.sleep ?? (async () => undefined) } as Deps & { bot: FakeBot; site: FakeSite };
}

// ---- update builders ----------------------------------------------------------------------------

let updateCounter = 1;
const user = (id: number) => ({ id, first_name: `User${id}`, is_bot: false });

export function textUpdate(text: string, from = ADMIN, extra: Record<string, unknown> = {}): TgUpdate {
  const entities = text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0]!.length }] : undefined;
  return {
    update_id: updateCounter++,
    message: { message_id: updateCounter + 1000, date: 1_700_000_000, chat: { id: from, type: "private" }, from: user(from), text, entities, ...extra },
  } as TgUpdate;
}

export function callbackUpdate(data: string, messageId: number, from = ADMIN, chatId = from): TgUpdate {
  return {
    update_id: updateCounter++,
    callback_query: { id: `q${updateCounter}`, from: user(from), message: { message_id: messageId, chat: { id: chatId, type: "private" } }, data },
  } as TgUpdate;
}

export function photoUpdate(fileUnique: string, from = ADMIN, extra: Record<string, unknown> = {}): TgUpdate {
  return {
    update_id: updateCounter++,
    message: {
      message_id: updateCounter + 2000, date: 1_700_000_000, chat: { id: from, type: "private" }, from: user(from),
      photo: [
        { file_id: `${fileUnique}_s`, file_unique_id: `${fileUnique}`, width: 90, height: 90, file_size: 1000 },
        { file_id: `${fileUnique}_l`, file_unique_id: `${fileUnique}`, width: 1280, height: 1280, file_size: 5000 },
      ],
      ...extra,
    },
  } as TgUpdate;
}

export function channelPost(over: Record<string, unknown> = {}, chatId = CHANNEL): TgUpdate {
  const id = (over.message_id as number) ?? updateCounter + 3000;
  return {
    update_id: updateCounter++,
    channel_post: { message_id: id, date: 1_700_000_000, chat: { id: chatId, type: "channel", title: "Antikor kanal" }, ...over },
  } as TgUpdate;
}

export const photoSizes = (u: string) => [
  { file_id: `${u}_s`, file_unique_id: u, width: 90, height: 90, file_size: 1000 },
  { file_id: `${u}_l`, file_unique_id: u, width: 1280, height: 1280, file_size: 5000 },
];

// ---- images + database ---------------------------------------------------------------------------

export const JPEG = (n = 2000) => {
  const b = new Uint8Array(n);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  return b;
};
export const PNG = (n = 100) => {
  const b = new Uint8Array(n);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
};

export async function resetDb(): Promise<void> {
  await getPrisma().$executeRawUnsafe(
    "TRUNCATE posts, admin_state, album_parts, processed_updates, kv_cache RESTART IDENTITY",
  );
}
