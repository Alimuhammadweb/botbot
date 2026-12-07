/**
 * Antikor.uz website client (port of bot/api.py).
 *
 *   POST {WEBSITE_API_URL}   multipart/form-data  -- publish a post (Idempotency-Key)
 *   GET  {CATEGORIES_URL}    JSON                  -- active categories
 *
 * - Authorization: Bearer <secret> on every request; the secret never reaches logs/messages.
 * - 307/308 redirects are followed manually and ONLY inside the same origin (multipart rebuilt).
 * - Transient failures (timeout, connection, 429, 5xx) are retried with the SAME Idempotency-Key, so a
 *   lost response can never create a duplicate article.
 */
import type { BotConfig } from "@/lib/env";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import type { PreparedImage } from "./media";

const MAX_REDIRECTS = 3;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const BACKOFF_SECONDS = [1, 3, 6, 10, 15];
const MAX_RETRY_AFTER = 15;

export class ApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly detail: string;
  constructor(message: string, opts: { status?: number; code?: string; retryable?: boolean; detail?: string } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.detail = opts.detail ?? "";
  }
}

export interface PublishResult {
  articleId: number;
  duplicate: boolean;
  status: string | null;
  published: boolean | null;
  images: number | null;
  title: string | null;
  url: string | null;
}

export class Category {
  constructor(
    readonly id: number,
    readonly key: string,
    readonly order: number = 0,
    readonly names: Record<string, unknown> = {},
    readonly slugs: Record<string, unknown> = {},
  ) {}
  name(lang = "uz"): string {
    return String(this.names[lang] || this.names.uz || this.key);
  }
}

export interface PublishParams {
  text: string;
  title: string;
  category: string;
  images: PreparedImage[];
  coverIndex: number;
  mediaGroupId: string | null;
  idempotencyKey: string;
  telegramUserId: number;
  /** Absolute epoch-ms after which no further attempt is started. */
  deadline?: number;
}

export interface SiteClient {
  fetchCategories(): Promise<Category[]>;
  publishPost(params: PublishParams): Promise<PublishResult>;
}

export interface SiteClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface SiteResponse {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

function toInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)) return Number(value);
  return null;
}

function origin(url: string): [string, string] {
  const u = new URL(url);
  return [u.protocol.replace(":", ""), u.host.toLowerCase()];
}

export function buildForm(p: Pick<PublishParams, "text" | "title" | "category" | "images" | "coverIndex" | "mediaGroupId">): FormData {
  const form = new FormData();
  form.append("text", p.text);
  form.append("title", p.title);
  form.append("category", p.category);
  if (p.mediaGroupId) form.append("media_group_id", p.mediaGroupId);
  if (p.images.length) form.append("cover_index", String(p.coverIndex));
  for (const image of p.images) {
    form.append("images", new Blob([image.data as BlobPart], { type: image.mime }), image.filename);
  }
  return form;
}

function httpError(res: SiteResponse, what: string): ApiError {
  const { status, json: body } = res;
  const code = isRec(body) && typeof body.error === "string" ? body.error : undefined;
  const server = isRec(body) ? redact(String(body.message || body.error || "").slice(0, 200)) : "";
  const detail = `HTTP ${status}: ${redact(res.text.slice(0, 300))}`;
  let text: string;

  if (status === 400) text = `Сўров нотўғри (400): ${server || "маълумот формати"}.`;
  else if (status === 401) {
    text = "API калити қабул қилинмади (401). Ботдаги API_SECRET сайтдаги BOT_API_SECRET билан бир хил бўлиши керак.";
    if (body === null) text += " (Жавоб JSON эмас: Vercel Deployment Protection ёқилган бўлиши мумкин.)";
  } else if (status === 403 && code === "forbidden") {
    text = "Сайт сизга нашр қилишга рухсат бермади (403): Telegram ID сайтдаги TELEGRAM_ADMIN_IDS рўйхатида йўқ.";
  } else if (status === 403) text = "API рухсат бермади (403). Сайт ҳимояси/firewall созламаларини текширинг.";
  else if (status === 404) text = `${what} манзили топилмади (404). .env даги API_URL / CATEGORIES_URL ни текширинг.`;
  else if (status === 409) text = `Конфликт (409): ${server || "сайт сўровни қабул қилмади"}.`;
  else if (status === 413) {
    text = "Сўров ҳажми жуда катта (413). Расмлар сонини ёки ҳажмини камайтиринг (🛠 Таҳрирлаш → расмни олиб ташлаш).";
  } else if (status === 422) {
    if (code === "unknown_category") text = "Танланган категория сайтда топилмади ёки фаол эмас. Бошқа категория танланг.";
    else if (code === "too_large") text = "Расм ҳажми сайт чегарасидан ошди.";
    else if (code === "unsupported_type" || code === "empty_file") text = "Расм формати сайтда қабул қилинмади (фақат JPEG, PNG, WebP).";
    else text = `Сайт маълумотни рад этди (422): ${server || "номаълум сабаб"}.`;
  } else if (status === 429) text = "Сайт сўровларни вақтинча чеклаяпти (429). Бироздан кейин қайта уриниб кўринг.";
  else if (status >= 500) text = `Сайтда ички хато (${status}). Бироздан кейин қайта уриниб кўринг.`;
  else text = `Кутилмаган жавоб (${status}).`;

  return new ApiError(text, { status, code, retryable: RETRY_STATUSES.has(status), detail });
}

export function createSiteClient(config: BotConfig, options: SiteClientOptions = {}): SiteClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const resolvedUrls = new Map<string, string>(); // remembers a same-origin 308 target

  async function sendOnce(
    method: string,
    url: string,
    makeInit: () => RequestInit,
    headers: Record<string, string>,
    query: Record<string, string> | undefined,
    timeoutMs: number,
  ): Promise<SiteResponse> {
    let current = resolvedUrls.get(url) ?? url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = new URL(current);
      for (const [k, v] of Object.entries(query ?? {})) target.searchParams.set(k, v);
      const res = await doFetch(target, {
        ...makeInit(),
        method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 307 || res.status === 308) {
        await res.body?.cancel();
        const location = res.headers.get("location");
        if (!location) throw new ApiError(`Сайт ${res.status} редирект қайтарди, лекин Location йўқ.`);
        const next = new URL(location, current).toString();
        const [oldScheme, oldHost] = origin(current);
        const [newScheme, newHost] = origin(next);
        if (newHost !== oldHost || (oldScheme === "https" && newScheme !== "https")) {
          throw new ApiError(
            "Сайт бошқа манзилга йўналтирди; хавфсизлик учун кузатилмади. .env даги API_URL ни янги манзилга ўзгартиринг.",
            { detail: `${current} -> ${next}` },
          );
        }
        resolvedUrls.set(url, next);
        current = next;
        continue;
      }
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        await res.body?.cancel();
        throw new ApiError(`Сайт ${res.status} редирект қайтарди. .env даги API_URL ни тўғри манзилга ўзгартиринг.`, {
          status: res.status,
        });
      }
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, headers: res.headers, text, json };
    }
    throw new ApiError("Жуда кўп редирект (API_URL ни текширинг).");
  }

  async function call(
    method: string,
    url: string,
    makeInit: () => RequestInit,
    extra: { headers?: Record<string, string>; query?: Record<string, string>; deadline?: number } = {},
  ): Promise<SiteResponse> {
    const attempts = config.api.maxAttempts;
    const headers = { Authorization: `Bearer ${config.botApiSecret}`, ...(extra.headers ?? {}) };

    for (let attempt = 1; attempt <= attempts; attempt++) {
      let delay = (BACKOFF_SECONDS[Math.min(attempt - 1, BACKOFF_SECONDS.length - 1)] as number) * 1000;
      const remaining = extra.deadline ? extra.deadline - now() : Infinity;
      const timeoutMs = Math.min(config.api.requestTimeoutMs, Math.max(remaining, 1000));
      let failure: ApiError;

      if (remaining < 3000 && attempt > 1) {
        throw new ApiError("Сайт вақтида жавоб бермади (timeout). Қайта юбориш хавфсиз: дубликат яратилмайди.", {
          code: "timeout",
          retryable: true,
          detail: "publish deadline reached",
        });
      }

      try {
        const res = await sendOnce(method, url, makeInit, headers, extra.query, timeoutMs);
        if (RETRY_STATUSES.has(res.status) && attempt < attempts) {
          if (res.status === 429) {
            const ra = Number(res.headers.get("retry-after"));
            if (Number.isFinite(ra) && ra >= 0) delay = Math.min(ra, MAX_RETRY_AFTER) * 1000;
          }
          logger.warn("api_retry", { method, status: res.status, attempt, delay });
          await sleep(delay);
          continue;
        }
        return res;
      } catch (error) {
        if (error instanceof ApiError) throw error; // redirects etc.: not transient
        const name = (error as Error)?.name;
        if (name === "TimeoutError" || name === "AbortError") {
          failure = new ApiError(
            "Сайт вақтида жавоб бермади (timeout). Қайта юбориш хавфсиз: дубликат яратилмайди.",
            { code: "timeout", retryable: true, detail: redact(error) },
          );
        } else {
          failure = new ApiError("Сайтга уланиб бўлмади (тармоқ хатоси).", {
            code: "connection",
            retryable: true,
            detail: redact(error),
          });
        }
      }
      logger.warn("api_retry", { method, code: failure.code, attempt, detail: redact(failure.detail) });
      if (attempt >= attempts) throw failure;
      await sleep(delay);
    }
    throw new Error("unreachable");
  }

  return {
    async fetchCategories() {
      const res = await call("GET", config.categoriesUrl, () => ({}), { query: { lang: "uz" } });
      if (res.status < 200 || res.status >= 300) throw httpError(res, "Kategoriyalar API");
      const body = res.json;
      const items = isRec(body) ? body.categories : undefined;
      if (!isRec(body) || body.ok !== true || !Array.isArray(items)) {
        throw new ApiError(
          "Сайт категориялар ўрнига кутилмаган жавоб қайтарди (CATEGORIES_URL тўғри эканини текширинг).",
          { status: res.status, detail: redact(res.text.slice(0, 200)) },
        );
      }
      const categories: Category[] = [];
      for (const item of items) {
        if (!isRec(item) || typeof item.key !== "string" || !item.key) continue;
        const id = toInt(item.id);
        if (id === null) continue;
        let names = isRec(item.names) ? item.names : {};
        if (!Object.keys(names).length && item.name) names = { uz: String(item.name) };
        const slugs = isRec(item.slugs) ? item.slugs : {};
        categories.push(new Category(id, item.key, toInt(item.order) ?? 0, names, slugs));
      }
      return categories;
    },

    async publishPost(p) {
      const res = await call("POST", config.websiteApiUrl, () => ({ body: buildForm(p) }), {
        headers: { "Idempotency-Key": p.idempotencyKey, "X-Telegram-User-Id": String(p.telegramUserId) },
        deadline: p.deadline,
      });
      const body = res.json;
      const articleId = isRec(body) ? toInt(body.articleId) : null;

      // 409 + articleId: the site already accepted this post -> success as a duplicate
      if (res.status === 409 && articleId !== null) {
        return { articleId, duplicate: true, status: "PUBLISHED", published: true, images: null, title: null, url: null };
      }
      if (res.status < 200 || res.status >= 300) throw httpError(res, "Post API");

      if (!isRec(body) || body.ok !== true || articleId === null) {
        throw new ApiError(
          "Сайт кутилган JSON жавобини қайтармади (API_URL тўғри эканини текширинг). Қайта юбориш хавфсиз: дубликат яратилмайди.",
          { status: res.status, retryable: true, detail: redact(res.text.slice(0, 200)) },
        );
      }
      const siteStatus = typeof body.status === "string" ? body.status : null;
      const published =
        typeof body.published === "boolean" ? body.published : siteStatus ? siteStatus === "PUBLISHED" : null;
      // Success only if the site CONFIRMS the article is really published
      if (siteStatus !== "PUBLISHED" || published !== true) {
        throw new ApiError(
          `Сайт постни сақлади, лекин нашр қилмади (ҳолат: ${siteStatus || "номаълум"}). Сайт созламаларини текширинг.`,
          { status: res.status, detail: redact(res.text.slice(0, 200)) },
        );
      }
      return {
        articleId,
        duplicate: Boolean(body.duplicate),
        status: siteStatus,
        published,
        images: typeof body.images === "number" ? body.images : null,
        title: typeof body.title === "string" ? body.title : null,
        url: typeof body.url === "string" && /^https?:\/\//.test(body.url) ? body.url : null,
      };
    },
  };
}
