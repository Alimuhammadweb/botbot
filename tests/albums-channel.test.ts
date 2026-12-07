import { beforeEach, describe, expect, it } from "vitest";
import { handleUpdate } from "@/bot/handlers/router";
import { addAlbumPart, albumParts } from "@/bot/db/albums";
import { finalizeAlbum, finalizeIfQuiet, sweepAlbums } from "@/bot/services/albums";
import { runMaintenance } from "@/bot/services/maintenance";
import { getPrisma } from "@/lib/prisma";
import * as S from "@/bot/db/types";
import { imagesOf, imageEntry } from "@/services/media";
import { ADMIN, CHANNEL, callbackUpdate, channelPost, makeDeps, photoSizes, resetDb } from "./helpers";

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let deps: ReturnType<typeof makeDeps>;
const run = (u: Parameters<typeof handleUpdate>[1]) => handleUpdate(deps, u);
const albumMsg = (id: number, extra: Record<string, unknown> = {}) =>
  channelPost({ message_id: id, media_group_id: "G1", photo: photoSizes(`ph${id}`), ...extra });
const posts = () => getPrisma().post.findMany({ orderBy: { id: "asc" } });

beforeEach(async () => {
  await resetDb();
  deps = makeDeps({ sleep: realSleep }); // ALBUM_QUIET_SECONDS=0.15 (tests/setup.ts)
});

describe("albums (serverless collector)", () => {
  it("parts delivered in PARALLEL (any order) become ONE post with all images and ONE notification", async () => {
    await Promise.all([albumMsg(103), albumMsg(101, { caption: "Albom sarlavhasi\nAlbom matni" }), albumMsg(105), albumMsg(102), albumMsg(104)].map(run));
    const rows = await posts();
    expect(rows).toHaveLength(1);
    const p = rows[0]!;
    expect([p.externalId, p.mediaGroupId, p.title, p.content, p.messageId]).toEqual([`${CHANNEL}:mg:G1`, "G1", "Albom sarlavhasi", "Albom matni", 101]);
    expect(imagesOf(p.media).map((i) => i.file_unique_id)).toEqual(["ph101", "ph102", "ph103", "ph104", "ph105"]);
    expect(deps.bot.messages.filter((m) => m.text.includes("Yangi post aniqlandi"))).toHaveLength(1);
    expect(deps.bot.groups[0]!.media.map((m) => m.caption)).toEqual(["№1", "№2", "№3", "№4", "№5"]);
    expect(await albumParts(CHANNEL, "G1")).toHaveLength(0); // parts cleaned
  });

  it("parts arriving a bit apart (staggered) are still one album", async () => {
    const jobs: Promise<unknown>[] = [];
    for (let i = 1; i <= 4; i++) { jobs.push(run(albumMsg(200 + i, i === 1 ? { caption: "Kechikkan albom\nMatn" } : {}))); await realSleep(60); }
    await Promise.all(jobs);
    expect(await posts()).toHaveLength(1);
    expect(imagesOf((await posts())[0]!.media)).toHaveLength(4);
  });

  it("racing finalizers create exactly one post and one announcement", async () => {
    for (const id of [301, 302]) await addAlbumPart({ chatId: CHANNEL, mediaGroupId: "G9", messageId: id, text: id === 301 ? "Poyga sarlavhasi\nMatn" : "", image: imageEntry(photoSizes(`r${id}`) as never, id), unsupported: null, sourceTitle: "K", msgDate: null });
    await Promise.all([finalizeAlbum(deps, CHANNEL, "G9"), finalizeAlbum(deps, CHANNEL, "G9"), finalizeAlbum(deps, CHANNEL, "G9")]);
    expect(await posts()).toHaveLength(1);
    expect(deps.bot.messages.filter((m) => m.text.includes("Yangi post aniqlandi"))).toHaveLength(1);
  });

  it("a late part is merged into the still-pending post and the admin message is refreshed", async () => {
    await run(albumMsg(401, { caption: "Kech qism sarlavhasi\nMatn" }));
    const mid = deps.bot.last().message_id;
    expect(imagesOf((await posts())[0]!.media)).toHaveLength(1);
    await run(albumMsg(402));
    expect(await posts()).toHaveLength(1);
    expect(imagesOf((await posts())[0]!.media)).toHaveLength(2);
    expect(deps.bot.messages.find((m) => m.message_id === mid)!.text).toContain("🖼 Rasmlar: 2 ta");
  });

  it("a late part for a post already under review only warns the admin (the image is not added)", async () => {
    await run(albumMsg(501, { caption: "Ko'rib chiqilayotgan\nMatn" }));
    await run(callbackUpdate("y:1", deps.bot.last().message_id));
    await run(albumMsg(502));
    expect(imagesOf((await posts())[0]!.media)).toHaveLength(1);
    expect(deps.bot.textsTo()).toContain("⚠️ #1 albomiga kech 1 ta rasm keldi, lekin post allaqachon ko'rib chiqilmoqda — yangi rasmlar qo'shilmadi.");
  });

  it("finalizeIfQuiet waits for the quiet period; the sweep recovers abandoned groups", async () => {
    await addAlbumPart({ chatId: CHANNEL, mediaGroupId: "G7", messageId: 601, text: "Tiklangan albom\nMatn", image: imageEntry(photoSizes("s1") as never, 601), unsupported: null, sourceTitle: "K", msgDate: null });
    expect(await finalizeIfQuiet(deps, CHANNEL, "G7")).toBe(false); // too fresh
    expect(await sweepAlbums(deps)).toBe(0);
    await realSleep(1200); // quiet(0.15)+1000
    expect(await sweepAlbums(deps)).toBe(1);
    expect(await posts()).toHaveLength(1);
    expect(await albumParts(CHANNEL, "G7")).toHaveLength(0);
  });

  it("an album that never goes quiet is finalized after the max wait (ALBUM_MAX_WAIT_SECONDS)", async () => {
    deps = makeDeps({ sleep: realSleep, env: { ALBUM_QUIET_SECONDS: "60", ALBUM_MAX_WAIT_SECONDS: "1" } });
    const t0 = Date.now();
    await run(albumMsg(701, { caption: "Uzoq albom sarlavhasi\nMatn" }));
    expect(Date.now() - t0).toBeLessThan(3000); // waited ~1 s, not 60 s
    expect(await posts()).toHaveLength(1);
  });

  it("album of unsupported media only -> admin warning, no post", async () => {
    await run(channelPost({ message_id: 801, media_group_id: "V", video: { file_id: "v" } }));
    expect(await posts()).toHaveLength(0);
    expect(deps.bot.last().text).toContain("qo'llab-quvvatlanmaydigan post (video)");
  });
});

describe("channel posts", () => {
  it("text-only post: title/content split, no preview, admin notified", async () => {
    await run(channelPost({ message_id: 1, text: "Bu juda uzun post\n" + "Matn ".repeat(400) }));
    const p = (await posts())[0]!;
    expect(p.content).toBe("Matn ".repeat(400).trim()); // large text kept completely
    expect(deps.bot.photos).toHaveLength(0);
    expect(deps.bot.last().text).toContain("📝 " + "Matn ".repeat(400).trim().slice(0, 700).trimEnd() + "…");
  });

  it("a single photo with caption gets a preview and the image is stored", async () => {
    await run(channelPost({ message_id: 2, caption: "Rasm sarlavhasi\nIzoh", photo: photoSizes("one") }));
    expect(deps.bot.photos[0]).toMatchObject({ chat_id: ADMIN, photo: "one_l", caption: "№1" });
    expect(imagesOf((await posts())[0]!.media)).toHaveLength(1);
  });

  it("the same channel message twice (Telegram retry) creates one post and one notification", async () => {
    const u = channelPost({ message_id: 3, text: "Takroriy post sarlavhasi\nMatn" });
    await run(u); await run(channelPost({ message_id: 3, text: "Takroriy post sarlavhasi\nMatn" }));
    expect(await posts()).toHaveLength(1);
    expect(deps.bot.messages.filter((m) => m.text.includes("Yangi post"))).toHaveLength(1);
  });

  it("SOURCE_CHANNEL_ID filter: other channels are ignored, the source accepted (id and @username)", async () => {
    deps = makeDeps({ env: { SOURCE_CHANNEL_ID: String(CHANNEL) } });
    await run(channelPost({ message_id: 1, text: "Boshqa kanal posti\nMatn" }, -100999));
    expect(await posts()).toHaveLength(0);
    await run(channelPost({ message_id: 2, text: "Bizning kanal posti\nMatn" }));
    expect(await posts()).toHaveLength(1);
    deps = makeDeps({ env: { SOURCE_CHANNEL_ID: "@MyChan" } });
    await run(channelPost({ message_id: 3, text: "Username orqali post\nMatn" }, -100555) );
    expect(await posts()).toHaveLength(1);
    const u = channelPost({ message_id: 4, text: "Username orqali kelgan\nMatn" }, -100555);
    (u.channel_post as { chat: Record<string, unknown> }).chat.username = "mychan";
    await run(u);
    expect(await posts()).toHaveLength(2);
  });

  it.each(["video", "animation", "audio", "voice", "video_note", "document", "sticker", "poll"])("unsupported %s without text is reported, not stored", async (kind) => {
    await run(channelPost({ message_id: 9, [kind]: { file_id: "x" } }));
    expect(await posts()).toHaveLength(0);
    expect(deps.bot.last().text).toContain("e'tiborsiz qoldirildi");
  });

  it("video WITH a caption keeps the text and tells the admin the media was ignored", async () => {
    await run(channelPost({ message_id: 10, caption: "Videoli post sarlavhasi\nMatn", video: { file_id: "v" } }));
    const p = (await posts())[0]!;
    expect(p.notes).toContain("video");
    expect(deps.bot.last().text).toContain("⚠️ Qo'llab-quvvatlanmaydigan media (video)");
  });

  it("if the admin cannot be notified the post is stored and the maintenance sweep delivers it later", async () => {
    deps.bot.failSend = true;
    await run(channelPost({ message_id: 11, text: "Yetkazilmagan post sarlavhasi\nMatn" }));
    expect((await posts())[0]!.adminMessageId).toBeNull();
    deps.bot.failSend = false;
    const r1 = await runMaintenance(deps);
    expect(r1.announced).toBe(0); // too fresh: could still be in flight
    await getPrisma().post.updateMany({ data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
    expect((await runMaintenance(deps)).announced).toBe(1);
    expect((await posts())[0]!.adminMessageId).not.toBeNull();
    expect((await runMaintenance(deps)).announced).toBe(0);
  });
});

describe("maintenance", () => {
  it("recovers stuck 'sending' posts, is throttled across calls and purges old update ids", async () => {
    await run(channelPost({ message_id: 1, text: "Yuborilayotgan post\nMatn" }));
    await getPrisma().post.update({ where: { id: 1 }, data: { status: S.SENDING, updatedAt: new Date(Date.now() - 20 * 60_000) } });
    const first = await runMaintenance(deps, { throttleMs: 60_000 });
    expect([first.ran, first.recoveredSending]).toEqual([true, 1]);
    expect((await posts())[0]!.status).toBe(S.FAILED);
    expect((await runMaintenance(deps, { throttleMs: 60_000 })).ran).toBe(false);
  });
  it("a single failing step does not stop the others", async () => {
    deps.bot.sendMessage = async () => { throw new Error("tg down"); };
    await getPrisma().post.create({ data: { externalId: "x:1", title: "T", content: "C", createdAt: new Date(Date.now() - 10 * 60_000) } });
    await getPrisma().post.create({ data: { externalId: "x:2", title: "T", content: "C", status: S.SENDING, updatedAt: new Date(Date.now() - 20 * 60_000) } });
    const r = await runMaintenance(deps);
    expect(r.recoveredSending).toBe(1);
    expect(r.announced).toBe(0);
  });
});
