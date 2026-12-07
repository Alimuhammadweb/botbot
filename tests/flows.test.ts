import { beforeEach, describe, expect, it } from "vitest";
import { handleUpdate } from "@/bot/handlers/router";
import { getPrisma } from "@/lib/prisma";
import * as S from "@/bot/db/types";
import { ApiError } from "@/services/website-api";
import { imagesOf } from "@/services/media";
import { ADMIN, ADMIN2, CHANNEL, JPEG, PNG, STRANGER, callbackUpdate, channelPost, makeDeps, photoSizes, photoUpdate, resetDb, textUpdate } from "./helpers";

let deps: ReturnType<typeof makeDeps>;
const run = (u: Parameters<typeof handleUpdate>[1]) => handleUpdate(deps, u);
/** presses a button on the most recent message to the admin */
const press = (data: string, from = ADMIN, messageId?: number) => run(callbackUpdate(data, messageId ?? deps.bot.last(from).message_id, from));
const post = async (id = 1) => (await getPrisma().post.findUnique({ where: { id } }))!;
const screen = (id: number, chat = ADMIN) => deps.bot.messages.find((m) => m.message_id === id && m.chat_id === chat)!;

beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
});

/** channel text post -> announcement; returns the announcement message id */
async function announced(text = "Sarlavha yangiligi\nBu post matni.", extra: Record<string, unknown> = {}) {
  await run(channelPost({ message_id: 10, text, ...extra }));
  return deps.bot.last().message_id;
}

describe("channel post -> publish (happy path)", () => {
  it("announces with preview + buttons, then publishes exactly as the website expects", async () => {
    const mid = await announced();
    const p = await post();
    expect([p.status, p.title, p.content, p.externalId, p.idempotencyKey, p.adminMessageId]).toEqual([S.PENDING, "Sarlavha yangiligi", "Bu post matni.", `${CHANNEL}:10`, `tg:${CHANNEL}:10`, mid]);
    const a = screen(mid);
    expect(a.text).toContain("🆕 Yangi post aniqlandi! (#1)");
    expect(a.text).toContain("📣 Manba: Antikor kanal");
    expect(deps.bot.buttons(a)).toEqual(["y:1", "x:1", "s:1"]);

    await press("y:1");
    expect(screen(mid).text).toContain("📂 Kategoriyani tanlang");
    expect(deps.bot.buttons(screen(mid))).toEqual(expect.arrayContaining(["k:1:1", "k:1:2", "rf:1:0", "b:1", "x:1"]));

    await press("k:1:2");
    expect((await post()).categoryKey).toBe("society");
    expect(screen(mid).text).toContain("📋 Postni tekshiring");
    expect(screen(mid).text).toContain("📂 Kategoriya: Жамият (society)");
    expect(deps.bot.buttons(screen(mid))).toEqual(["ok:1", "chc:1", "e:1", "x:1"]);

    await press("ok:1");
    expect(deps.site.publishCalls).toHaveLength(1);
    expect(deps.site.publishCalls[0]).toMatchObject({ title: "Sarlavha yangiligi", text: "Bu post matni.", category: "society", idempotencyKey: `tg:${CHANNEL}:10`, telegramUserId: ADMIN, coverIndex: 0, images: [] });
    const done = await post();
    expect([done.status, done.articleId, done.articleStatus, done.attempts, done.adminId !== null]).toEqual([S.SENT, 900, "PUBLISHED", 1, true]);
    expect(screen(mid).text).toContain("✅ Post saytda nashr etildi");
    expect(screen(mid).text).toContain("🔗 https://site.test/uz/news/abc");
    expect(screen(mid).markup).toBeNull();
  });

  it("images are downloaded from Telegram and uploaded in order with the chosen cover", async () => {
    deps.bot.addPhoto("p1_l", JPEG()); deps.bot.addPhoto("p2_l", PNG()); deps.bot.addPhoto("p3_l", JPEG());
    const mid = await announced("Rasmli post sarlavhasi\nMatn", { photo: photoSizes("p1") });
    // build a 3-image post directly (album path is covered in albums.test.ts)
    await getPrisma().post.update({ where: { id: 1 }, data: { media: { type: "album", images: ["p1", "p2", "p3"].map((u, i) => ({ message_id: i, file_unique_id: u, sizes: photoSizes(u) })) } } });
    await press("y:1"); await press("k:1:1");
    await press("e:1");
    await press("ed:1");
    await press("rm:1:0"); // remove first image
    await press("ec:1");
    await press("cv:1:2"); // cover = original #3
    await press("b:1");
    await press("ok:1");
    const call = deps.site.publishCalls[0]!;
    expect(call.images.map((i) => i.filename)).toEqual(["photo_1.png", "photo_2.jpg"]);
    expect(call.coverIndex).toBe(1); // position among SENT images
    expect(screen(mid).text).toContain("🖼 Yuklangan rasmlar: 2 ta");
  });
});

describe("race conditions and double clicks", () => {
  it("two simultaneous '🚀' presses publish ONCE", async () => {
    const mid = await announced();
    await press("y:1"); await press("k:1:1");
    let release!: () => void;
    deps.site.publishDelay = new Promise((r) => (release = r));
    const a = press("ok:1", ADMIN, mid);
    const b = press("ok:1", ADMIN, mid);
    await new Promise((r) => setTimeout(r, 100));
    release();
    await Promise.all([a, b]);
    expect(deps.site.publishCalls).toHaveLength(1);
    expect((await post()).attempts).toBe(1);
    expect(deps.bot.answers.some((x) => x.text === "Bu post hozir yuborilmoqda, kuting..." || x.text === "Bu post allaqachon saytda nashr etilgan.")).toBe(true);
  });

  it("pressing a button of a finished post shows the current state, never re-executes", async () => {
    const mid = await announced();
    await press("y:1"); await press("k:1:1"); await press("ok:1");
    await press("ok:1", ADMIN, mid);
    await press("k:1:2", ADMIN, mid);
    await press("x:1", ADMIN, mid);
    expect(deps.site.publishCalls).toHaveLength(1);
    expect((await post()).status).toBe(S.SENT);
    expect(deps.bot.answers.filter((a) => a.text === "Bu post allaqachon saytda nashr etilgan.").length).toBeGreaterThanOrEqual(2);
  });

  it("a second administrator cannot touch a post another admin is working on", async () => {
    const mid = await announced();
    await press("y:1");
    await press("x:1", ADMIN2, mid);
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Bu postni boshqa administrator ko'rib chiqmoqda.", alert: true });
    expect((await post()).status).toBe(S.AWAITING_CATEGORY);
    await press("v:1", ADMIN2, mid); // viewing is allowed
    expect(deps.bot.answers.at(-1)!.alert).toBe(false);
  });

  it("a double click on 'start' keeps a single owner and state", async () => {
    const mid = await announced();
    await Promise.all([press("y:1", ADMIN, mid), press("y:1", ADMIN, mid)]);
    expect((await post()).status).toBe(S.AWAITING_CATEGORY);
  });
});

describe("authorization of callbacks", () => {
  it("non-admins are refused on every callback family and nothing changes", async () => {
    const mid = await announced();
    for (const d of ["y:1", "x:1", "ok:1", "m:menu", "m:new", "lp:pending:0", "approve:1", "v:1"]) await press(d, STRANGER, mid);
    expect(deps.bot.answers.every((a) => a.text === "Sizda bu amalni bajarish huquqi yo'q!" && a.alert)).toBe(true);
    expect(deps.bot.answers).toHaveLength(8);
    expect((await post()).status).toBe(S.PENDING);
    expect(await getPrisma().post.count()).toBe(1);
  });
  it("malformed, unknown or missing callback data", async () => {
    const mid = await announced();
    const bad = ["", "garbage", "zz:1", "y:abc", "y:1:" + "a".repeat(40), "y:9999999999999"]; // last one: 13 digits > \d{1,12}
    for (const d of bad) await press(d, ADMIN, mid);
    expect(deps.bot.answers.slice(-bad.length).every((a) => a.text === "Noto'g'ri tugma ma'lumoti." && a.alert)).toBe(true);
    expect((await post()).status).toBe(S.PENDING);
    await run({ update_id: 1, callback_query: { id: "q", from: { id: ADMIN, first_name: "A" }, message: { message_id: mid, chat: { id: ADMIN } } } } as never); // no data
    expect(deps.bot.answers.at(-1)!.text).toBe("Noto'g'ri tugma ma'lumoti.");
  });
  it("an unknown post id edits the screen to 'not found'", async () => {
    const mid = await announced();
    await press("y:999", ADMIN, mid);
    expect(screen(mid).text).toBe("⚠️ Bu post bazada topilmadi.");
  });
  it("a callback without a message reports an error instead of crashing", async () => {
    await announced();
    await run({ update_id: 2, callback_query: { id: "qq", from: { id: ADMIN, first_name: "A" }, data: "y:1" } } as never);
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Kutilmagan xato. Qayta urinib ko'ring.", alert: true });
  });
});

describe("cancel / skip / back / legacy / menu", () => {
  it("cancel and skip end the post without sending", async () => {
    const m1 = await announced();
    await press("x:1");
    expect(screen(m1).text).toContain("❌ Bekor qilingan");
    await run(channelPost({ message_id: 11, text: "Ikkinchi post uchun sarlavha\nMatn" }));
    await press("s:2");
    expect((await post(2)).status).toBe(S.SKIPPED);
    expect(deps.site.publishCalls).toHaveLength(0);
  });
  it("back from category returns to pending and releases the owner", async () => {
    await announced();
    await press("y:1"); await press("b:1");
    const p = await post();
    expect([p.status, p.adminId]).toEqual([S.PENDING, null]);
  });
  it("change category from the confirmation screen, then re-pick", async () => {
    await announced();
    await press("y:1"); await press("k:1:1"); await press("chc:1");
    expect((await post()).status).toBe(S.AWAITING_CATEGORY);
    await press("k:1:2");
    expect((await post()).categoryKey).toBe("society");
  });
  it("obsolete language buttons and legacy approve/reject re-show the current state", async () => {
    const mid = await announced();
    await press("l:1:uz", ADMIN, mid); await press("chl:1", ADMIN, mid);
    expect(deps.bot.answers.at(-1)!.text).toBe("Bu tugma eskirgan — joriy holat ko'rsatildi.");
    const before = deps.bot.messages.length;
    await press("approve:1", ADMIN, mid);
    expect(deps.bot.messages.length).toBeGreaterThan(before); // re-announced
    expect(deps.bot.answers.at(-1)!.text).toBe("Eski tugma. Yangi menyu yuborildi.");
    await press("x:1"); await press("reject:1");
    expect(deps.bot.answers.at(-1)!.text).toBe("Bu post endi kutilmayapti.");
  });
  it("menu buttons: new, pending, failed, stats, help, id, menu, noop", async () => {
    await run(textUpdate("/start"));
    const menu = deps.bot.last().message_id;
    await press("m:stats", ADMIN, menu);
    expect(screen(menu).text).toContain("📊 Statistika");
    await press("m:help", ADMIN, menu);
    expect(screen(menu).text).toContain("ℹ️ Yordam");
    await press("m:id", ADMIN, menu);
    expect(screen(menu).parse_mode).toBe("HTML");
    await press("m:pending", ADMIN, menu);
    expect(screen(menu).text).toContain("Kutilayotgan postlar yo'q.");
    await press("m:failed", ADMIN, menu);
    await press("m:menu", ADMIN, menu);
    expect(screen(menu).text).toContain("Asosiy menyu");
    await press("m:noop", ADMIN, menu);
    await press("m:new", ADMIN, menu);
    expect(deps.bot.last().text).toContain("1/4");
  });
});

describe("categories", () => {
  it("a site error shows a readable message with retry, and recovery works", async () => {
    const mid = await announced();
    deps.site.categoriesError = new ApiError("Сайт вақтида жавоб бермади (timeout).", { code: "timeout" });
    await press("y:1");
    expect(screen(mid).text).toContain("⚠️ Kategoriyalarni yuklab bo'lmadi");
    expect(deps.bot.buttons(screen(mid))).toContain("rf:1:0");
    deps.site.categoriesError = null;
    await press("rf:1:0");
    expect(screen(mid).text).toContain("📂 Kategoriyani tanlang");
  });
  it("no active categories -> explanation", async () => {
    const mid = await announced();
    deps.site.categories = [];
    await press("y:1");
    expect(screen(mid).text).toContain("Saytda faol kategoriya topilmadi");
  });
  it("a category deleted on the site cannot be picked (fresh check on every pick)", async () => {
    const mid = await announced();
    await press("y:1");
    deps.site.categories = deps.site.categories.filter((c) => c.id !== 2);
    await press("k:1:2");
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Bu kategoriya saytda endi mavjud emas. Ro'yxat yangilandi.", alert: true });
    expect((await post()).categoryKey).toBeNull();
    expect(screen(mid).text).toContain("Kategoriyani tanlang");
  });
  it("the category list is cached in PostgreSQL between presses", async () => {
    await announced();
    await press("y:1");
    const fetches = deps.site.categoryFetches;
    await press("c:1:0");
    expect(deps.site.categoryFetches).toBe(fetches);
  });
  it("categories paginate (8 per page)", async () => {
    const { Category } = await import("@/services/website-api");
    deps.site.categories = Array.from({ length: 11 }, (_, i) => new Category(i + 1, `c${i}`, i, { uz: `Kat ${i}` }));
    const mid = await announced();
    await press("y:1");
    expect(deps.bot.buttons(screen(mid)).filter((b) => b.startsWith("k:"))).toHaveLength(8);
    await press("c:1:1");
    expect(deps.bot.buttons(screen(mid)).filter((b) => b.startsWith("k:"))).toHaveLength(3);
  });
});

describe("failures and retry", () => {
  it("a site error keeps the post as 'failed', shows the reason, retry re-sends with the SAME key", async () => {
    const mid = await announced();
    await press("y:1"); await press("k:1:1");
    deps.site.publishError = new ApiError("Сайтда ички хато (503). Бироздан кейин қайта уриниб кўринг.", { status: 503, retryable: true });
    await press("ok:1");
    let p = await post();
    expect([p.status, p.attempts]).toEqual([S.FAILED, 1]);
    expect(p.lastError).toContain("Сайтда ички хато (503)");
    expect(screen(mid).text).toContain("❌ Nashr etib bo'lmadi (#1)");
    expect(deps.bot.buttons(screen(mid))).toEqual(["rt:1", "x:1"]);
    await run(textUpdate("/failed"));
    expect(deps.bot.last().text).toContain("(1)");

    deps.site.publishError = null;
    await press("rt:1", ADMIN, mid);
    expect((await post()).status).toBe(S.AWAITING_CONFIRMATION);
    await press("ok:1", ADMIN, mid);
    p = await post();
    expect([p.status, p.attempts]).toEqual([S.SENT, 2]);
    expect(deps.site.publishCalls.map((c) => c.idempotencyKey)).toEqual([`tg:${CHANNEL}:10`, `tg:${CHANNEL}:10`]);
  });

  it("an invalid / unavailable image fails the post with a clear reason (no site call)", async () => {
    const mid = await announced("Rasmli post sarlavhasi\nMatn", { photo: photoSizes("g") });
    deps.bot.addPhoto("g_l", new Uint8Array([...Buffer.from("GIF89a------")]));
    await press("y:1"); await press("k:1:1"); await press("ok:1");
    expect((await post()).lastError).toContain("Rasm yaroqsiz");
    expect(deps.site.publishCalls).toHaveLength(0);
    expect(screen(mid).text).toContain("формати қўллаб-қувватланмайди");
  });

  it("a Telegram download outage is reported without technical details", async () => {
    const mid = await announced("Rasmli post sarlavhasi\nMatn", { photo: photoSizes("t") });
    deps.bot.getFile = async () => { throw new (await import("@/lib/telegram")).TelegramNetworkError("getFile", `connect failed ${process.env.BOT_TOKEN}`); };
    await press("y:1"); await press("k:1:1"); await press("ok:1");
    const p = await post();
    expect(p.lastError).toBe("Rasmni Telegram'dan yuklab bo'lmadi. Biroz keyin qayta urinib ko'ring.");
    expect(screen(mid).text).not.toContain(process.env.BOT_TOKEN as string);
  });

  it("an unexpected exception never leaks internals", async () => {
    const mid = await announced();
    await press("y:1"); await press("k:1:1");
    deps.site.publishPost = async () => { throw new Error(`secret ${process.env.BOT_API_SECRET} stack`); };
    await press("ok:1");
    expect((await post()).lastError).toBe("Kutilmagan xato: Error");
    expect(JSON.stringify(deps.bot.messages)).not.toContain(process.env.BOT_API_SECRET as string);
    expect(screen(mid).text).toContain("Kutilmagan xato: Error");
  });

  it("the site accepting while the DB write fails does not lose the success (idempotent retry is safe)", async () => {
    await announced();
    await press("y:1"); await press("k:1:1");
    const orig = getPrisma().post.update.bind(getPrisma().post);
    const spy = (await import("vitest")).vi.spyOn(getPrisma().post, "update").mockImplementation(((args: { data?: { status?: string } }) => {
      if (args.data?.status === S.SENT) return Promise.reject(new Error("db blip"));
      return orig(args as never);
    }) as never);
    await press("ok:1");
    spy.mockRestore();
    expect(deps.site.publishCalls).toHaveLength(1);
    expect((await post()).status).toBe(S.SENDING); // maintenance later moves it to failed; retry -> site answers duplicate
  });

  it("empty text / missing category block publishing", async () => {
    await announced("", { photo: photoSizes("e") }); // image only -> no text
    deps.bot.addPhoto("e_l", JPEG());
    await press("y:1"); await press("k:1:1");
    expect(deps.bot.last().text).toContain("⚠️ Matn bo‘sh");
    await press("ok:1");
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Matn bo'sh. «🛠 Tahrirlash» orqali matn kiriting.", alert: true });
    expect(deps.site.publishCalls).toHaveLength(0);
  });
});

describe("editing", () => {
  async function toConfirmation() {
    const mid = await announced();
    await press("y:1"); await press("k:1:1");
    return mid;
  }
  it("edit title and text through typed messages; the original is untouched", async () => {
    const mid = await toConfirmation();
    await press("e:1");
    expect(screen(mid).text).toContain("🛠 Postni tahrirlash (#1)");
    expect(screen(mid).text).toContain("Tahrir faqat botning nusxasiga yoziladi");
    await press("et:1");
    expect(screen(mid).text).toContain("✏️ Yangi sarlavhani yuboring");
    await run(textUpdate("Yangi sarlavha"));
    expect(deps.bot.textsTo()).toContain("✅ Saqlandi.");
    await press("ex:1", ADMIN, mid);
    await run(textUpdate("Yangi matn\n\nIkkinchi abzats"));
    const p = await post();
    expect([p.title, p.editedTitle, p.editedContent]).toEqual(["Sarlavha yangiligi", "Yangi sarlavha", "Yangi matn\n\nIkkinchi abzats"]);
    await press("b:1", ADMIN, mid);
    expect(screen(mid).text).toContain("📌 Sarlavha: Yangi sarlavha");
    await press("ok:1", ADMIN, mid);
    expect(deps.site.publishCalls[0]).toMatchObject({ title: "Yangi sarlavha", text: "Yangi matn\n\nIkkinchi abzats" });
  });
  it("reset restores the original; reset button only appears when edited", async () => {
    const mid = await toConfirmation();
    await press("e:1");
    expect(deps.bot.buttons(screen(mid))).not.toContain("rs:1");
    await press("et:1"); await run(textUpdate("Boshqa sarlavha"));
    expect(deps.bot.buttons(screen(mid))).toContain("rs:1");
    await press("rs:1", ADMIN, mid);
    const p = await post();
    expect([p.editedTitle, p.editedContent, p.excludedImages, p.coverIndex]).toEqual([null, null, null, 0]);
  });
  it("validation: empty and too-long input are rejected with the original wording", async () => {
    await toConfirmation();
    await press("e:1"); await press("et:1");
    await run(textUpdate("x".repeat(201)));
    expect(deps.bot.last().text).toBe("Sarlavha 201 belgi; ruxsat etilgani 200. Qisqartirib qayta yuboring yoki /cancel.");
    await press("ex:1");
    await run(textUpdate("y".repeat(20001)));
    expect(deps.bot.last().text).toBe("Matn 20001 belgi; ruxsat etilgani 20000. Qisqartirib qayta yuboring yoki /cancel.");
    expect((await post()).editedTitle).toBeNull();
  });
  it("a stale text input (post moved on) is dropped politely", async () => {
    const mid = await toConfirmation();
    await press("e:1"); await press("et:1");
    await getPrisma().post.update({ where: { id: 1 }, data: { status: S.CANCELLED } }); // moved on without clearing the input state
    await run(textUpdate("late title"));
    expect(deps.bot.last().text).toBe("Bu jarayon eskirgan. /pending orqali postni qayta oching.");
    // normal cancel clears the input state, so the next text is just a hint
    await run(channelPost({ message_id: 77, text: "Boshqa post sarlavhasi\nMatn" }));
    expect(mid).toBeGreaterThan(0);
  });
  it("cover/remove guards: invalid index, removed image as cover, all images removable", async () => {
    await announced("Albom post sarlavhasi\nMatn", { photo: photoSizes("a") });
    await getPrisma().post.update({ where: { id: 1 }, data: { media: { type: "album", images: ["a", "b"].map((u, i) => ({ message_id: i, file_unique_id: u, sizes: photoSizes(u) })) } } });
    await press("y:1"); await press("k:1:1"); await press("e:1");
    await press("cv:1:7");
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Bu rasm tanlanmagan yoki olib tashlangan.", alert: true });
    await press("ed:1"); await press("rm:1:1");
    await press("cv:1:1");
    expect(deps.bot.answers.at(-1)!.alert).toBe(true);
    await press("rm:1:1"); // toggle back
    expect((await post()).excludedImages).toBeNull();
    await press("rm:1:9");
    expect(deps.bot.answers.at(-1)).toMatchObject({ text: "Noto'g'ri rasm.", alert: true });
  });
});

describe("/new flow", () => {
  it("title -> text -> category -> images (single + album) -> preview -> publish", async () => {
    await run(textUpdate("/new"));
    await run(textUpdate("Qo'lda yozilgan sarlavha"));
    expect(deps.bot.last().text).toContain("2/4 · 📝 Post matnini");
    await run(textUpdate("Qo'lda yozilgan matn.\n\nIkkinchi abzats."));
    const mid = deps.bot.last().message_id;
    expect(deps.bot.last().text).toContain("3/4 · 📂 Kategoriyani tanlang");
    await press("k:1:1");
    expect(deps.bot.last().text).toContain("4/4 · 🖼 Rasm yuboring");
    expect((await post()).status).toBe(S.DRAFTING);

    // photos: one single + a 3-photo album delivered in PARALLEL
    for (const u of ["s1", "a1", "a2", "a3"]) deps.bot.addPhoto(`${u}_l`, JPEG());
    await run(photoUpdate("s1"));
    expect(deps.bot.last().text).toContain("✅ Rasm qabul qilindi.");
    const before = deps.bot.messages.length;
    await Promise.all(["a1", "a2", "a3"].map((u) => run(photoUpdate(u, ADMIN, { media_group_id: "ALB" }))));
    expect(deps.bot.messages.length - before).toBe(1); // ONE reply for the whole album
    expect(imagesOf((await post()).media)).toHaveLength(4);
    await run(photoUpdate("s1"));
    expect(deps.bot.last().text).toContain("ℹ️ Bu rasm allaqachon qo'shilgan.");

    await press("dn:1");
    expect(deps.bot.last().text).toContain("📋 Postni tekshiring");
    expect(deps.bot.groups).toHaveLength(1); // previews
    expect(deps.bot.groups[0]!.media.map((m) => m.caption)).toEqual(["№1", "№2", "№3", "№4"]);
    await press("ok:1");
    const call = deps.site.publishCalls[0]!;
    expect(call).toMatchObject({ title: "Qo'lda yozilgan sarlavha", category: "news", idempotencyKey: expect.stringMatching(/^tg:new:[0-9a-f]{32}$/), mediaGroupId: null });
    expect(call.images).toHaveLength(4);
    expect((await post()).status).toBe(S.SENT);
    expect(mid).toBeGreaterThan(0);
  });

  it("text is not accepted at the image step; photo outside /new is refused; max 10 images", async () => {
    await run(photoUpdate("zz"));
    expect(deps.bot.last().text).toContain("avval /new orqali yangi post yarating");
    await run(textUpdate("/new")); await run(textUpdate("Sarlavha uchun matn")); await run(textUpdate("Matn")); await press("k:1:1");
    await run(textUpdate("hello?"));
    expect(deps.bot.last().text).toContain("🖼 Hozir rasm yuboring");
    for (let i = 0; i < 11; i++) await run(photoUpdate(`m${i}`));
    expect(deps.bot.last().text).toContain("⚠️ Maksimal 10 ta rasm qabul qilinadi");
    expect(imagesOf((await post()).media)).toHaveLength(10);
  });

  it("without images the flow still works; cancel and back behave", async () => {
    await run(textUpdate("/new")); await run(textUpdate("Faqat matnli post")); await run(textUpdate("Matn matn"));
    await press("b:1"); // back from category -> text step
    expect(deps.bot.last().text).toContain("2/4");
    await run(textUpdate("Yangi matn"));
    await press("k:1:2");
    expect(deps.bot.buttons(deps.bot.last())).toEqual(["dn:1", "x:1"]);
    await press("dn:1");
    await press("ok:1");
    expect(deps.site.publishCalls[0]!.images).toHaveLength(0);
    expect((await post()).status).toBe(S.SENT);
  });

  it("validation of new-post input", async () => {
    await run(textUpdate("/new"));
    await run(textUpdate("x".repeat(201)));
    expect(deps.bot.last().text).toContain("Sarlavha 201 belgi");
    expect((await post()).title).toBe("");
    await run(textUpdate("Normal sarlavha"));
    await run(textUpdate("y".repeat(20001)));
    expect(deps.bot.last().text).toContain("Matn 20001 belgi");
  });

  it("a stranger cannot type into the admin's draft", async () => {
    await run(textUpdate("/new"));
    await run(textUpdate("Hijack title", STRANGER));
    expect((await post()).title).toBe("");
  });
});
