import { describe, expect, it } from "vitest";
import { detectImageType, ImageError, imageEntry, imagesOf, prepareImages, previewFileId } from "@/services/media";
import { FakeBot, JPEG, PNG, photoSizes } from "./helpers";

const limits = { maxImageBytes: 5 * 1024 * 1024, maxRequestBytes: 4_200_000 };
const entry = (u: string, extra: Record<string, unknown>[] = []) => imageEntry([...photoSizes(u), ...extra] as never, 1);

describe("detectImageType", () => {
  it("recognises JPEG, PNG and WebP by magic bytes only", () => {
    expect(detectImageType(JPEG())).toBe("image/jpeg");
    expect(detectImageType(PNG())).toBe("image/png");
    const webp = new Uint8Array(20);
    webp.set([...Buffer.from("RIFF")]); webp.set([...Buffer.from("WEBP")], 8);
    expect(detectImageType(webp)).toBe("image/webp");
    expect(detectImageType(new Uint8Array([...Buffer.from("GIF89a....")]))).toBeNull();
    expect(detectImageType(new Uint8Array(0))).toBeNull();
  });
});

describe("stored media", () => {
  it("imagesOf reads the new album shape and the legacy photo shapes", () => {
    expect(imagesOf({ type: "album", images: [entry("a")] })).toHaveLength(1);
    expect(imagesOf({ type: "photo", sizes: photoSizes("x") })).toHaveLength(1);
    expect(imagesOf({ type: "photo", file_id: "abc" })[0]?.sizes[0]?.file_id).toBe("abc");
    expect(imagesOf(null)).toEqual([]);
    expect(imagesOf({ type: "video" })).toEqual([]);
  });
  it("preview uses the largest size", () => {
    expect(previewFileId(entry("a"))).toBe("a_l");
  });
});

describe("prepareImages", () => {
  it("downloads in order, names files by detected type", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", JPEG()); bot.addPhoto("b_l", PNG());
    const out = await prepareImages(bot, [entry("a"), entry("b")], limits);
    expect(out.map((o) => o.filename)).toEqual(["photo_1.jpg", "photo_2.png"]);
    expect(out.map((o) => o.mime)).toEqual(["image/jpeg", "image/png"]);
  });
  it("rejects unsupported formats", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", new Uint8Array([...Buffer.from("GIF89a-----")]));
    await expect(prepareImages(bot, [entry("a")], limits)).rejects.toThrow(/формати қўллаб-қувватланмайди/);
  });
  it("steps down to a smaller size when the biggest is over 5 MB", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", JPEG(6 * 1024 * 1024)); // 'file_size' > limit
    bot.addPhoto("a_s", JPEG(1500));
    const out = await prepareImages(bot, [entry("a")], limits);
    expect(out[0]?.data.byteLength).toBe(1500);
  });
  it("fails when every size exceeds the per-image limit", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", JPEG(10), 9_000_000); bot.addPhoto("a_s", JPEG(10), 9_000_000);
    await expect(prepareImages(bot, [imageEntry([{ file_id: "a_l", file_unique_id: "a", width: 10, height: 10, file_size: 9_000_000 }] as never, 1)], limits)).rejects.toThrow(ImageError);
  });
  it("downgrades the biggest images to fit the request budget", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", JPEG(3000)); bot.addPhoto("a_s", JPEG(500));
    bot.addPhoto("b_l", JPEG(2500)); bot.addPhoto("b_s", JPEG(400));
    const out = await prepareImages(bot, [entry("a"), entry("b")], { ...limits, maxRequestBytes: 3500 });
    expect(out.reduce((s, o) => s + o.data.byteLength, 0)).toBeLessThanOrEqual(3500);
    expect(out[0]?.data.byteLength).toBe(500);
  });
  it("asks the admin to remove images when no downgrade can fit", async () => {
    const bot = new FakeBot();
    bot.addPhoto("a_l", JPEG(3000)); bot.addPhoto("a_s", JPEG(2900));
    await expect(prepareImages(bot, [entry("a")], { ...limits, maxRequestBytes: 1000 })).rejects.toThrow(/Баъзи расмларни олиб ташланг/);
  });
  it("Telegram 400 (bad file id) becomes ImageError; empty files are rejected", async () => {
    const bot = new FakeBot();
    await expect(prepareImages(bot, [entry("zzz")], limits)).rejects.toThrow(/Telegram’дан олиб бўлмади/);
    bot.addPhoto("e_l", new Uint8Array(0));
    await expect(prepareImages(bot, [entry("e")], limits)).rejects.toThrow(/бўш файл/);
  });
});
