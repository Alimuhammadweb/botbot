/** Assembling posts from Telegram messages + helpers on stored post records (port of bot/posts.py). */
import { MAX_IMAGES, MAX_TITLE_LEN } from "./constants";
import type { PostRecord } from "./db/types";
import type { TgMessage } from "./types";
import { buildMedia, imageEntry, imagesOf, type ImageEntry } from "@/services/media";

/** Media kinds that are NOT sent as images (detected only to explain why they are ignored). */
export const UNSUPPORTED_MEDIA = [
  "video", "animation", "audio", "voice", "video_note", "document", "sticker", "poll", "contact",
  "location", "venue", "dice", "game", "story", "paid_media",
] as const;

const UNSUPPORTED_UZ: Record<string, string> = {
  video: "video", animation: "GIF/animatsiya", audio: "audio", voice: "ovozli xabar",
  video_note: "video xabar", document: "hujjat/fayl", sticker: "stiker", poll: "so'rovnoma",
  contact: "kontakt", location: "joylashuv", venue: "joy", dice: "dice", game: "o'yin",
  story: "hikoya", paid_media: "pullik media",
};

export const unsupportedLabel = (kind: string): string => UNSUPPORTED_UZ[kind] ?? kind;

export interface Part {
  messageId: number;
  text: string;
  image: ImageEntry | null;
  unsupported: string | null;
  sourceTitle: string | null;
  /** ISO-8601 UTC */
  msgDate: string | null;
}

const isoSeconds = (unix: number) => new Date(unix * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00");

export function parseMessage(msg: TgMessage): Part {
  const text = (msg.text || msg.caption || "").trim();
  const image = msg.photo && msg.photo.length ? imageEntry(msg.photo, msg.message_id) : null;
  let unsupported: string | null = null;
  if (image === null) {
    for (const name of UNSUPPORTED_MEDIA) {
      if (msg[name]) {
        unsupported = name;
        break;
      }
    }
  }
  const chat = msg.chat;
  const sourceTitle = chat.title || (chat.username ? `@${chat.username}` : String(chat.id));
  return {
    messageId: msg.message_id,
    text,
    image,
    unsupported,
    sourceTitle,
    msgDate: msg.date ? isoSeconds(msg.date) : null,
  };
}

/** First line -> title (<=200), the rest -> content. No text -> empty content. */
export function splitPostText(raw: string, messageId: number): [string, string] {
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return [`Telegram пост ${messageId}`.slice(0, MAX_TITLE_LEN), ""];

  const lines = text.split("\n");
  const first = (lines[0] as string).trim();
  const rest = lines.slice(1).join("\n").trim();

  if (first.length < 3) return [`Telegram пост ${messageId}`.slice(0, MAX_TITLE_LEN), text];
  // The title is shortened but the content stays complete (nothing is silently lost)
  if (first.length > MAX_TITLE_LEN) return [first.slice(0, MAX_TITLE_LEN - 1).trimEnd() + "…", text];
  return [first, rest || first];
}

export interface Assembled {
  externalId: string;
  idempotencyKey: string;
  chatId: number;
  messageId: number;
  mediaGroupId: string | null;
  title: string;
  content: string;
  images: ImageEntry[];
  notes: string[];
  unsupported: string[];
  sourceTitle: string | null;
  sourceDate: string | null;
  media: ReturnType<typeof buildMedia>;
}

/** One message or all parts of an album -> one post (or null when there is neither text nor image). */
export function assemble(chatId: number, mediaGroupId: string | null, parts: Part[]): Assembled | null {
  const sorted = [...parts].sort((a, b) => a.messageId - b.messageId);
  const firstId = (sorted[0] as Part).messageId;

  const texts: string[] = [];
  for (const p of sorted) if (p.text && !texts.includes(p.text)) texts.push(p.text);
  const fullText = texts.join("\n\n");

  let images: ImageEntry[] = [];
  const seen = new Set<string>();
  for (const p of sorted) {
    const id = p.image?.file_unique_id;
    if (p.image && id && !seen.has(id)) {
      seen.add(id);
      images.push(p.image);
    }
  }

  const notes: string[] = [];
  const unsupported = [...new Set(sorted.map((p) => p.unsupported).filter((k): k is string => Boolean(k)))].sort();
  if (unsupported.length) {
    notes.push(
      `⚠️ Qo'llab-quvvatlanmaydigan media (${unsupported.map(unsupportedLabel).join(", ")}) e'tiborsiz qoldirildi: ` +
        "saytga faqat matn va rasmlar (JPEG, PNG, WebP) yuboriladi.",
    );
  }
  if (images.length > MAX_IMAGES) {
    notes.push(`⚠️ Albomda ${images.length} ta rasm bor; saytga faqat dastlabki ${MAX_IMAGES} tasi yuboriladi.`);
    images = images.slice(0, MAX_IMAGES);
  }

  if (!fullText && !images.length) return null;

  const [title, content] = splitPostText(fullText, firstId);
  const externalId = mediaGroupId ? `${chatId}:mg:${mediaGroupId}` : `${chatId}:${firstId}`;
  const dates = sorted.map((p) => p.msgDate).filter((d): d is string => Boolean(d)).sort();
  return {
    externalId,
    idempotencyKey: `tg:${externalId}`,
    chatId,
    messageId: firstId,
    mediaGroupId,
    title,
    content,
    images,
    notes,
    unsupported,
    sourceTitle: sorted.find((p) => p.sourceTitle)?.sourceTitle ?? null,
    sourceDate: dates[0] ?? null,
    media: buildMedia(images),
  };
}

// ---- helpers on stored post records -----------------------------------------------------------

export const effectiveTitle = (post: PostRecord): string => (post.editedTitle || post.title || "").trim();

export const effectiveText = (post: PostRecord): string =>
  (post.editedContent !== null && post.editedContent !== undefined ? post.editedContent : post.content || "").trim();

export const allImages = (post: PostRecord): ImageEntry[] => imagesOf(post.media);

export function excludedIndexes(post: PostRecord): Set<number> {
  const raw = post.excludedImages;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.map(Number).filter((n) => Number.isInteger(n)));
}

/** [(original index, image)] — images the admin did not remove, in original order. */
export function included(post: PostRecord): [number, ImageEntry][] {
  const skip = excludedIndexes(post);
  return allImages(post).flatMap((img, i): [number, ImageEntry][] => (skip.has(i) ? [] : [[i, img]]));
}

/** Original index of the cover (removed/invalid -> first remaining). */
export function coverOriginalIndex(post: PostRecord): number | null {
  const items = included(post);
  if (!items.length) return null;
  const wanted = post.coverIndex || 0;
  return items.some(([i]) => i === wanted) ? wanted : (items[0] as [number, ImageEntry])[0];
}

/** `cover_index` sent to the site: position within the images that are sent. */
export function coverPosition(post: PostRecord): number {
  const original = coverOriginalIndex(post);
  if (original === null) return 0;
  return included(post).map(([i]) => i).indexOf(original);
}

export function formatLocal(value: Date | string | null | undefined, tzOffsetMin: number): string {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const local = new Date(date.getTime() + tzOffsetMin * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(local.getUTCDate())}.${p(local.getUTCMonth() + 1)}.${local.getUTCFullYear()} ${p(local.getUTCHours())}:${p(local.getUTCMinutes())}`;
}
