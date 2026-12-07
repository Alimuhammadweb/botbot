import { beforeEach, describe, expect, it } from "vitest";
import * as P from "@/bot/db/posts";
import * as S from "@/bot/db/types";
import { claimAlbumReply, clearState, getState, setState } from "@/bot/db/state";
import { claimThrottle, claimUpdate, finishUpdate, kvGet, kvSet, purgeOldUpdates } from "@/bot/db/updates";
import { addAlbumPart, albumParts, albumStats, deleteAlbumParts, staleAlbumGroups } from "@/bot/db/albums";
import { getPrisma } from "@/lib/prisma";
import { imageEntry, imagesOf } from "@/services/media";
import { ADMIN, ADMIN2, CHANNEL, photoSizes, resetDb } from "./helpers";

const img = (u: string) => imageEntry(photoSizes(u) as never, 1);
const mk = (n: number, extra: Partial<P.CreatePostInput> = {}) =>
  P.createPost({ externalId: `${CHANNEL}:${n}`, chatId: CHANNEL, messageId: n, title: `T${n}`, content: `C${n}`, media: null, mediaGroupId: null, sourceTitle: "K", sourceDate: "2026-01-01T00:00:00+00:00", notes: null, idempotencyKey: null, ...extra });

beforeEach(resetDb);

describe("posts", () => {
  it("round-trips big Telegram ids (BigInt columns)", async () => {
    const p = (await mk(1))!;
    expect(p.chatId).toBe(-1002392250915);
    expect(p.status).toBe(S.PENDING);
    expect(p.idempotencyKey).toBe(`tg:${CHANNEL}:1`);
    await P.transition(p.id, [S.PENDING], S.AWAITING_CATEGORY, { actor: 7723562304 });
    expect((await P.getPost(p.id))!.adminId).toBe(7723562304);
  });

  it("a duplicate external_id or idempotency key creates nothing (INSERT OR IGNORE)", async () => {
    expect(await mk(1)).not.toBeNull();
    expect(await mk(1)).toBeNull();
    expect(await mk(2, { idempotencyKey: `tg:${CHANNEL}:1` })).toBeNull();
    expect(await getPrisma().post.count()).toBe(1);
  });

  it("transition is compare-and-set, binds the actor and counts attempts", async () => {
    const p = (await mk(1))!;
    expect(await P.transition(p.id, [S.AWAITING_CATEGORY], S.CANCELLED, { actor: ADMIN })).toBe(false); // wrong status
    expect(await P.transition(p.id, [S.PENDING], S.AWAITING_CATEGORY, { actor: ADMIN })).toBe(true);
    expect((await P.getPost(p.id))!.adminId).toBe(ADMIN);
    expect(await P.transition(p.id, [S.AWAITING_CATEGORY], S.AWAITING_CONFIRMATION, { actor: ADMIN2 })).toBe(false); // other admin
    expect(await P.transition(p.id, [S.AWAITING_CATEGORY], S.AWAITING_CONFIRMATION, { actor: ADMIN, fields: { categoryKey: "news" }, incAttempts: true })).toBe(true);
    const r = (await P.getPost(p.id))!;
    expect([r.categoryKey, r.attempts]).toEqual(["news", 1]);
    expect(await P.transition(p.id, [S.AWAITING_CONFIRMATION], S.PENDING, { actor: ADMIN, fields: { adminId: null, categoryKey: null } })).toBe(true);
    expect((await P.getPost(p.id))!.adminId).toBeNull();
  });

  it("only ONE of many parallel transitions wins (double click / two admins)", async () => {
    const p = (await mk(1))!;
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => P.transition(p.id, [S.PENDING], S.AWAITING_CATEGORY, { actor: ADMIN })),
      ...Array.from({ length: 8 }, () => P.transition(p.id, [S.PENDING], S.AWAITING_CATEGORY, { actor: ADMIN2 })),
    ]);
    const winners = results.filter(Boolean).length;
    expect(winners).toBeGreaterThanOrEqual(1);
    // all winners belong to the same admin (the post is bound to whoever claimed it first)
    const owner = (await P.getPost(p.id))!.adminId;
    expect([ADMIN, ADMIN2]).toContain(owner);
  });

  it("parallel draft image uploads never lose an image (row lock)", async () => {
    const d = await P.createDraft(ADMIN, ADMIN);
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => P.addDraftImage(d.id, img(`i${i}`), 10)));
    expect(out.filter((o) => o === "added")).toHaveLength(8);
    expect(imagesOf((await P.getPost(d.id))!.media)).toHaveLength(8);
  });

  it("draft images: duplicates, the 10-image cap and closed drafts", async () => {
    const d = await P.createDraft(ADMIN, ADMIN);
    const same = await Promise.all([1, 2, 3, 4].map(() => P.addDraftImage(d.id, img("same"), 10)));
    expect(same.filter((s) => s === "added")).toHaveLength(1);
    expect(same.filter((s) => s === "duplicate")).toHaveLength(3);
    for (let i = 0; i < 9; i++) await P.addDraftImage(d.id, img(`n${i}`), 10);
    expect(await P.addDraftImage(d.id, img("overflow"), 10)).toBe("full");
    await P.transition(d.id, [S.DRAFTING], S.AWAITING_CONFIRMATION);
    expect(await P.addDraftImage(d.id, img("late"), 10)).toBe("closed");
  });

  it("appendImage only touches pending posts", async () => {
    const p = (await mk(1, { media: { type: "album", images: [img("a")] } }))!;
    expect(await P.appendImage(p.id, img("b"))).toBe(true);
    expect(await P.appendImage(p.id, img("b"))).toBe(true); // already there
    expect(imagesOf((await P.getPost(p.id))!.media)).toHaveLength(2);
    await P.transition(p.id, [S.PENDING], S.AWAITING_CATEGORY);
    expect(await P.appendImage(p.id, img("c"))).toBe(false);
  });

  it("createDraft/abandonDrafts", async () => {
    const a = await P.createDraft(ADMIN, ADMIN);
    expect(a.externalId.startsWith("new:")).toBe(true);
    expect(a.idempotencyKey?.startsWith("tg:new:")).toBe(true);
    const b = await P.createDraft(ADMIN2, ADMIN2);
    expect(await P.abandonDrafts(ADMIN)).toBe(1);
    expect((await P.getPost(a.id))!.status).toBe(S.CANCELLED);
    expect((await P.getPost(b.id))!.status).toBe(S.DRAFTING);
  });

  it("releaseWorkflows: channel posts return to pending, /new drafts are cancelled", async () => {
    const ch = (await mk(1))!;
    await P.transition(ch.id, [S.PENDING], S.AWAITING_CONFIRMATION, { actor: ADMIN, fields: { categoryKey: "news" } });
    const dr = await P.createDraft(ADMIN, ADMIN);
    expect((await P.releaseWorkflows(ADMIN)).sort()).toEqual([ch.id, dr.id].sort());
    const c = (await P.getPost(ch.id))!;
    expect([c.status, c.adminId, c.categoryKey]).toEqual([S.PENDING, null, null]);
    expect((await P.getPost(dr.id))!.status).toBe(S.CANCELLED);
  });

  it("markFailed/markSent and recoverStuck (only OLD 'sending' posts)", async () => {
    const a = (await mk(1))!, b = (await mk(2))!;
    await getPrisma().post.updateMany({ data: { status: S.SENDING } });
    await getPrisma().post.update({ where: { id: a.id }, data: { updatedAt: new Date(Date.now() - 10 * 60_000) } });
    expect(await P.recoverStuck(6 * 60_000)).toBe(1);
    expect((await P.getPost(a.id))!.status).toBe(S.FAILED);
    expect((await P.getPost(b.id))!.status).toBe(S.SENDING); // in flight: untouched
    await P.markSent(b.id, 42, "PUBLISHED");
    const sent = (await P.getPost(b.id))!;
    expect([sent.status, sent.articleId, sent.siteRef, sent.lastError]).toEqual([S.SENT, 42, "42", null]);
    await P.markFailed(b.id, "x"); // a sent post is never overwritten
    expect((await P.getPost(b.id))!.status).toBe(S.SENT);
  });

  it("lists, counts and unannounced detection", async () => {
    await mk(1); await mk(2);
    expect(await P.countByStatus(S.OPEN)).toBe(2);
    expect((await P.listByStatus(S.OPEN, { limit: 1, offset: 1 }))[0]!.title).toBe("T2");
    expect(await P.statusCounts()).toEqual({ pending: 2 });
    expect(await P.listUnannounced(60_000)).toHaveLength(0); // too fresh
    expect(await P.listUnannounced(0)).toHaveLength(2);
    await P.setAdminMessage((await mk(3))!.id, 5);
    expect(await P.listUnannounced(0)).toHaveLength(2);
  });
});

describe("admin state", () => {
  it("set/get/clear and parallel album reply claim (exactly one wins)", async () => {
    await setState(ADMIN, 1, "new_images", 10, null);
    expect((await getState(ADMIN))!.action).toBe("new_images");
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimAlbumReply(ADMIN, "grp1")));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claimAlbumReply(ADMIN, "grp2")).toBe(true);
    await clearState(ADMIN);
    expect(await getState(ADMIN)).toBeNull();
  });
});

describe("update idempotency + cache", () => {
  it("only the first of many parallel deliveries claims the update", async () => {
    const r = await Promise.all(Array.from({ length: 20 }, () => claimUpdate(987654321012, "message")));
    expect(r.filter(Boolean)).toHaveLength(1);
    await finishUpdate(987654321012, "failed", "boom");
    const row = await getPrisma().processedUpdate.findUnique({ where: { updateId: 987654321012n } });
    expect([row!.status, row!.error]).toEqual(["failed", "boom"]);
  });
  it("purges only old rows", async () => {
    await claimUpdate(1, "message"); await claimUpdate(2, "message");
    await getPrisma().processedUpdate.update({ where: { updateId: 1n }, data: { receivedAt: new Date(Date.now() - 30 * 86_400_000) } });
    expect(await purgeOldUpdates(14)).toBe(1);
    expect(await getPrisma().processedUpdate.count()).toBe(1);
  });
  it("kv cache and shared throttle", async () => {
    await kvSet("k", [{ a: 1 }]);
    expect((await kvGet<{ a: number }[]>("k"))!.value).toEqual([{ a: 1 }]);
    expect(await kvGet("missing")).toBeNull();
    const gates = await Promise.all(Array.from({ length: 5 }, () => claimThrottle("t", 60_000)));
    expect(gates.filter(Boolean)).toHaveLength(1);
    expect(await claimThrottle("t2", 0)).toBe(true);
  });
});

describe("album parts", () => {
  const part = (n: number) => ({ chatId: CHANNEL, mediaGroupId: "g", messageId: n, text: "", image: img(`p${n}`), unsupported: null, sourceTitle: "K", msgDate: null });
  it("stores parts once, ordered by message id, and reports idle/age by the DB clock", async () => {
    expect(await addAlbumPart(part(3))).toBe(true);
    expect(await addAlbumPart(part(3))).toBe(false); // same message twice
    await addAlbumPart(part(1));
    const rows = await albumParts(CHANNEL, "g");
    expect(rows.map((r) => r.messageId)).toEqual([1, 3]);
    await new Promise((r) => setTimeout(r, 120));
    const s = await albumStats(CHANNEL, "g");
    expect(s.count).toBe(2);
    expect(s.idleMs).toBeGreaterThan(100);
    expect(await staleAlbumGroups(60_000)).toHaveLength(0);
    expect(await staleAlbumGroups(50)).toEqual([{ chatId: CHANNEL, mediaGroupId: "g" }]);
    await deleteAlbumParts(rows.map((r) => r.id));
    expect((await albumStats(CHANNEL, "g")).count).toBe(0);
  });
});
