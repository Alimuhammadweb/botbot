import { beforeEach, describe, expect, it } from "vitest";
import { handleUpdate } from "@/bot/handlers/router";
import { resetBotUsernameForTests } from "@/bot/handlers/router";
import { getPrisma } from "@/lib/prisma";
import * as S from "@/bot/db/types";
import { ADMIN, CHANNEL, STRANGER, callbackUpdate, channelPost, makeDeps, resetDb, textUpdate } from "./helpers";

let deps: ReturnType<typeof makeDeps>;
const run = (u: Parameters<typeof handleUpdate>[1]) => handleUpdate(deps, u);

beforeEach(async () => {
  await resetDb();
  resetBotUsernameForTests();
  deps = makeDeps();
});

describe("/start", () => {
  it("non-admin gets a greeting with their ID and the admin-only notice", async () => {
    await run(textUpdate("/start", STRANGER));
    expect(deps.bot.last(STRANGER).text).toBe(`Assalomu alaykum, User${STRANGER}! 👋\n\nSizning Telegram ID'ingiz: ${STRANGER}\n\nBu bot faqat administrator uchun.`);
    expect(deps.bot.last(STRANGER).markup).toBeNull();
  });
  it("admin gets the main menu with live counters", async () => {
    await run(textUpdate("/start"));
    const m = deps.bot.last();
    expect(m.text).toContain("🏠 Asosiy menyu");
    expect(deps.bot.buttons(m)).toEqual(["m:new", "m:pending", "m:stats", "m:help", "m:id"]);
    expect(m.markup!.inline_keyboard[1]![0]!.text).toBe("📋 Kutilayotganlar (0)");
  });
});

describe("/help /new /pending /failed /stats /cancel /id", () => {
  it("non-admins: /help and /new answer NOT_ADMIN; /pending /failed /stats /cancel are silent", async () => {
    await run(textUpdate("/help", STRANGER));
    await run(textUpdate("/new", STRANGER));
    expect(deps.bot.textsTo(STRANGER)).toEqual(["Bu bot faqat administrator uchun.", "Bu bot faqat administrator uchun."]);
    for (const c of ["/pending", "/failed", "/stats", "/cancel"]) await run(textUpdate(c, STRANGER));
    expect(deps.bot.textsTo(STRANGER)).toHaveLength(2);
    expect(await getPrisma().post.count()).toBe(0);
  });

  it("/help shows the help text", async () => {
    await run(textUpdate("/help"));
    expect(deps.bot.last().text).toContain("Yangi administrator qo'shish");
  });

  it("/new creates a draft, remembers the step and asks for the title", async () => {
    await run(textUpdate("/new"));
    const m = deps.bot.last();
    expect(m.text).toContain("1/4 · ✏️ Post sarlavhasini yuboring");
    const draft = (await getPrisma().post.findFirst())!;
    expect([draft.status, Number(draft.adminId)]).toEqual([S.DRAFTING, ADMIN]);
    expect(deps.bot.buttons(m)).toEqual([`x:${draft.id}`]);
    expect((await getPrisma().adminState.findFirst())!.action).toBe("new_title");
  });

  it("a second /new cancels the first unfinished draft", async () => {
    await run(textUpdate("/new")); await run(textUpdate("/new"));
    const rows = await getPrisma().post.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((r) => r.status)).toEqual([S.CANCELLED, S.DRAFTING]);
  });

  it("/pending and /failed list posts; empty lists say so", async () => {
    await run(textUpdate("/pending"));
    expect(deps.bot.last().text).toContain("Kutilayotgan postlar yo'q.");
    await run(channelPost({ message_id: 1, text: "Birinchi post sarlavhasi\nMatn" }));
    await run(textUpdate("/pending"));
    const m = deps.bot.last();
    expect(m.text).toContain("📋 Kutilayotgan postlar (1)");
    expect(deps.bot.buttons(m)[0]).toBe("v:1");
    await run(textUpdate("/failed"));
    expect(deps.bot.last().text).toContain("Xato bilan tugagan postlar yo'q.");
  });

  it("list pagination: 8 per page with working prev/next buttons", async () => {
    for (let i = 1; i <= 11; i++) await run(channelPost({ message_id: i, text: `Post number ${i}\nBody` }));
    await run(textUpdate("/pending"));
    const first = deps.bot.last();
    expect(deps.bot.buttons(first).filter((b) => b.startsWith("v:"))).toHaveLength(8);
    expect(deps.bot.buttons(first)).toContain("lp:pending:1");
    await run(callbackUpdate("lp:pending:1", first.message_id));
    const second = deps.bot.messages.find((m) => m.message_id === first.message_id)!;
    expect(deps.bot.buttons(second).filter((b) => b.startsWith("v:"))).toHaveLength(3);
    expect(deps.bot.buttons(second)).toContain("lp:pending:0");
  });

  it("/stats counts per status", async () => {
    await run(channelPost({ message_id: 1, text: "Statistika uchun post\nBody" }));
    await run(textUpdate("/stats"));
    expect(deps.bot.last().text).toBe("📊 Statistika\n\n⏳ Kutilmoqda: 1\n\nJami postlar: 1");
  });

  it("/cancel: nothing / input only / workflows released", async () => {
    await run(textUpdate("/cancel"));
    expect(deps.bot.last().text).toBe("Bekor qilinadigan jarayon yo'q.");
    await run(textUpdate("/new"));
    await run(textUpdate("/cancel"));
    expect(deps.bot.last().text).toBe("✅ Jarayon bekor qilindi (1 ta post). Kanaldan kelgan postlar kutish holatiga qaytdi: /pending");
    expect((await getPrisma().post.findFirst())!.status).toBe(S.CANCELLED);
  });

  it("/id answers EVERYONE with their own ID (HTML); admins also get the how-to", async () => {
    await run(textUpdate("/id", STRANGER));
    const s = deps.bot.last(STRANGER);
    expect(s.parse_mode).toBe("HTML");
    expect(s.text).toBe(`🆔 Sizning Telegram ID'ingiz: <code>${STRANGER}</code>\n(Bosib nusxa oling.)`);
    await run(textUpdate("/id", ADMIN));
    expect(deps.bot.last().text).toContain("Boshqa odamni administrator qilish");
  });

  it("commands addressed to another bot are ignored; /cmd@thisbot works", async () => {
    await run(textUpdate("/stats@other_bot"));
    expect(deps.bot.messages).toHaveLength(0);
    await run(textUpdate("/stats@forjob_test_bot"));
    expect(deps.bot.last().text).toContain("Statistika");
  });

  it("unknown commands are ignored (no text-input fallthrough)", async () => {
    await run(textUpdate("/new")); // sets state
    const before = deps.bot.messages.length;
    await run(textUpdate("/doesnotexist"));
    expect(deps.bot.messages).toHaveLength(before);
    expect((await getPrisma().post.findFirst())!.title).toBe("");
  });
});

describe("ID tools", () => {
  it("forwarded message -> sender's ID; hidden sender and channel forwards explained", async () => {
    await run(textUpdate("hello", ADMIN, { forward_origin: { type: "user", sender_user: { id: 4242, first_name: "Ali<b>", username: "ali" } } }));
    expect(deps.bot.last().text).toContain("<code>4242</code>");
    expect(deps.bot.last().text).toContain("Ali&lt;b&gt;"); // HTML-escaped
    await run(textUpdate("hello", ADMIN, { forward_origin: { type: "hidden_user", sender_user_name: "Hidden" } }));
    expect(deps.bot.last().text).toContain("yashirgan");
    await run(textUpdate("hello", ADMIN, { forward_origin: { type: "channel" } }));
    expect(deps.bot.last().text).toContain("odam tomonidan emas");
  });
  it("contact -> user_id, or a warning when there is none", async () => {
    await run(textUpdate("", ADMIN, { text: undefined, contact: { first_name: "Vali", user_id: 777 } }));
    expect(deps.bot.last().text).toContain("<code>777</code>");
    await run(textUpdate("", ADMIN, { text: undefined, contact: { first_name: "NoId" } }));
    expect(deps.bot.last().text).toContain("ID topilmadi");
  });
  it("strangers get nothing from forwards/contacts; admin mid-input forward is treated as input", async () => {
    await run(textUpdate("x", STRANGER, { forward_origin: { type: "user", sender_user: { id: 1, first_name: "A" } } }));
    expect(deps.bot.messages).toHaveLength(0);
    await run(textUpdate("/new"));
    await run(textUpdate("Forwarded title text", ADMIN, { forward_origin: { type: "user", sender_user: { id: 1, first_name: "A" } } }));
    expect(deps.bot.last().text).toContain("2/4"); // consumed as the title
  });
});

describe("misc private messages", () => {
  it("plain text without a flow -> hint; unsupported media -> notice; strangers ignored", async () => {
    await run(textUpdate("salom"));
    expect(deps.bot.last().text).toBe("Menyu uchun /start, yangi post uchun /new ni bosing.");
    await run(textUpdate("", ADMIN, { text: undefined, video: { file_id: "v" } }));
    expect(deps.bot.last().text).toContain("faqat matn va rasm");
    const n = deps.bot.messages.length;
    await run(textUpdate("salom", STRANGER));
    await run(textUpdate("", STRANGER, { text: undefined, video: { file_id: "v" } }));
    expect(deps.bot.messages).toHaveLength(n);
  });
  it("channel posts do not reach the command router", async () => {
    await run(channelPost({ message_id: 5, text: "/start looks like a command but is a post" }));
    expect(await getPrisma().post.count()).toBe(1);
    expect(CHANNEL).toBeLessThan(0);
  });
});
