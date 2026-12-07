/** Administrator UI: texts and inline keyboards (identical to bot/ui.py). */
import { LIST_PAGE_SIZE, MAX_IMAGES, MAX_TEXT_LEN, MAX_TITLE_LEN } from "./constants";
import * as S from "./db/types";
import { isCreated, type PostRecord } from "./db/types";
import { countByStatus, listByStatus, statusCounts } from "./db/posts";
import { getState } from "./db/state";
import { paginate } from "./services/categories";
import {
  allImages, coverOriginalIndex, effectiveText, effectiveTitle, excludedIndexes, formatLocal, included,
} from "./posts";
import type { InlineButton, InlineKeyboard } from "./types";
import type { Category, PublishResult } from "@/services/website-api";

export interface UiCtx {
  /** category key -> display name (from the shared cache) */
  names: Record<string, string>;
  tzOffsetMin: number;
}
export type Screen = [text: string, markup: InlineKeyboard | null];

export const STATUS_LABELS: Record<string, string> = {
  [S.PENDING]: "⏳ Kutilmoqda",
  [S.REVIEWING]: "✏️ Tahrirlanmoqda",
  [S.DRAFTING]: "📝 Yaratilmoqda",
  [S.AWAITING_CATEGORY]: "📂 Kategoriya tanlanmoqda",
  [S.AWAITING_CONFIRMATION]: "📋 Tasdiq kutilmoqda",
  [S.SENDING]: "📤 Yuborilmoqda",
  [S.SENT]: "✅ Nashr etilgan",
  [S.CANCELLED]: "❌ Bekor qilingan",
  [S.SKIPPED]: "⏭ O'tkazib yuborilgan",
  [S.FAILED]: "⚠️ Xato bilan tugagan",
};

/** callback_data: '<action>:<post id>[:<arg>]' (far below 64 bytes). */
export const cb = (action: string, postId: number, arg?: string | number | null): string =>
  `${action}:${postId}` + (arg !== undefined && arg !== null ? `:${arg}` : "");

const btn = (text: string, data: string): InlineButton => ({ text, callback_data: data });
const markup = (rows: InlineButton[][]): InlineKeyboard => ({ inline_keyboard: rows });

export const menuOnly = (): InlineKeyboard => markup([[btn("🏠 Menyu", "m:menu")]]);

export function preview(text: string, limit: number): string {
  const t = text.trim();
  return t.length <= limit ? t : t.slice(0, limit).trimEnd() + "…";
}

function imageLine(post: PostRecord): string {
  const total = allImages(post).length;
  const kept = included(post).length;
  if (total === 0) return "🖼 Rasmlar: yo'q";
  if (kept === total) return `🖼 Rasmlar: ${total} ta`;
  return `🖼 Rasmlar: ${kept} ta (asl nusxada ${total} ta, ${total - kept} tasi olib tashlangan)`;
}

const notes = (post: PostRecord) => (post.notes ? `\n\n${post.notes}` : "");

function categoryLabel(post: PostRecord, ctx: UiCtx): string {
  const key = post.categoryKey;
  if (!key) return "— (tanlanmagan)";
  const name = ctx.names[key] ?? key;
  return name === key ? name : `${name} (${key})`;
}

const cancelRow = (pid: number) => [btn("❌ Bekor qilish", cb("x", pid))];

// ---- /new: title -> text -> category -> image -> preview --------------------------------------

export const titlePrompt = (post: PostRecord): Screen => [
  `➕ Yangi post (#${post.id})\n\n1/4 · ✏️ Post sarlavhasini yuboring (1–${MAX_TITLE_LEN} belgi).\n\nBekor qilish: /cancel`,
  markup([cancelRow(post.id)]),
];

export const contentPrompt = (post: PostRecord): Screen => [
  `📌 ${preview(effectiveTitle(post), 150)}\n\n2/4 · 📝 Post matnini bitta xabarda yuboring (1–${MAX_TEXT_LEN} belgi). ` +
    "Abzatslar bo'sh qator bilan ajratiladi.\n\nBekor qilish: /cancel",
  markup([cancelRow(post.id)]),
];

export function imagesPrompt(post: PostRecord, ctx: UiCtx): Screen {
  const pid = post.id;
  return [
    `📌 ${preview(effectiveTitle(post), 150)}\n📂 Kategoriya: ${categoryLabel(post, ctx)}\n\n` +
      `4/4 · 🖼 Rasm yuboring (bittadan yoki albom, ${MAX_IMAGES} tagacha; JPEG/PNG/WebP). ` +
      "Rasm bo'lmasa, pastdagi tugmani bosing.\n\n" +
      imageLine(post),
    markup([
      [btn(allImages(post).length ? "➡️ Ko'rib chiqish" : "➡️ Rasmsiz davom etish", cb("dn", pid))],
      cancelRow(pid),
    ]),
  ];
}

/** A draft opened from elsewhere (list): the screen of the current step. */
export async function draftScreen(post: PostRecord, ctx: UiCtx): Promise<Screen> {
  const state = post.adminId ? await getState(post.adminId) : null;
  const step = state && state.postId === post.id ? state.action : null;
  if (step === "new_content") return contentPrompt(post);
  if (step === "new_images") return imagesPrompt(post, ctx);
  return titlePrompt(post);
}

// ---- channel post notification ----------------------------------------------------------------

export function notificationText(post: PostRecord, ctx: UiCtx): string {
  const lines = [
    `🆕 Yangi post aniqlandi! (#${post.id})`,
    "",
    `📌 ${effectiveTitle(post)}`,
    `📣 Manba: ${post.sourceTitle || "—"}`,
    `🕒 ${formatLocal(post.sourceDate ?? post.createdAt, ctx.tzOffsetMin)}`,
    imageLine(post),
    "",
    `📝 ${preview(effectiveText(post), 700) || "(matn yo‘q — yuborishdan oldin matn kiriting)"}`,
  ];
  return lines.join("\n") + notes(post);
}

export const notificationKeyboard = (postId: number): InlineKeyboard =>
  markup([
    [btn("📤 Nashr qilishga o'tish", cb("y", postId))],
    [btn("❌ Bekor qilish", cb("x", postId)), btn("⏭ O'tkazib yuborish", cb("s", postId))],
  ]);

// ---- category ---------------------------------------------------------------------------------

export function categoryScreen(post: PostRecord, categories: Category[], page: number): Screen {
  const pid = post.id;
  const nav = [btn("⬅️ Orqaga", cb("b", pid)), btn("❌ Bekor qilish", cb("x", pid))];
  if (!categories.length) {
    return [
      "⚠️ Saytda faol kategoriya topilmadi.\n\nAdmin panelda (Kategoriyalar) kamida bitta faol kategoriya yarating, " +
        "so'ng «🔄 Yangilash» ni bosing.",
      markup([[btn("🔄 Yangilash", cb("rf", pid, 0))], nav]),
    ];
  }
  const [items, current, pages] = paginate(categories, page);
  const rows: InlineButton[][] = [];
  let row: InlineButton[] = [];
  for (const category of items) {
    const mark = category.key === post.categoryKey ? "✅ " : "";
    row.push(btn(`${mark}${category.name("uz")}`.slice(0, 40), cb("k", pid, category.id)));
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  if (pages > 1) {
    rows.push([
      current > 0 ? btn("◀️", cb("c", pid, current - 1)) : btn("·", cb("noop", pid)),
      btn(`${current + 1}/${pages}`, cb("noop", pid)),
      current < pages - 1 ? btn("▶️", cb("c", pid, current + 1)) : btn("·", cb("noop", pid)),
    ]);
  }
  rows.push([btn("🔄 Yangilash", cb("rf", pid, current))]);
  rows.push(nav);
  const step = isCreated(post) ? "3/4 · " : "";
  return [`${step}📂 Kategoriyani tanlang\n\n📌 ${preview(effectiveTitle(post), 120)}`, markup(rows)];
}

export const categoryErrorScreen = (post: PostRecord, reason: string): Screen => [
  `⚠️ Kategoriyalarni yuklab bo'lmadi\n\n${reason}`,
  markup([
    [btn("🔄 Qayta urinish", cb("rf", post.id, 0))],
    [btn("⬅️ Orqaga", cb("b", post.id)), btn("❌ Bekor qilish", cb("x", post.id))],
  ]),
];

// ---- preview and publish ----------------------------------------------------------------------

export function confirmationScreen(post: PostRecord, ctx: UiCtx): Screen {
  const pid = post.id;
  const images = included(post);
  const cover = coverOriginalIndex(post);
  const textValue = effectiveText(post);
  const lines = [
    "📋 Postni tekshiring",
    "",
    `📌 Sarlavha: ${effectiveTitle(post)}`,
    `📂 Kategoriya: ${categoryLabel(post, ctx)}`,
    imageLine(post),
  ];
  if (images.length > 1) lines.push(`⭐ Muqova: №${(cover ?? 0) + 1}`);
  else if (images.length === 1) lines.push("⭐ Muqova: №1");
  lines.push("", `📝 ${preview(textValue, 1200) || "⚠️ Matn bo‘sh — «🛠 Tahrirlash» orqali matn kiriting."}`);
  lines.push("\n🌐 Til: o'zbek (kirill). «Nashr etish» bosilgach, post saytda darhol ko'rinadi.");
  return [
    lines.join("\n") + notes(post),
    markup([
      [btn("🚀 Nashr etish", cb("ok", pid))],
      [btn("✏️ Kategoriyani o'zgartirish", cb("chc", pid)), btn("🛠 Tahrirlash", cb("e", pid))],
      [btn("❌ Bekor qilish", cb("x", pid))],
    ]),
  ];
}

// ---- editing ----------------------------------------------------------------------------------

export function editMenuScreen(post: PostRecord): Screen {
  const pid = post.id;
  let text =
    `🛠 Postni tahrirlash (#${pid})\n\n📌 ${preview(effectiveTitle(post), 150)}\n` +
    `📝 ${preview(effectiveText(post), 300) || "(matn yo‘q)"}\n${imageLine(post)}`;
  if (!isCreated(post)) text += "\n\nTahrir faqat botning nusxasiga yoziladi; kanaldagi post o'zgarmaydi.";
  const rows: InlineButton[][] = [[btn("✏️ Sarlavha", cb("et", pid)), btn("📝 Matn", cb("ex", pid))]];
  if (allImages(post).length) {
    rows.push([btn("⭐ Muqova", cb("ec", pid)), btn("🗑 Rasmlarni olib tashlash", cb("ed", pid))]);
  }
  if (
    !isCreated(post) &&
    (post.editedTitle !== null || post.editedContent !== null || excludedIndexes(post).size > 0 || post.coverIndex)
  ) {
    rows.push([btn("↩️ Asl holatga qaytarish", cb("rs", pid))]);
  }
  rows.push([btn("⬅️ Orqaga", cb("b", pid))]);
  return [text, markup(rows)];
}

export function inputPromptScreen(post: PostRecord, action: "title" | "text"): Screen {
  const text =
    action === "title"
      ? `✏️ Yangi sarlavhani yuboring (1–${MAX_TITLE_LEN} belgi).\n\nHozirgi: ${effectiveTitle(post)}\n\nBekor qilish: /cancel`
      : `📝 Yangi matnni bitta xabarda yuboring (1–${MAX_TEXT_LEN} belgi).\n\nBekor qilish: /cancel`;
  return [text, markup([[btn("⬅️ Orqaga", cb("e", post.id))]])];
}

export function coverScreen(post: PostRecord): Screen {
  const pid = post.id;
  const current = coverOriginalIndex(post);
  const items = included(post);
  if (!items.length) return ["⭐ Muqova uchun rasm qolmagan.", markup([[btn("⬅️ Orqaga", cb("e", pid))]])];
  const buttons = items.map(([i]) => btn((i === current ? "⭐ " : "") + `№${i + 1}`, cb("cv", pid, i)));
  const rows: InlineButton[][] = [];
  for (let n = 0; n < buttons.length; n += 5) rows.push(buttons.slice(n, n + 5));
  rows.push([btn("⬅️ Orqaga", cb("e", pid))]);
  return ["⭐ Muqova rasmini tanlang.\n\nRaqamlar yuqoridagi rasmlar ostidagi №N bilan mos.", markup(rows)];
}

export function removeScreen(post: PostRecord): Screen {
  const pid = post.id;
  const skip = excludedIndexes(post);
  const buttons = allImages(post).map((_, i) => btn((skip.has(i) ? "↩️ " : "🗑 ") + `№${i + 1}`, cb("rm", pid, i)));
  const rows: InlineButton[][] = [];
  for (let n = 0; n < buttons.length; n += 5) rows.push(buttons.slice(n, n + 5));
  rows.push([btn("⬅️ Orqaga", cb("e", pid))]);
  return [`🗑 Saytga yuborilmaydigan rasmlarni belgilang (🗑 — olib tashlash, ↩️ — qaytarish).\n\n${imageLine(post)}`, markup(rows)];
}

// ---- result -----------------------------------------------------------------------------------

export function sentScreen(post: PostRecord, ctx: UiCtx, result?: PublishResult | null): Screen {
  const uploaded = result && result.images !== null ? result.images : included(post).length;
  const title = (result && result.title) || effectiveTitle(post);
  const lines = [
    "✅ Post saytda nashr etildi",
    "",
    `📰 ${title}`,
    `📂 Kategoriya: ${categoryLabel(post, ctx)}`,
    `🖼 Yuklangan rasmlar: ${uploaded} ta`,
    `🆔 Maqola ID: ${post.articleId !== null && post.articleId !== undefined ? post.articleId : "—"}`,
    "📌 Holat: nashr etilgan (saytda darhol ko'rinadi)",
  ];
  if (result?.url) lines.push("", `🔗 ${result.url}`);
  if (result?.duplicate) lines.splice(1, 0, "♻️ Bu post saytda allaqachon mavjud edi — yangi maqola yaratilmadi.");
  return [lines.join("\n"), null];
}

export const failedScreen = (post: PostRecord): Screen => [
  `❌ Nashr etib bo'lmadi (#${post.id})\n\n📌 ${preview(effectiveTitle(post), 150)}\n\n` +
    `${post.lastError || "Noma‘lum xato."}\n\nUrinishlar: ${post.attempts || 0}. ` +
    "Post yo'qolmadi; qayta yuborish xavfsiz (dublikat yaratilmaydi).",
  markup([[btn("🔁 Qayta yuborish", cb("rt", post.id))], [btn("❌ Bekor qilish", cb("x", post.id))]]),
];

export function finalScreen(post: PostRecord): Screen {
  const label = STATUS_LABELS[post.status] ?? post.status;
  const extra = post.status === S.CANCELLED || post.status === S.SKIPPED ? "Saytga yuborilmadi." : "";
  return [`${label}\n\n📌 ${effectiveTitle(post)}\n\n${extra}`.trim(), null];
}

/** Screen for the post's CURRENT status (the category screen is separate: it needs the network). */
export async function renderPost(post: PostRecord, ctx: UiCtx): Promise<Screen> {
  switch (post.status) {
    case S.PENDING:
      return [notificationText(post, ctx), notificationKeyboard(post.id)];
    case S.DRAFTING:
      return draftScreen(post, ctx);
    case S.AWAITING_CONFIRMATION:
      return confirmationScreen(post, ctx);
    case S.REVIEWING:
      return editMenuScreen(post);
    case S.SENDING:
      return [`⏳ Saytga yuborilmoqda...\n\n📌 ${effectiveTitle(post)}`, null];
    case S.SENT:
      return sentScreen(post, ctx);
    case S.FAILED:
      return failedScreen(post);
    default:
      return finalScreen(post);
  }
}

// ---- menu, lists, statistics, help ------------------------------------------------------------

export async function mainMenu(): Promise<Screen> {
  const waiting = await countByStatus(S.OPEN);
  const failed = await countByStatus([S.FAILED]);
  const rows: InlineButton[][] = [[btn("➕ Yangi post yaratish", "m:new")], [btn(`📋 Kutilayotganlar (${waiting})`, "m:pending")]];
  if (failed) rows.push([btn(`⚠️ Xatolar (${failed})`, "m:failed")]);
  rows.push([btn("📊 Statistika", "m:stats"), btn("ℹ️ Yordam", "m:help")]);
  rows.push([btn("🆔 ID olish (yangi admin uchun)", "m:id")]);
  return [
    "🏠 Asosiy menyu\n\nYangi post yarating: sarlavha, matn, kategoriya va rasm kiritasiz, " +
      "ko'rib chiqasiz va «🚀 Nashr etish» ni bosasiz — post saytda darhol ko'rinadi.",
    markup(rows),
  ];
}

export async function listScreen(kind: "pending" | "failed", page: number): Promise<Screen> {
  const statuses = kind === "pending" ? S.OPEN : [S.FAILED];
  const total = await countByStatus(statuses);
  const title = kind === "pending" ? "📋 Kutilayotgan postlar" : "⚠️ Xato bilan tugagan postlar";
  if (total === 0) {
    const empty = kind === "pending" ? "Kutilayotgan postlar yo'q." : "Xato bilan tugagan postlar yo'q.";
    return [`${title}\n\n${empty}`, markup([[btn("🏠 Menyu", "m:menu")]])];
  }
  const pages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
  const p = Math.min(Math.max(page, 0), pages - 1);
  const posts = await listByStatus(statuses, { limit: LIST_PAGE_SIZE, offset: p * LIST_PAGE_SIZE });
  const rows: InlineButton[][] = posts.map((post) => {
    const images = allImages(post).length;
    const label = `#${post.id} · ${preview(effectiveTitle(post) || "(sarlavhasiz)", 28)}` + (images ? ` · 🖼${images}` : "");
    return [btn(label, cb("v", post.id))];
  });
  if (pages > 1) {
    rows.push([
      p > 0 ? btn("◀️", `lp:${kind}:${p - 1}`) : btn("·", "m:noop"),
      btn(`${p + 1}/${pages}`, "m:noop"),
      p < pages - 1 ? btn("▶️", `lp:${kind}:${p + 1}`) : btn("·", "m:noop"),
    ]);
  }
  rows.push([btn("🏠 Menyu", "m:menu")]);
  return [`${title} (${total})\n\nPostni ochish uchun tanlang:`, markup(rows)];
}

export async function statsText(): Promise<string> {
  const counts = await statusCounts();
  const lines = ["📊 Statistika", ""];
  let total = 0;
  for (const status of S.ALL_STATUSES) {
    const n = counts[status] ?? 0;
    total += n;
    if (n) lines.push(`${STATUS_LABELS[status]}: ${n}`);
  }
  lines.push(`\nJami postlar: ${total}`);
  return lines.join("\n");
}

export const HELP_TEXT =
  "ℹ️ Yordam\n\n" +
  "Butun tizim bitta tilda — o'zbek (kirill) ishlaydi.\n\n" +
  "Yangi post: /new → sarlavha → matn → kategoriya → rasm → ko'rib chiqish → 🚀 Nashr etish.\n" +
  "Nashr etish tugmasi postni saytga yuboradi va u darhol ko'rinadi; admin panelda " +
  "qo'shimcha tasdiqlash kerak emas.\n\n" +
  "Kanalga post tushsa, bot sizga xabar beradi; uni ham shu tartibda nashr qilish mumkin.\n\n" +
  "Qabul qilinadi: matn va rasm (10 tagacha, JPEG/PNG/WebP, har biri ≤ 5 MB).\n" +
  "Video, GIF, audio, hujjat va stikerlar saytga yuborilmaydi.\n\n" +
  "Yangi administrator qo'shish: uning Telegram ID raqami kerak. U botga /id yuborsin, " +
  "yoki uning xabarini/kontaktini shu botga yuboring — bot ID'ni yozib beradi.\n\n" +
  "Buyruqlar:\n" +
  "/new — yangi post yaratish\n" +
  "/start — asosiy menyu\n" +
  "/pending — kutilayotgan postlar\n" +
  "/failed — xato bilan tugagan postlar\n" +
  "/stats — statistika\n" +
  "/id — Telegram ID raqamini olish\n" +
  "/cancel — joriy jarayonni to'xtatish\n" +
  "/help — shu yordam";
