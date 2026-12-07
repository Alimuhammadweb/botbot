import { afterAll, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSqlite } from "@/migration/sqlite-import";
import { getPrisma } from "@/lib/prisma";
import { createDraft } from "@/bot/db/posts";
import { resetDb } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "legacy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function legacy(): string {
  const path = join(dir, `bot-${Math.random().toString(36).slice(2)}.sqlite3`);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, external_id TEXT NOT NULL UNIQUE, chat_id INTEGER, message_id INTEGER,
      title TEXT NOT NULL, content TEXT NOT NULL, media TEXT, status TEXT NOT NULL DEFAULT 'pending', admin_message_id INTEGER, site_ref TEXT,
      last_error TEXT, media_group_id TEXT, source_title TEXT, source_date TEXT, edited_title TEXT, edited_content TEXT, language TEXT,
      category_key TEXT, cover_index INTEGER NOT NULL DEFAULT 0, excluded_images TEXT, admin_id INTEGER, article_id INTEGER, article_status TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE admin_state (admin_id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, action TEXT NOT NULL, chat_id INTEGER, message_id INTEGER, updated_at TEXT NOT NULL);
    CREATE TABLE album_parts (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, media_group_id TEXT NOT NULL, message_id INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '', image TEXT, unsupported TEXT, source_title TEXT, msg_date TEXT, received_at TEXT NOT NULL, UNIQUE(chat_id, media_group_id, message_id));
  `);
  const ins = db.prepare(`INSERT INTO posts (id, external_id, chat_id, message_id, title, content, media, status, admin_message_id, category_key, cover_index, excluded_images, admin_id, article_id, article_status, attempts, idempotency_key, source_date, created_at, updated_at)
    VALUES (@id,@external_id,@chat_id,@message_id,@title,@content,@media,@status,@amid,@cat,@cover,@excl,@admin,@art,@astat,@att,@idem,@sdate,@c,@u)`);
  const base = { message_id: 1, media: null, amid: null, cat: null, cover: 0, excl: null, admin: null, art: null, astat: null, att: 0, sdate: "2026-01-02T03:04:05+00:00", c: "2026-01-02T03:04:06+00:00", u: "2026-01-02T03:05:00+00:00" };
  ins.run({ ...base, id: 5, external_id: "-1002392250915:5", chat_id: -1002392250915, title: "Beshinchi — «post»", content: "Matn\nikki qator ’ʻ", status: "sent", admin: 7723562304, art: 321, astat: "PUBLISHED", att: 1, cat: "news", idem: "tg:-1002392250915:5", media: JSON.stringify({ type: "album", images: [{ message_id: 5, file_unique_id: "u", sizes: [{ file_id: "f", width: 1, height: 1 }] }] }), excl: "[1,3]", cover: 2 });
  ins.run({ ...base, id: 9, external_id: "new:abc", chat_id: 7723562304, title: "Qo'lda", content: "x", status: "failed", idem: "tg:new:abc", admin: 7723562304 });
  db.prepare("INSERT INTO admin_state VALUES (7723562304, 9, 'new_images', 7723562304, NULL, '2026-01-02T00:00:00+00:00')").run();
  db.prepare("INSERT INTO album_parts (chat_id, media_group_id, message_id, text, image, received_at) VALUES (-100, 'g', 3, 'cap', '{\"message_id\":3,\"file_unique_id\":\"z\",\"sizes\":[]}', '2026-01-02T00:00:00+00:00')").run();
  db.close();
  return path;
}

beforeEach(resetDb);

describe("SQLite -> PostgreSQL import", () => {
  it("dry run writes nothing", async () => {
    const r = await importSqlite(getPrisma(), legacy(), { dryRun: true });
    expect(r.sqlite).toEqual({ posts: 2, admin_state: 1, album_parts: 1 });
    expect(await getPrisma().post.count()).toBe(0);
  });

  it("preserves ids, types, JSON, dates and big integers", async () => {
    const r = await importSqlite(getPrisma(), legacy());
    expect(r.inserted).toEqual({ posts: 2, admin_state: 1, album_parts: 1 });
    const p = (await getPrisma().post.findUnique({ where: { id: 5 } }))!;
    expect(Number(p.chatId)).toBe(-1002392250915);
    expect(Number(p.adminId)).toBe(7723562304);
    expect([p.title, p.content]).toEqual(["Beshinchi — «post»", "Matn\nikki qator ’ʻ"]);
    expect([p.status, p.articleId, p.articleStatus, p.categoryKey, p.coverIndex, p.attempts]).toEqual(["sent", 321, "PUBLISHED", "news", 2, 1]);
    expect(p.excludedImages).toEqual([1, 3]);
    expect((p.media as { images: unknown[] }).images).toHaveLength(1);
    expect(p.sourceDate!.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(p.createdAt.toISOString()).toBe("2026-01-02T03:04:06.000Z");
    expect(p.idempotencyKey).toBe("tg:-1002392250915:5");
    const st = (await getPrisma().adminState.findFirst())!;
    expect([Number(st.adminId), st.postId, st.action]).toEqual([7723562304, 9, "new_images"]);
    expect(await getPrisma().albumPart.count()).toBe(1);
  });

  it("is idempotent and never overwrites by default; --upsert refreshes existing rows", async () => {
    const path = legacy();
    await importSqlite(getPrisma(), path);
    await getPrisma().post.update({ where: { id: 5 }, data: { title: "changed in PG" } });
    const again = await importSqlite(getPrisma(), path);
    expect(again.inserted).toEqual({ posts: 0, admin_state: 0, album_parts: 0 });
    expect((await getPrisma().post.findUnique({ where: { id: 5 } }))!.title).toBe("changed in PG");
    const up = await importSqlite(getPrisma(), path, { upsert: true });
    expect(up.updated.posts).toBe(2);
    expect((await getPrisma().post.findUnique({ where: { id: 5 } }))!.title).toBe("Beshinchi — «post»");
    expect(await getPrisma().post.count()).toBe(2);
  });

  it("moves the id sequence past the imported ids (new posts never collide)", async () => {
    await importSqlite(getPrisma(), legacy());
    const next = await createDraft(1001, 1001);
    expect(next.id).toBe(10);
  });

  it("never deletes data that only exists in PostgreSQL", async () => {
    const extra = await createDraft(1001, 1001); // id 1
    await importSqlite(getPrisma(), legacy());
    expect(await getPrisma().post.findUnique({ where: { id: extra.id } })).not.toBeNull();
    expect(await getPrisma().post.count()).toBe(3);
  });
});
