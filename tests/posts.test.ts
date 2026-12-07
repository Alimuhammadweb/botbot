import { describe, expect, it } from "vitest";
import { assemble, effectiveText, effectiveTitle, formatLocal, parseMessage, splitPostText, coverPosition, included, type Part } from "@/bot/posts";
import { imageEntry } from "@/services/media";
import type { PostRecord } from "@/bot/db/types";
import { photoSizes } from "./helpers";
import type { TgMessage } from "@/bot/types";

const part = (id: number, text = "", img?: string, extra: Partial<Part> = {}): Part => ({
  messageId: id, text, image: img ? imageEntry(photoSizes(img) as never, id) : null, unsupported: null, sourceTitle: "Kanal", msgDate: "2026-01-01T00:00:00+00:00", ...extra,
});

describe("splitPostText", () => {
  it("first line = title, rest = content", () => {
    expect(splitPostText("Sarlavha\n\nMatn bu yerda", 5)).toEqual(["Sarlavha", "Matn bu yerda"]);
  });
  it("one-line post reuses the line as content", () => {
    expect(splitPostText("Faqat bitta qator", 5)).toEqual(["Faqat bitta qator", "Faqat bitta qator"]);
  });
  it("no text -> placeholder title, empty content", () => {
    expect(splitPostText("   ", 77)).toEqual(["Telegram пост 77", ""]);
  });
  it("very short first line -> placeholder title and FULL text kept", () => {
    expect(splitPostText("Hi\nBody", 9)).toEqual(["Telegram пост 9", "Hi\nBody"]);
  });
  it("long first line is shortened with … but nothing is lost", () => {
    const line = "A".repeat(300);
    const [title, content] = splitPostText(line + "\nrest", 1);
    expect(title.length).toBe(200);
    expect(title.endsWith("…")).toBe(true);
    expect(content).toBe(line + "\nrest");
  });
  it("normalises CRLF", () => {
    expect(splitPostText("Title one\r\nBody", 1)).toEqual(["Title one", "Body"]);
  });
});

describe("assemble", () => {
  it("single text message", () => {
    const a = assemble(-100, null, [part(10, "Sarlavha\nMatn")])!;
    expect(a.externalId).toBe("-100:10");
    expect(a.idempotencyKey).toBe("tg:-100:10");
    expect(a.title).toBe("Sarlavha");
    expect(a.media).toBeNull();
  });
  it("album: sorted by message id, de-duplicated images and captions", () => {
    const a = assemble(-100, "g1", [part(13, "", "c"), part(11, "Caption\nbody", "a"), part(12, "Caption\nbody", "b"), part(14, "", "a")])!;
    expect(a.externalId).toBe("-100:mg:g1");
    expect(a.messageId).toBe(11);
    expect(a.images.map((i) => i.file_unique_id)).toEqual(["a", "b", "c"]);
    expect(a.title).toBe("Caption");
    expect(a.content).toBe("body");
  });
  it("more than 10 images: first 10 kept with a note (never silent)", () => {
    const parts = Array.from({ length: 12 }, (_, i) => part(i + 1, i === 0 ? "Title here" : "", `img${i}`));
    const a = assemble(-1, "g", parts)!;
    expect(a.images).toHaveLength(10);
    expect(a.notes.join(" ")).toContain("12 ta rasm");
  });
  it("unsupported-only post is ignored; unsupported + text keeps text with a note", () => {
    expect(assemble(-1, null, [part(1, "", undefined, { unsupported: "video" })])).toBeNull();
    const a = assemble(-1, null, [part(1, "Caption text", undefined, { unsupported: "video" })])!;
    expect(a.notes.join(" ")).toContain("video");
  });
  it("large text is preserved completely", () => {
    const big = "Title line\n" + "x".repeat(5000);
    expect(assemble(-1, null, [part(1, big)])!.content.length).toBe(5000);
  });
});

describe("parseMessage", () => {
  it("uses caption, detects photos and unsupported media", () => {
    const m = { message_id: 4, date: 1_700_000_000, chat: { id: -9, title: "T" }, caption: " cap ", photo: photoSizes("p") } as unknown as TgMessage;
    const p = parseMessage(m);
    expect(p.text).toBe("cap");
    expect(p.image?.file_unique_id).toBe("p");
    expect(p.msgDate).toBe("2023-11-14T22:13:20+00:00");
    const v = parseMessage({ message_id: 5, chat: { id: -9, username: "kanal" }, video: { file_id: "x" } } as unknown as TgMessage);
    expect(v.unsupported).toBe("video");
    expect(v.sourceTitle).toBe("@kanal");
  });
});

describe("record helpers", () => {
  const rec = (over: Partial<PostRecord>): PostRecord => ({
    id: 1, externalId: "x", chatId: 1, messageId: 1, title: " T ", content: "C", media: { type: "album", images: [imageEntry(photoSizes("a") as never, 1), imageEntry(photoSizes("b") as never, 2), imageEntry(photoSizes("c") as never, 3)] },
    status: "pending", adminMessageId: null, siteRef: null, lastError: null, mediaGroupId: null, sourceTitle: null, sourceDate: null, editedTitle: null,
    editedContent: null, language: null, categoryKey: null, coverIndex: 0, excludedImages: null, adminId: null, articleId: null, articleStatus: null,
    attempts: 0, idempotencyKey: null, notes: null, createdAt: new Date(), updatedAt: new Date(), ...over,
  });
  it("edited values win; empty edited text is respected", () => {
    expect(effectiveTitle(rec({ editedTitle: "New" }))).toBe("New");
    expect(effectiveTitle(rec({}))).toBe("T");
    expect(effectiveText(rec({ editedContent: "" }))).toBe("");
  });
  it("cover position is relative to the images that are sent", () => {
    const p = rec({ excludedImages: [0], coverIndex: 2 });
    expect(included(p).map(([i]) => i)).toEqual([1, 2]);
    expect(coverPosition(p)).toBe(1);
    expect(coverPosition(rec({ excludedImages: [0], coverIndex: 0 }))).toBe(0); // removed cover -> first remaining
  });
  it("formats local time with the configured offset", () => {
    expect(formatLocal(new Date("2026-01-01T20:30:00Z"), 300)).toBe("02.01.2026 01:30");
    expect(formatLocal(null, 300)).toBe("—");
  });
});
