/** Real HTTP between createSiteClient and a local server: proves the multipart wire format end to end. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSiteClient } from "@/services/website-api";
import { JPEG, PNG, testConfig } from "./helpers";

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; fields: Record<string, string>; files: { name: string; type: string; size: number; first: number[] }[] }
let server: http.Server;
let base: string;
let seen: Seen[] = [];
let mode: "ok" | "flaky" | "redirect" = "ok";
let hits = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      hits++;
      const body = Buffer.concat(chunks);
      const entry: Seen = { method: req.method!, url: req.url!, headers: req.headers, fields: {}, files: [] };
      if (req.method === "POST" && body.length) {
        const form = await new Response(body, { headers: { "content-type": req.headers["content-type"] as string } }).formData();
        for (const [k, v] of form.entries()) {
          if (typeof v === "string") entry.fields[k] = v;
          else entry.files.push({ name: v.name, type: v.type, size: v.size, first: [...new Uint8Array(await v.arrayBuffer()).slice(0, 4)] });
        }
      }
      seen.push(entry);
      const json = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url!.startsWith("/api/bot/categories")) return json(200, { ok: true, categories: [{ id: 1, key: "news", order: 1, names: { uz: "Янгиликлар" } }] });
      if (mode === "redirect" && req.url === "/api/bot/posts") { res.writeHead(308, { location: "/api/v2/posts" }); return void res.end(); }
      if (mode === "flaky" && hits < 3) return json(503, { error: "busy" });
      json(200, { ok: true, articleId: 4242, status: "PUBLISHED", published: true, images: entry.files.length, title: entry.fields.title, url: "https://site/x" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const client = () => createSiteClient(testConfig({ WEBSITE_API_URL: `${base}/api/bot/posts` }), { sleep: async () => undefined });
const params = { text: "Matn", title: "Sarlavha", category: "news", coverIndex: 1, mediaGroupId: "grp", idempotencyKey: "tg:1:2", telegramUserId: 1001,
  images: [{ filename: "photo_1.jpg", mime: "image/jpeg", data: JPEG(300) }, { filename: "photo_2.png", mime: "image/png", data: PNG(200) }] };

describe("multipart over a real socket", () => {
  it("sends fields, files, auth and idempotency headers exactly as the Python bot did", async () => {
    seen = []; mode = "ok"; hits = 0;
    const r = await client().publishPost(params);
    expect(r).toMatchObject({ articleId: 4242, images: 2, status: "PUBLISHED" });
    const s = seen[0]!;
    expect(s.method).toBe("POST");
    expect(s.headers.authorization).toBe("Bearer api-secret-xyz-987");
    expect(s.headers["idempotency-key"]).toBe("tg:1:2");
    expect(s.headers["x-telegram-user-id"]).toBe("1001");
    expect(s.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(s.fields).toEqual({ text: "Matn", title: "Sarlavha", category: "news", media_group_id: "grp", cover_index: "1" });
    expect(s.files).toEqual([
      { name: "photo_1.jpg", type: "image/jpeg", size: 300, first: [0xff, 0xd8, 0xff, 0xe0] },
      { name: "photo_2.png", type: "image/png", size: 200, first: [0x89, 0x50, 0x4e, 0x47] },
    ]);
  });

  it("keeps Cyrillic / Uzbek characters and very long text intact", async () => {
    seen = []; mode = "ok"; hits = 0;
    const text = "Ўзбекча матн ’ʻ «» — " + "x".repeat(19_000);
    await client().publishPost({ ...params, images: [], text, title: "Сарлавҳа ўзбек" });
    expect(seen[0]!.fields.text).toBe(text);
    expect(seen[0]!.fields.title).toBe("Сарлавҳа ўзбек");
    expect("cover_index" in seen[0]!.fields).toBe(false);
  });

  it("retries a 503 with the same idempotency key over the wire", async () => {
    seen = []; mode = "flaky"; hits = 0;
    await client().publishPost(params);
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((s) => s.headers["idempotency-key"]))).toEqual(new Set(["tg:1:2"]));
    expect(seen.every((s) => s.files.length === 2)).toBe(true); // the body is rebuilt for every attempt
  });

  it("follows a same-origin 308 and re-sends the full multipart body", async () => {
    seen = []; mode = "redirect"; hits = 0;
    await client().publishPost(params);
    expect(seen.map((s) => s.url)).toEqual(["/api/bot/posts", "/api/v2/posts"]);
    expect(seen[1]!.files).toHaveLength(2);
    expect(seen[1]!.headers.authorization).toBe("Bearer api-secret-xyz-987");
  });

  it("GET categories sends Bearer auth and lang=uz", async () => {
    seen = []; mode = "ok";
    const cats = await client().fetchCategories();
    expect(cats[0]!.name("uz")).toBe("Янгиликлар");
    expect(seen[0]!.url).toBe("/api/bot/categories?lang=uz");
    expect(seen[0]!.headers.authorization).toBe("Bearer api-secret-xyz-987");
  });
});
