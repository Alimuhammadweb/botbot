import { describe, expect, it, vi } from "vitest";
import { ApiError, createSiteClient, type PublishParams } from "@/services/website-api";
import { testConfig } from "./helpers";
import { JPEG } from "./helpers";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const OK = { ok: true, articleId: 77, status: "PUBLISHED", published: true, images: 1, title: "T", url: "https://site.test/uz/a" };

const params = (over: Partial<PublishParams> = {}): PublishParams => ({
  text: "Matn", title: "Sarlavha", category: "news", images: [{ filename: "photo_1.jpg", mime: "image/jpeg", data: JPEG(50) }],
  coverIndex: 0, mediaGroupId: "g1", idempotencyKey: "tg:1:2", telegramUserId: 1001, ...over,
});

function client(responses: (Response | Error)[], env: Record<string, string | undefined> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...responses];
  const fetchImpl = vi.fn(async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift();
    if (!next) throw new Error("no more fake responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleeps: number[] = [];
  const site = createSiteClient(testConfig(env), { fetch: fetchImpl as unknown as typeof fetch, sleep: async (ms) => void sleeps.push(ms) });
  return { site, calls, sleeps };
}

describe("publishPost", () => {
  it("sends multipart with Bearer auth, Idempotency-Key and the admin id", async () => {
    const { site, calls } = client([json(OK)]);
    const result = await site.publishPost(params());
    expect(result).toMatchObject({ articleId: 77, duplicate: false, status: "PUBLISHED", published: true, images: 1, url: "https://site.test/uz/a" });
    const { url, init } = calls[0]!;
    expect(url).toBe("https://site.test/api/bot/posts");
    expect(init.method).toBe("POST");
    const h = init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer api-secret-xyz-987");
    expect(h["Idempotency-Key"]).toBe("tg:1:2");
    expect(h["X-Telegram-User-Id"]).toBe("1001");
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(["text", "title", "category", "media_group_id", "cover_index", "images"]);
    expect(form.get("category")).toBe("news");
    const file = form.get("images") as File;
    expect(file.name).toBe("photo_1.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(file.size).toBe(50);
  });

  it("omits cover_index and media_group_id when there are no images / no group", async () => {
    const { site, calls } = client([json({ ...OK, images: 0 })]);
    await site.publishPost(params({ images: [], mediaGroupId: null }));
    expect([...(calls[0]!.init.body as FormData).keys()]).toEqual(["text", "title", "category"]);
  });

  it("409 with articleId is a successful duplicate", async () => {
    const { site } = client([json({ error: "conflict", articleId: 5 }, 409)]);
    expect(await site.publishPost(params())).toMatchObject({ articleId: 5, duplicate: true, published: true });
  });

  it("retries transient failures with the SAME idempotency key (503 then success)", async () => {
    const { site, calls, sleeps } = client([json({}, 503), json(OK)]);
    const r = await site.publishPost(params());
    expect(r.articleId).toBe(77);
    expect(calls).toHaveLength(2);
    expect((calls[1]!.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("tg:1:2");
    expect(sleeps).toEqual([1000]);
  });

  it("429 honours Retry-After (capped at 15 s)", async () => {
    const { site, sleeps } = client([json({}, 429, { "retry-after": "99" }), json(OK)]);
    await site.publishPost(params());
    expect(sleeps).toEqual([15000]);
  });

  it("gives up after max attempts and maps the status to a readable error", async () => {
    const { site, calls } = client([json({}, 500), json({}, 502), json({}, 503)]);
    await expect(site.publishPost(params())).rejects.toThrow(/Сайтда ички хато \(503\)/);
    expect(calls).toHaveLength(3);
  });

  it("network errors and timeouts are retried then reported", async () => {
    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    const { site } = client([timeout, new TypeError("fetch failed"), timeout]);
    const err = (await site.publishPost(params()).catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("timeout");
    expect(err.retryable).toBe(true);
  });

  it.each([
    [400, {}, /Сўров нотўғри \(400\)/],
    [401, {}, /API калити қабул қилинмади/],
    [403, { error: "forbidden" }, /TELEGRAM_ADMIN_IDS/],
    [404, {}, /топилмади \(404\)/],
    [413, {}, /\(413\)/],
    [422, { error: "unknown_category" }, /Танланган категория/],
    [422, { error: "too_large" }, /Расм ҳажми сайт чегарасидан ошди/],
    [422, { error: "unsupported_type" }, /JPEG, PNG, WebP/],
  ])("HTTP %i is mapped to the original message", async (status, body, re) => {
    const { site, calls } = client([json(body, status)]);
    await expect(site.publishPost(params())).rejects.toThrow(re);
    expect(calls).toHaveLength(1); // 4xx is never retried
  });

  it("401 with a non-JSON body hints at Deployment Protection", async () => {
    const { site } = client([new Response("<html>login</html>", { status: 401 })]);
    await expect(site.publishPost(params())).rejects.toThrow(/Deployment Protection/);
  });

  it("2xx without ok:true / articleId is a retryable protocol error", async () => {
    const { site } = client([json({ hello: "world" })]);
    const err = (await site.publishPost(params()).catch((e) => e)) as ApiError;
    expect(err.message).toMatch(/кутилган JSON жавобини/);
    expect(err.retryable).toBe(true);
  });

  it("success requires the site to confirm PUBLISHED", async () => {
    const { site } = client([json({ ...OK, status: "DRAFT", published: false })]);
    await expect(site.publishPost(params())).rejects.toThrow(/нашр қилмади \(ҳолат: DRAFT\)/);
  });

  it("follows a same-origin 308 (multipart rebuilt) and remembers it", async () => {
    const { site, calls } = client([
      new Response(null, { status: 308, headers: { location: "/api/v2/posts" } }),
      json(OK),
      json(OK),
    ]);
    await site.publishPost(params());
    expect(calls[1]!.url).toBe("https://site.test/api/v2/posts");
    expect(calls[1]!.init.body).not.toBe(calls[0]!.init.body); // fresh FormData per hop
    await site.publishPost(params());
    expect(calls[2]!.url).toBe("https://site.test/api/v2/posts"); // memoised
  });

  it("never follows cross-origin or 301/302 redirects (secret must not leak)", async () => {
    const a = client([new Response(null, { status: 307, headers: { location: "https://evil.test/x" } })]);
    await expect(a.site.publishPost(params())).rejects.toThrow(/бошқа манзилга йўналтирди/);
    expect(a.calls).toHaveLength(1);
    const b = client([new Response(null, { status: 302, headers: { location: "/x" } })]);
    await expect(b.site.publishPost(params())).rejects.toThrow(/302 редирект/);
  });

  it("stops retrying when the publish deadline is reached", async () => {
    let t = 1_000_000;
    const queue = [json({}, 503), json(OK)];
    const site = createSiteClient(testConfig(), {
      fetch: (async () => queue.shift()) as unknown as typeof fetch,
      sleep: async () => void (t += 60_000),
      now: () => t,
    });
    const err = (await site.publishPost(params({ deadline: t + 10_000 })).catch((e) => e)) as ApiError;
    expect(err.code).toBe("timeout");
  });

  it("never puts the API secret into error text or detail", async () => {
    const { site } = client([json({ message: "Bearer api-secret-xyz-987 rejected" }, 400)]);
    const err = (await site.publishPost(params()).catch((e) => e)) as ApiError;
    expect(err.message).not.toContain("api-secret-xyz-987");
    expect(err.detail).not.toContain("api-secret-xyz-987");
  });
});

describe("fetchCategories", () => {
  it("GET ?lang=uz, parses categories, skips malformed entries", async () => {
    const { site, calls } = client([
      json({ ok: true, categories: [{ id: 1, key: "news", order: 2, names: { uz: "Янгилик" } }, { id: "2", key: "soc", name: "Жамият" }, { key: "noid" }, { id: 3 }] }),
    ]);
    const cats = await site.fetchCategories();
    expect(calls[0]!.url).toBe("https://site.test/api/bot/categories?lang=uz");
    expect(calls[0]!.init.method).toBe("GET");
    expect(cats.map((c) => [c.id, c.key, c.name("uz")])).toEqual([[1, "news", "Янгилик"], [2, "soc", "Жамият"]]);
  });
  it("unexpected body -> readable error", async () => {
    const { site } = client([json({ ok: false })]);
    await expect(site.fetchCategories()).rejects.toThrow(/CATEGORIES_URL/);
  });
  it("HTTP error uses the categories wording", async () => {
    const { site } = client([json({}, 404)]);
    await expect(site.fetchCategories()).rejects.toThrow(/Kategoriyalar API манзили топилмади/);
  });
});
