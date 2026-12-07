/**
 * Photo handling: stored image entries, magic-byte type detection and preparation of the files that
 * are sent to the website (port of bot/media.py). The disk cache of the Python bot is intentionally
 * gone (serverless file systems are ephemeral): photos are downloaded from Telegram when needed.
 */
import { MAX_IMAGE_BYTES } from "@/bot/constants";
import type { Bot, TgPhotoSize } from "@/bot/types";
import { TelegramApiError } from "@/lib/telegram";

export const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** The image is unusable (format / size / missing). Retrying by itself will not help. */
export class ImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageError";
  }
}

export interface PreparedImage {
  filename: string;
  mime: string;
  data: Uint8Array;
}

export interface ImageSize {
  file_id: string;
  file_unique_id?: string | null;
  width?: number | null;
  height?: number | null;
  file_size?: number | null;
}

export interface ImageEntry {
  message_id: number | null;
  file_unique_id: string | null;
  sizes: ImageSize[];
}

export function detectImageType(data: Uint8Array): string | null {
  const b = data.subarray(0, 12);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((byte, i) => b[i] === byte)) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...Array.from(b.subarray(from, to)));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

// ---- stored media JSON ------------------------------------------------------------------------
//   new:  {"type":"album","images":[{message_id,file_unique_id,sizes:[...]}]}
//   old:  {"type":"photo","sizes":[...]}  or  {"type":"photo","file_id":"..."}

const area = (s: ImageSize) => (s.width ?? 0) * (s.height ?? 0);

export function imageEntry(photoSizes: TgPhotoSize[], messageId: number | null): ImageEntry {
  const sizes: ImageSize[] = photoSizes.map((s) => ({
    file_id: s.file_id,
    file_unique_id: s.file_unique_id,
    width: s.width,
    height: s.height,
    file_size: s.file_size ?? null,
  }));
  const best = sizes.reduce((a, b) => (area(b) > area(a) ? b : a), sizes[0] as ImageSize);
  return { message_id: messageId, file_unique_id: best.file_unique_id ?? null, sizes };
}

export function buildMedia(images: ImageEntry[]): { type: "album"; images: ImageEntry[] } | null {
  return images.length ? { type: "album", images } : null;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export function imagesOf(media: unknown): ImageEntry[] {
  if (!isRec(media)) return [];
  if (media.type === "album") return Array.isArray(media.images) ? ([...media.images] as ImageEntry[]) : [];
  if (media.type === "photo") {
    let sizes = media.sizes as ImageSize[] | undefined;
    if ((!sizes || !sizes.length) && typeof media.file_id === "string") sizes = [{ file_id: media.file_id }];
    if (!sizes || !sizes.length) return [];
    const first = sizes[0] as ImageSize;
    return [{ message_id: null, file_unique_id: first.file_unique_id ?? first.file_id ?? null, sizes }];
  }
  return [];
}

/** A non-image media record from an old database (e.g. video). */
export function isUnsupportedMedia(media: unknown): boolean {
  return isRec(media) && media.type != null && media.type !== "photo" && media.type !== "album";
}

/** Sizes from largest to smallest. */
export function sizesOf(image: ImageEntry): ImageSize[] {
  return [...(image.sizes ?? [])].sort((a, b) => area(b) - area(a));
}

export function previewFileId(image: ImageEntry): string | null {
  return sizesOf(image)[0]?.file_id ?? null;
}

// ---- download + validation --------------------------------------------------------------------

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

export interface PrepareLimits {
  maxImageBytes: number;
  maxRequestBytes: number;
}

async function download(bot: Bot, size: ImageSize, maxImageBytes: number): Promise<Uint8Array | null> {
  const file = await bot.getFile(size.file_id);
  if (file.file_size && file.file_size > maxImageBytes) return null;
  if (!file.file_path) throw new ImageError("Telegram file_path қайтармади");
  return bot.downloadFile(file.file_path, maxImageBytes);
}

/**
 * Prepares the images that go to the website (order preserved):
 *  - per image the largest size <= maxImageBytes is chosen;
 *  - the real format is verified by file signature (JPEG/PNG/WebP only);
 *  - if the total exceeds maxRequestBytes the biggest images step down to smaller Telegram sizes;
 *  - invalid/missing image -> ImageError. Telegram network errors propagate (TelegramError).
 */
export async function prepareImages(
  bot: Bot,
  images: ImageEntry[],
  limits: PrepareLimits = { maxImageBytes: MAX_IMAGE_BYTES, maxRequestBytes: 4_200_000 },
): Promise<PreparedImage[]> {
  if (!images.length) return [];
  const { maxImageBytes, maxRequestBytes } = limits;

  const usable: ImageSize[][] = images.map((image, index) => {
    const sizes = sizesOf(image).filter((s) => !(s.file_size && s.file_size > maxImageBytes));
    if (!sizes.length) throw new ImageError(`${index + 1}-расм ҳажми ${mb(maxImageBytes)} дан катта.`);
    return sizes;
  });

  const chosen = images.map(() => 0);
  const payload: { data: Uint8Array; mime: string }[] = images.map(() => ({ data: new Uint8Array(0), mime: "" }));

  async function load(i: number): Promise<void> {
    for (;;) {
      const candidates = usable[i] as ImageSize[];
      if ((chosen[i] as number) >= candidates.length) {
        throw new ImageError(`${i + 1}-расм ҳажми ${mb(maxImageBytes)} дан катта.`);
      }
      let data: Uint8Array | null;
      try {
        data = await download(bot, candidates[chosen[i] as number] as ImageSize, maxImageBytes);
      } catch (error) {
        if (error instanceof TelegramApiError && error.isBadRequest) {
          throw new ImageError(`${i + 1}-расмни Telegram’дан олиб бўлмади (${error.message}).`);
        }
        throw error;
      }
      if (data === null) {
        chosen[i] = (chosen[i] as number) + 1; // too big: next (smaller) size
        continue;
      }
      if (data.byteLength === 0) throw new ImageError(`${i + 1}-расм: Telegram’дан бўш файл келди.`);
      const mime = detectImageType(data);
      if (mime === null) {
        throw new ImageError(`${i + 1}-расм формати қўллаб-қувватланмайди (фақат JPEG, PNG, WebP).`);
      }
      payload[i] = { data, mime };
      return;
    }
  }

  for (let i = 0; i < images.length; i++) await load(i);

  const total = () => payload.reduce((sum, p) => sum + p.data.byteLength, 0);
  while (total() > maxRequestBytes) {
    const smaller = images.map((_, k) => k).filter((k) => (chosen[k] as number) + 1 < (usable[k] as ImageSize[]).length);
    if (!smaller.length) {
      throw new ImageError(
        `Расмлар жами ҳажми ${mb(total())}: сайтга бир сўровда ${mb(maxRequestBytes)} дан ортиқ юбориб бўлмайди. ` +
          "Баъзи расмларни олиб ташланг (🛠 Таҳрирлаш).",
      );
    }
    const biggest = smaller.reduce((a, b) => ((payload[b] as { data: Uint8Array }).data.byteLength > (payload[a] as { data: Uint8Array }).data.byteLength ? b : a));
    chosen[biggest] = (chosen[biggest] as number) + 1;
    await load(biggest);
  }

  return payload.map((p, i) => ({
    filename: `photo_${i + 1}.${EXTENSIONS[p.mime]}`,
    mime: p.mime,
    data: p.data,
  }));
}
