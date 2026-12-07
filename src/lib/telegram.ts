/**
 * Thin typed Telegram Bot API client on top of native fetch (no polling, no long-lived state).
 *
 * Retry policy (never blind):
 *  - HTTP 429 (Telegram did NOT process the request)  -> wait `retry_after` and retry, for every method;
 *  - network errors / 5xx -> retried ONLY for idempotent methods (getFile, answerCallbackQuery, ...),
 *    never for sendMessage / sendPhoto / sendMediaGroup (a retry could duplicate the message).
 */
import { logger } from "./logger";
import { redact } from "./redact";
import type {
  Bot,
  BotCommand,
  EditMessageParams,
  SendMessageParams,
  SentMessage,
  TgFile,
  WebhookInfo,
} from "@/bot/types";

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

/** Telegram answered with ok:false (or a non-2xx HTTP status). */
export class TelegramApiError extends TelegramError {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    // PTB strips these prefixes from error messages; keep the same texts.
    super(description.replace(/^(Error: |\[Error\]: |Bad Request: )/, ""));
    this.name = "TelegramApiError";
  }
  get isBadRequest(): boolean {
    return this.code === 400;
  }
  get isNotModified(): boolean {
    return /message is not modified/i.test(this.description);
  }
}

/** The request never produced a Telegram answer (timeout, DNS, connection reset, ...). */
export class TelegramNetworkError extends TelegramError {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(message);
    this.name = "TelegramNetworkError";
  }
}

export interface TelegramClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  apiBase?: string;
}

const IDEMPOTENT = new Set([
  "getMe",
  "getChat",
  "getFile",
  "answerCallbackQuery",
  "editMessageText",
  "setMyCommands",
  "setWebhook",
  "getWebhookInfo",
  "deleteWebhook",
]);

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createBot(token: string, options: TelegramClientOptions = {}): Bot {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const base = options.apiBase ?? "https://api.telegram.org";
  const maxAttempts = 3;

  async function call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const idempotent = IDEMPOTENT.has(method);
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let text: string;
      try {
        response = await doFetch(`${base}/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await response.text();
      } catch (error) {
        if (idempotent && attempt < maxAttempts) {
          await sleep(500 * attempt);
          continue;
        }
        throw new TelegramNetworkError(method, redact(error));
      }

      let body: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } } | null = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (response.ok && body?.ok) return body.result as T;

      const code = body?.error_code ?? response.status;
      const description = redact(body?.description ?? `HTTP ${response.status}`);
      const retryAfter = body?.parameters?.retry_after;

      if (code === 429 && attempt < maxAttempts && (retryAfter ?? 1) <= 10) {
        logger.warn("telegram_rate_limited", { method, retryAfter });
        await sleep(((retryAfter ?? 1) + 0.2) * 1000);
        continue;
      }
      if (code >= 500 && idempotent && attempt < maxAttempts) {
        await sleep(500 * attempt);
        continue;
      }
      throw new TelegramApiError(method, code, description, retryAfter);
    }
  }

  return {
    sendMessage: (p: SendMessageParams) => call<SentMessage>("sendMessage", clean(p)),
    async editMessageText(p: EditMessageParams) {
      await call("editMessageText", clean(p));
    },
    async answerCallbackQuery(id, text, showAlert) {
      await call("answerCallbackQuery", clean({ callback_query_id: id, text: text ?? undefined, show_alert: showAlert || undefined }));
    },
    async sendPhoto(p) {
      await call("sendPhoto", clean(p));
    },
    async sendMediaGroup(p) {
      await call("sendMediaGroup", clean(p));
    },
    getFile: (fileId) => call<TgFile>("getFile", { file_id: fileId }),
    async downloadFile(filePath, maxBytes) {
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await doFetch(`${base}/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(timeoutMs * 2) });
          if (!response.ok) {
            if (response.status >= 500 && attempt < maxAttempts) {
              await sleep(500 * attempt);
              continue;
            }
            throw new TelegramApiError("downloadFile", response.status, `HTTP ${response.status}`);
          }
          const declared = Number(response.headers.get("content-length") ?? 0);
          if (declared > maxBytes) {
            await response.body?.cancel();
            return null;
          }
          const data = new Uint8Array(await response.arrayBuffer());
          return data.byteLength > maxBytes ? null : data;
        } catch (error) {
          if (error instanceof TelegramError) throw error;
          if (attempt < maxAttempts) {
            await sleep(500 * attempt);
            continue;
          }
          throw new TelegramNetworkError("downloadFile", redact(error));
        }
      }
    },
    getMe: () => call("getMe"),
    getChat: (chatId) => call("getChat", { chat_id: chatId }),
    async setMyCommands(commands: BotCommand[]) {
      await call("setMyCommands", { commands });
    },
    async setWebhook(p) {
      await call("setWebhook", clean(p));
    },
    getWebhookInfo: () => call<WebhookInfo>("getWebhookInfo"),
    async deleteWebhook(dropPending) {
      await call("deleteWebhook", { drop_pending_updates: Boolean(dropPending) });
    },
  };
}

/** Drops undefined/null values so Telegram never receives explicit nulls. */
function clean<T extends object>(params: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
}
