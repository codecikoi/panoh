import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import type { Bot } from "grammy";

vi.mock("../../../../packages/core/src/ai/extract.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../../packages/core/src/ai/extract.ts")>();
  return { ...mod, extractItems: vi.fn() };
});
vi.mock("../../../../packages/core/src/ai/insights.ts", () => ({ generateInsights: vi.fn().mockResolvedValue(null) }));
vi.mock("../report/pdf.js", () => ({ htmlToPdf: vi.fn().mockResolvedValue(Buffer.from("%PDF-1.4 test")) }));
process.env.LOG_LEVEL = "warn";

import {
  createTestDb,
  customCategoryKey,
  env,
  extractItems,
  getHouseholdByChatId,
  latestBalance,
  listCustomCategories,
  listEdits,
  loadMonthlySummary,
  getPlan,
  getPlanReminder,
  getReminder,
  getSeries,
  listActiveGoals,
  listBudgets,
  listOpenPlans,
  listRecentTransactions,
  listOpenReminders,
  listRecurring,
  markReminderDone,
  schema,
  updateReminder,
  type DbHandle,
  type ExtractedItem,
} from "@madat/core";
import { DateTime } from "luxon";
process.env.DEFAULT_LOCALE = "ru";
process.env.DEFAULT_CURRENCY = "UZS";
process.env.DEFAULT_TIMEZONE = "Asia/Tashkent";

import { createBot } from "./bot.js";
import { htmlToPdf } from "../report/pdf.js";
import { createScheduler } from "../scheduler.js";
import type { BotContext } from "./context.js";

const me = {
  id: 999,
  is_bot: true,
  first_name: "Madat",
  username: "MadatTestBot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as UserFromGetMe;
const chat = { id: -100500, type: "supergroup" as const, title: "Семья" };
const zoir = { id: 42, is_bot: false, first_name: "Zoir", language_code: "ru" };
const malika = { id: 43, is_bot: false, first_name: "Malika", language_code: "ru" };

interface Call { method: string; payload: Record<string, unknown> }
const calls: Call[] = [];
let nextMessageId = 100;
let updateId = 1;

function item(partial: Partial<ExtractedItem>): ExtractedItem {
  return {
    kind: "expense", amount: null, currency: "UZS", currencyStated: false, category: null, note: "", date: "2026-10-13", hasDate: false, dateApproximate: false, dateTo: null, dueAt: null,
    dayOfMonth: null, repeat: null, weekdays: null, remindDaysBefore: null, debtLeft: null, paymentsLeft: null, loanTotal: null, target: null, emoji: null, timeSpecified: true, confidence: 0.95, changed: {}, ...partial,
  };
}

function mockExtraction(items: ExtractedItem[]) {
  vi.mocked(extractItems).mockResolvedValueOnce({ language: "ru", items, refused: false });
}

async function sendText(bot: Bot<BotContext>, text: string, extra: Record<string, unknown> = {}): Promise<number> {
  const message_id = nextMessageId++;
  const update = { update_id: updateId++, message: { message_id, date: 1760000000, chat, from: zoir, text, ...extra } } as unknown as Update;
  await bot.handleUpdate(update);
  return message_id;
}

async function press(bot: Bot<BotContext>, data: string, messageId: number, text = "") {
  const update = {
    update_id: updateId++,
    callback_query: { id: String(updateId), from: zoir, chat_instance: "ci", data, message: { message_id: messageId, date: 1760000000, chat, text } },
  } as unknown as Update;
  await bot.handleUpdate(update);
}

const sent = () => calls.filter((c) => c.method === "sendMessage");
/** Formatted money uses non-breaking spaces; assertions read easier with plain ones. */
const flat = (text: unknown) => String(text).replace(/[  ]/g, " ");
const lastSent = () => sent().at(-1)!;
const reactions = () => calls.filter((c) => c.method === "setMessageReaction").map((c) => JSON.stringify(c.payload.reaction));

let handle: DbHandle;
let bot: Bot<BotContext>;

beforeAll(async () => {
  handle = await createTestDb();
  // Fake Telegram transport below every grammY transformer, so parse_mode etc. are exercised for real.
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split("/").pop() ?? "";
    const payload = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ method, payload });
    let result: unknown = true;
    if (method === "sendMessage") {
      result = { message_id: nextMessageId++, date: 1760000000, chat: { id: payload.chat_id, type: "supergroup", title: "x" }, text: payload.text };
    }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  };
  bot = createBot("1:test", { db: handle.db }, { botInfo: me, client: { fetch: fakeFetch } });
});

afterAll(async () => {
  await handle.close();
});

beforeEach(() => {
  calls.length = 0;
});

describe("bot flow", () => {
  it("ignores unmarked chatter without calling the model", async () => {
    await sendText(bot, "ты где? скоро буду");
    expect(extractItems).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });

  it("ignores messages addressed to another person, even with a keyword or an amount", async () => {
    await sendText(bot, "@nb19_02 проверь вот как выглядит отчет", { entities: [{ type: "mention", offset: 0, length: 8 }] });
    await sendText(bot, "проверь, отчёт @nb19_02 пришёл");
    await sendText(bot, "Honey такси 25 000 сум", { entities: [{ type: "text_mention", offset: 0, length: 5, user: { id: 43, is_bot: false, first_name: "Honey" } }] });
    expect(extractItems).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });

  it("sends the group welcome on /start", async () => {
    await sendText(bot, "/start", { entities: [{ type: "bot_command", offset: 0, length: 6 }] });
    expect(lastSent().payload.text).toContain("Привет");
    expect(String(lastSent().payload.text)).toContain("@MadatTestBot");
  });

  it("records an expense from a prefixed message and confirms it", async () => {
    mockExtraction([item({ amount: 150000, category: "groceries", note: "продукты" })]);
    await sendText(bot, "+ продукты 150к");
    expect(extractItems).toHaveBeenCalledWith(expect.objectContaining({ text: "продукты 150к", baseCurrency: "UZS", timezone: "Asia/Tashkent" }));
    const confirmation = lastSent();
    expect(confirmation.payload.text).toContain("Расход");
    expect(confirmation.payload.text).toMatch(/· 150\s000\sUZS\n\S+ Продукты\n<i>продукты<\/i>/);
    expect(confirmation.payload.parse_mode).toBe("HTML");
    expect(confirmation.payload.reply_markup).toBeTruthy();
    expect(reactions().at(-1)).toContain("✍");
    const rows = await listRecentTransactions(handle.db, 1);
    expect(rows[0]).toMatchObject({ amount: 150000, category: "groceries", status: "confirmed" });
    expect(rows[0]?.botMessageId).toBeTypeOf("number");
  });

  it("records an expense when addressed by name", async () => {
    mockExtraction([item({ amount: 25000, category: "transport", note: "такси" })]);
    await sendText(bot, "Мадат, такси 25к");
    expect(extractItems).toHaveBeenCalledWith(expect.objectContaining({ text: "такси 25к" }));
    expect(lastSent().payload.text).toContain("Расход");
    expect(reactions().at(-1)).toContain("✍");
  });

  it("keeps an expense with no stated purpose as «other», asks what it was for and takes the reply", async () => {
    mockExtraction([item({ amount: 94000, category: "other", note: "", confidence: 0.5 })]);
    await sendText(bot, "расход 94к");
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ addressed: false }));
    const question = lastSent();
    expect(question.payload.text).toContain("Другое");
    expect(question.payload.text).toContain("На что потратили?");
    const tx = (await listRecentTransactions(handle.db, 1))[0]!;
    expect(tx).toMatchObject({ amount: 94000, category: "other", note: "", status: "confirmed" });

    mockExtraction([item({ kind: "correction", changed: { category: "groceries", note: "продукты" } })]);
    await sendText(bot, "продукты", { reply_to_message: { message_id: tx.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: expect.stringContaining("asked what it was spent on") }));
    expect((await listRecentTransactions(handle.db, 1))[0]).toMatchObject({ id: tx.id, category: "groceries", note: "продукты", status: "confirmed" });
    const edited = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(edited.payload.text).toContain("Продукты");
    expect(edited.payload.text).not.toContain("На что потратили?");
    expect(reactions().at(-1)).toContain("👌");
  });

  it("asks for confirmation when the model is unsure, then confirms via button", async () => {
    mockExtraction([item({ amount: 20000, category: "transport", note: "такси", confidence: 0.4 })]);
    await sendText(bot, "потратил на такси 20к");
    expect(lastSent().payload.text).toContain("🤔");
    const pending = (await listRecentTransactions(handle.db, 1))[0]!;
    expect(pending.status).toBe("pending");
    await press(bot, `tx:yes:${pending.id}`, pending.botMessageId!, "🤔 ...");
    const edited = calls.find((c) => c.method === "editMessageText");
    expect(edited?.payload.text).toContain("Расход");
    expect((await listRecentTransactions(handle.db, 1))[0]?.status).toBe("confirmed");
  });

  it("applies a correction sent as a reply to the confirmation", async () => {
    const before = (await listRecentTransactions(handle.db, 1))[0]!;
    mockExtraction([item({ kind: "correction", amount: 25000, changed: { amount: 25000 } })]);
    await sendText(bot, "не 20, а 25", { reply_to_message: { message_id: before.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: expect.stringContaining("20000") }));
    const after = (await listRecentTransactions(handle.db, 1))[0]!;
    expect(after.id).toBe(before.id);
    expect(after.amount).toBe(25000);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("25"))).toBe(true);
    expect(reactions().at(-1)).toContain("👌");
  });

  it("creates reminders and recurring payments, then marks a payment paid", async () => {
    mockExtraction([item({ kind: "reminder", note: "позвонить маме", dueAt: new Date(Date.now() + 3600_000) })]);
    await sendText(bot, "напомни через час позвонить маме");
    expect(lastSent().payload.text).toContain("⏰");
    expect((await listOpenReminders(handle.db, 1)).some((r) => r.title === "позвонить маме")).toBe(true);

    mockExtraction([item({ kind: "recurring_payment", note: "кредит", amount: 2000000, dayOfMonth: 15, category: "loans" })]);
    await sendText(bot, "кредит 2 млн каждое 15 число");
    expect(lastSent().payload.text).toContain("🔁");
    const [rp] = await listRecurring(handle.db, 1);
    expect(rp).toMatchObject({ name: "кредит", amount: 2000000, dayOfMonth: 15 });
    expect((await listOpenReminders(handle.db, 1)).some((r) => r.recurringPaymentId === rp!.id)).toBe(true);

    mockExtraction([item({ kind: "payment_done", target: "кредит", note: "оплатили кредит" })]);
    await sendText(bot, "оплатили кредит");
    expect(lastSent().payload.text).toContain("Оплачено");
    const [paid] = await listRecurring(handle.db, 1);
    expect(paid?.lastPaidPeriod).toMatch(/^\d{4}-\d{2}$/);
    expect((await listRecentTransactions(handle.db, 1))[0]).toMatchObject({ note: "кредит", amount: 2000000, recurringPaymentId: rp!.id });
  });

  it("offers a time picker when a reminder came without a time and applies the chosen hour", async () => {
    const tomorrow9 = DateTime.now().setZone("Asia/Tashkent").plus({ days: 1 }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "запись к педиатру", dueAt: tomorrow9.toJSDate(), timeSpecified: false })]);
    await sendText(bot, "напомни завтра про запись к педиатру");
    const confirmation = lastSent();
    expect(confirmation.payload.text).toContain("по умолчанию");
    expect(JSON.stringify(confirmation.payload.reply_markup)).toContain("Изменить время");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "запись к педиатру")!;
    expect(reminder.botMessageId).toBeTypeOf("number");

    await press(bot, `rem:time:${reminder.id}`, reminder.botMessageId!, "x");
    const picker = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(JSON.stringify(picker.payload.reply_markup)).toContain(`rem:time:${reminder.id}:14`);

    await press(bot, `rem:time:${reminder.id}:14`, reminder.botMessageId!, "x");
    const updated = (await getReminder(handle.db, reminder.id))!;
    expect(DateTime.fromJSDate(updated.dueAt).setZone("Asia/Tashkent").hour).toBe(14);
    expect(DateTime.fromJSDate(updated.dueAt).setZone("Asia/Tashkent").toISODate()).toBe(tomorrow9.toISODate());
    const final = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(final.payload.text).not.toContain("по умолчанию");
    expect(final.payload.text).toContain("14:00");
  });

  it("moves a default-time reminder when the user replies with a time", async () => {
    const tomorrow9 = DateTime.now().setZone("Asia/Tashkent").plus({ days: 1 }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "забрать посылку", dueAt: tomorrow9.toJSDate(), timeSpecified: false })]);
    await sendText(bot, "напомни завтра забрать посылку");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "забрать посылку")!;
    mockExtraction([item({ kind: "correction", dueAt: tomorrow9.set({ hour: 16, minute: 30 }).toJSDate(), timeSpecified: true })]);
    await sendText(bot, "в 16:30", { reply_to_message: { message_id: reminder.botMessageId, from: me, chat, date: 1, text: "x" } });
    const updated = (await getReminder(handle.db, reminder.id))!;
    const local = DateTime.fromJSDate(updated.dueAt).setZone("Asia/Tashkent");
    expect(local.toFormat("HH:mm")).toBe("16:30");
    expect(local.toISODate()).toBe(tomorrow9.toISODate());
    const edited = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(edited.payload.text).toContain("16:30");
    expect(edited.payload.text).not.toContain("по умолчанию");
    expect(reactions().at(-1)).toContain("👌");
  });

  it("keeps the default-time hint when a reminder is moved to another date without a time", async () => {
    const base = DateTime.now().setZone("Asia/Tashkent").set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "сдать анализы", dueAt: base.plus({ days: 1 }).toJSDate(), timeSpecified: false })]);
    await sendText(bot, "напомни завтра сдать анализы");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "сдать анализы")!;
    mockExtraction([item({ kind: "correction", dueAt: base.plus({ days: 2 }).toJSDate(), timeSpecified: false })]);
    await sendText(bot, "перенеси на послезавтра", { reply_to_message: { message_id: reminder.botMessageId, from: me, chat, date: 1, text: "x" } });
    const updated = (await getReminder(handle.db, reminder.id))!;
    expect(DateTime.fromJSDate(updated.dueAt).setZone("Asia/Tashkent").toISODate()).toBe(base.plus({ days: 2 }).toISODate());
    const edited = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(edited.payload.text).toContain("по умолчанию");
    expect(JSON.stringify(edited.payload.reply_markup)).toContain("Изменить время");
  });

  it("keeps an explicit time when a reminder is only moved to another date", async () => {
    const day = DateTime.now().setZone("Asia/Tashkent").plus({ days: 3 }).set({ hour: 15, minute: 30, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "врач", dueAt: day.toJSDate(), timeSpecified: true })]);
    await sendText(bot, "напомни через 3 дня в 15:30 врач");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "врач")!;
    expect(reminder.defaultTime).toBe(false);
    mockExtraction([item({ kind: "correction", dueAt: day.plus({ days: 1 }).set({ hour: 9, minute: 0 }).toJSDate(), timeSpecified: false })]);
    await sendText(bot, "перенеси на день позже", { reply_to_message: { message_id: reminder.botMessageId, from: me, chat, date: 1, text: "x" } });
    const moved = DateTime.fromJSDate((await getReminder(handle.db, reminder.id))!.dueAt).setZone("Asia/Tashkent");
    expect(moved.toISODate()).toBe(day.plus({ days: 1 }).toISODate());
    expect(moved.toFormat("HH:mm")).toBe("15:30");
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).not.toContain("по умолчанию");
  });

  it("rejects malformed hours and rolls a past hour over to the next day", async () => {
    const now = DateTime.now().setZone("Asia/Tashkent");
    mockExtraction([item({ kind: "reminder", note: "полить цветы", dueAt: now.plus({ minutes: 1 }).toJSDate(), timeSpecified: false })]);
    await sendText(bot, "напомни сегодня полить цветы");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "полить цветы")!;
    for (const bad of ["99", "", "-5", "abc"]) {
      await press(bot, `rem:time:${reminder.id}:${bad}`, reminder.botMessageId!, "x");
      expect((await getReminder(handle.db, reminder.id))!.dueAt).toEqual(reminder.dueAt);
    }
    await press(bot, `rem:time:${reminder.id}:0`, reminder.botMessageId!, "x");
    const rolled = DateTime.fromJSDate((await getReminder(handle.db, reminder.id))!.dueAt).setZone("Asia/Tashkent");
    expect(rolled.toFormat("HH:mm")).toBe("00:00");
    expect(rolled > now).toBe(true);
    expect(rolled.toISODate()).toBe(now.plus({ days: 1 }).toISODate());
  });

  it("does not resurrect a finished reminder through the time picker", async () => {
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "забрать посылку")!;
    await markReminderDone(handle.db, reminder.id);
    await press(bot, `rem:time:${reminder.id}:12`, reminder.botMessageId!, "x");
    expect((await getReminder(handle.db, reminder.id))?.status).toBe("done");
    expect(calls.filter((c) => c.method === "editMessageText")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.payload.text).toContain("уже нет");
  });

  it("moves a reminder to a day picked in the calendar and keeps its time", async () => {
    const tz = "Asia/Tashkent";
    const now = DateTime.now().setZone(tz);
    const day = now.plus({ days: 2 }).set({ hour: 15, minute: 30, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "отдать Вове", dueAt: day.toJSDate(), timeSpecified: true })]);
    await sendText(bot, "напомни послезавтра в 15:30 отдать Вове");
    const markup = JSON.stringify(lastSent().payload.reply_markup);
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "отдать Вове")!;
    // Both buttons even though the time was named.
    expect(markup).toContain(`rem:date:${reminder.id}`);
    expect(markup).toContain(`rem:time:${reminder.id}`);

    await press(bot, `rem:date:${reminder.id}`, reminder.botMessageId!, "x");
    const picker = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(picker.payload.text).toContain("Выбери дату");
    const grid = JSON.stringify(picker.payload.reply_markup);
    expect(grid).toContain(`rem:date:${reminder.id}:${day.toISODate()}`);
    expect(grid).toContain(`•${day.day}•`);
    expect(grid).toContain(`rem:back:${reminder.id}`);
    expect(grid).toContain(`rem:date:${reminder.id}:${day.plus({ months: 1 }).toFormat("yyyy-LL")}`);
    if (now.day > 1) expect(grid).not.toContain(`rem:date:${reminder.id}:${now.minus({ days: 1 }).toISODate()}`);

    const target = now.plus({ days: 9 });
    await press(bot, `rem:date:${reminder.id}:${target.toISODate()}`, reminder.botMessageId!, "x");
    const moved = DateTime.fromJSDate((await getReminder(handle.db, reminder.id))!.dueAt).setZone(tz);
    expect(moved.toISODate()).toBe(target.toISODate());
    expect(moved.toFormat("HH:mm")).toBe("15:30");
    const final = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(final.payload.text).toContain("15:30");
    expect(JSON.stringify(final.payload.reply_markup)).toContain(`rem:date:${reminder.id}`);
    expect((await listEdits(handle.db, "reminder", reminder.id)).at(-1)?.after).toHaveProperty("dueAt");
  });

  it("pages the calendar, ignores past days and goes back to the confirmation", async () => {
    const tz = "Asia/Tashkent";
    const now = DateTime.now().setZone(tz);
    mockExtraction([item({ kind: "reminder", note: "купить билеты", dueAt: now.plus({ days: 1 }).toJSDate(), timeSpecified: false })]);
    await sendText(bot, "напомни завтра купить билеты");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "купить билеты")!;

    const nextMonth = now.plus({ months: 1 }).startOf("month");
    await press(bot, `rem:date:${reminder.id}:${nextMonth.toFormat("yyyy-LL")}`, reminder.botMessageId!, "x");
    const page = JSON.stringify(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.reply_markup);
    expect(page).toContain(`rem:date:${reminder.id}:${nextMonth.toISODate()}`);
    expect(page).toContain(`rem:date:${reminder.id}:${now.toFormat("yyyy-LL")}`); // ◀ back to this month

    // A month in the past opens this month instead.
    await press(bot, `rem:date:${reminder.id}:2020-01`, reminder.botMessageId!, "x");
    const clamped = JSON.stringify(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.reply_markup);
    expect(clamped).toContain(`rem:date:${reminder.id}:${now.endOf("month").toISODate()}`);

    for (const bad of [now.minus({ days: 1 }).toISODate(), "2026-13-40", "x"]) {
      await press(bot, `rem:date:${reminder.id}:${bad}`, reminder.botMessageId!, "x");
      expect((await getReminder(handle.db, reminder.id))!.dueAt).toEqual(reminder.dueAt);
    }

    // A default-time reminder keeps the household hour and its "default" hint after a new date.
    const target = now.plus({ days: 4 });
    await press(bot, `rem:date:${reminder.id}:${target.toISODate()}`, reminder.botMessageId!, "x");
    const moved = (await getReminder(handle.db, reminder.id))!;
    expect(DateTime.fromJSDate(moved.dueAt).setZone(tz).toFormat("yyyy-LL-dd HH:mm")).toBe(`${target.toISODate()} 09:00`);
    expect(moved.defaultTime).toBe(true);
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("по умолчанию");

    await press(bot, `rem:date:${reminder.id}`, reminder.botMessageId!, "x");
    await press(bot, `rem:back:${reminder.id}`, reminder.botMessageId!, "x");
    const back = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(back.payload.text).toContain("купить билеты");
    expect(JSON.stringify(back.payload.reply_markup)).toContain(`rem:del:${reminder.id}`);
    expect((await getReminder(handle.db, reminder.id))!.dueAt).toEqual(moved.dueAt);
  });

  it("asks for a later hour when today is picked after the reminder's time has passed", async () => {
    const tz = "Asia/Tashkent";
    const now = DateTime.now().setZone(tz);
    const midnight = now.plus({ days: 1 }).startOf("day");
    mockExtraction([item({ kind: "reminder", note: "позвонить в банк", dueAt: midnight.toJSDate(), timeSpecified: true })]);
    await sendText(bot, "напомни завтра в 00:00 позвонить в банк");
    const reminder = (await listOpenReminders(handle.db, 1)).find((r) => r.title === "позвонить в банк")!;

    const today = now.toISODate()!;
    await press(bot, `rem:date:${reminder.id}:${today}`, reminder.botMessageId!, "x");
    expect((await getReminder(handle.db, reminder.id))!.dueAt).toEqual(reminder.dueAt);
    const picker = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(picker.payload.text).toContain("Выбери время");
    const buttons = (picker.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat();
    const first = buttons[0]!.callback_data;
    expect(first).toMatch(new RegExp(`^rem:time:${reminder.id}:\\d+:${today}$`));
    expect(buttons.at(-1)!.callback_data).toBe(`rem:date:${reminder.id}`);

    await press(bot, first, reminder.botMessageId!, "x");
    const hour = Number(first.split(":")[3]);
    const moved = DateTime.fromJSDate((await getReminder(handle.db, reminder.id))!.dueAt).setZone(tz);
    expect(moved.hour).toBe(hour);
    expect(moved > now).toBe(true);
    // Late in the evening no picker hour is left today, and the hour rolls over to tomorrow.
    if (now.hour < 22) expect(moved.toISODate()).toBe(today);
  });

  it("changes the default reminder hour from settings and moves scheduled payment reminders", async () => {
    mockExtraction([item({ kind: "recurring_payment", note: "интернет", amount: 200000, dayOfMonth: 28, category: "utilities" })]);
    await sendText(bot, "+ интернет 200к каждое 28 число");
    const before = (await listOpenReminders(handle.db, 1, 100)).filter((r) => r.kind !== "reminder" && r.status === "scheduled");
    expect(before.length).toBeGreaterThan(0);
    await press(bot, "set:hour", 556, "settings");
    expect(JSON.stringify(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.reply_markup)).toContain("set:hour:10");
    await press(bot, "set:hour:10", 556, "settings");
    expect((await getHouseholdByChatId(handle.db, chat.id))?.reminderHour).toBe(10);
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("10:00");
    for (const r of before) {
      const moved = (await getReminder(handle.db, r.id))!;
      expect(DateTime.fromJSDate(moved.dueAt).setZone("Asia/Tashkent").hour).toBe(10);
      expect(DateTime.fromJSDate(moved.dueAt).setZone("Asia/Tashkent").toISODate()).toBe(DateTime.fromJSDate(r.dueAt).setZone("Asia/Tashkent").toISODate());
    }
  });

  it("replies with a summary on /summary and on a summary request", async () => {
    await sendText(bot, "/summary", { entities: [{ type: "bot_command", offset: 0, length: 8 }] });
    expect(lastSent().payload.text).toContain("📊");
    expect(lastSent().payload.text).toContain("Кредиты");
    mockExtraction([item({ kind: "summary_request" })]);
    await sendText(bot, "@MadatTestBot сводка");
    expect(sent().some((c) => String(c.payload.text).includes("📊"))).toBe(true);
  });

  it("tells the user when nothing was found in an explicit request", async () => {
    mockExtraction([]);
    await sendText(bot, "@MadatTestBot как дела?");
    expect(lastSent().payload.text).toContain("🤔");
  });

  it("undoes the last record", async () => {
    mockExtraction([item({ amount: 5000, category: "dining", note: "кофе" })]);
    await sendText(bot, "+ кофе 5к");
    mockExtraction([item({ kind: "cancel_last" })]);
    await sendText(bot, "+ отмени");
    expect(lastSent().payload.text).toContain("🗑");
    expect((await listRecentTransactions(handle.db, 1))[0]?.note).not.toBe("кофе");
  });

  it("plans a month-only expense, then pins the date with a reply", async () => {
    const tz = "Asia/Tashkent";
    const nextMonthEnd = DateTime.now().setZone(tz).plus({ months: 1 }).endOf("month").toISODate()!;
    mockExtraction([item({ kind: "planned_expense", amount: 3000000, category: "gifts", note: "подарок на свадьбу", date: nextMonthEnd, hasDate: true, dateApproximate: true, timeSpecified: false })]);
    await sendText(bot, "+ в следующем месяце подарок на свадьбу 3 млн");
    const confirmation = lastSent();
    expect(confirmation.payload.text).toContain("🗓");
    expect(confirmation.payload.text).toContain("без точной даты");
    expect(confirmation.payload.text).toContain("Всего на");
    expect(JSON.stringify(confirmation.payload.reply_markup)).toContain("plan:del:");
    const plan = (await listOpenPlans(handle.db, 1)).find((p) => p.title === "подарок на свадьбу")!;
    expect(plan).toMatchObject({ plannedOn: nextMonthEnd, dateApproximate: true, amount: 3000000 });
    expect((await getPlanReminder(handle.db, plan.id))?.status).toBe("scheduled");

    const exact = `${nextMonthEnd.slice(0, 7)}-15`;
    mockExtraction([item({ kind: "correction", date: exact, hasDate: true, changed: { date: exact, dateApproximate: false } })]);
    await sendText(bot, "15 числа", { reply_to_message: { message_id: plan.botMessageId, from: me, chat, date: 1, text: "x" } });
    const moved = (await getPlan(handle.db, plan.id))!;
    expect(moved).toMatchObject({ plannedOn: exact, dateApproximate: false });
    const reminder = (await getPlanReminder(handle.db, plan.id))!;
    expect(DateTime.fromJSDate(reminder.dueAt).setZone(tz).toISODate()).toBe(exact);
    const edited = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(edited.payload.text).not.toContain("без точной даты");
    expect(reactions().at(-1)).toContain("👌");
  });

  it("marks a plan paid from a message and shows plan vs fact", async () => {
    mockExtraction([item({ kind: "payment_done", target: "подарок на свадьбу", note: "купили подарок", amount: 2800000 })]);
    await sendText(bot, "+ купили подарок на свадьбу за 2.8 млн");
    expect(lastSent().payload.text).toContain("Оплачено по плану");
    expect(lastSent().payload.text).toContain("план");
    expect((await listOpenPlans(handle.db, 1)).some((p) => p.title === "подарок на свадьбу")).toBe(false);
    const [tx] = await listRecentTransactions(handle.db, 1, 1);
    expect(tx).toMatchObject({ amount: 2800000, category: "gifts", note: "подарок на свадьбу" });
    expect(tx?.planId).toBeTypeOf("number");
  });

  it("sends the planned-day alert and records the payment from its button", async () => {
    const day = DateTime.now().setZone("Asia/Tashkent").plus({ days: 2 }).toISODate()!;
    mockExtraction([item({ kind: "planned_expense", amount: 2000000, category: "kids", note: "коляска", date: day, hasDate: true })]);
    await sendText(bot, "+ послезавтра купить коляску 2 млн");
    expect(lastSent().payload.text).toMatch(/свободно|не хватает|Всего на/i);
    const plan = (await listOpenPlans(handle.db, 1)).find((p) => p.title === "коляска")!;
    const reminder = (await getPlanReminder(handle.db, plan.id))!;
    await updateReminder(handle.db, reminder.id, { dueAt: new Date(Date.now() - 1000) });

    const before = sent().length;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    try {
      await createScheduler(bot.api, { db: handle.db }).tick();
    } finally {
      vi.unstubAllGlobals();
    }
    const alert = sent().slice(before).find((c) => String(c.payload.text).includes("коляска"))!;
    expect(alert.payload.text).toContain("по плану");
    expect(JSON.stringify(alert.payload.reply_markup)).toContain(`plan:paid:${plan.id}`);

    await press(bot, `plan:paid:${plan.id}`, 777, "alert");
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("Оплачено по плану");
    expect((await getPlan(handle.db, plan.id))?.status).toBe("done");
    expect((await listRecentTransactions(handle.db, 1, 1))[0]).toMatchObject({ amount: 2000000, planId: plan.id, botMessageId: 777 });
    // A second press on the same alert does nothing.
    await press(bot, `plan:paid:${plan.id}`, 777, "alert");
    expect((await listRecentTransactions(handle.db, 1, 5)).filter((t) => t.planId === plan.id)).toHaveLength(1);
  });

  it("sets a category limit and warns on the expense that crosses it", async () => {
    mockExtraction([item({ kind: "budget_limit", category: "groceries", amount: 200000 })]);
    await sendText(bot, "+ лимит на продукты 200к");
    expect(lastSent().payload.text).toContain("Лимит на");
    expect((await listBudgets(handle.db, 1)).map((b) => [b.category, b.amount])).toEqual([["groceries", 200000]]);

    mockExtraction([item({ amount: 180000, category: "groceries", note: "рынок" })]);
    await sendText(bot, "+ рынок 180к");
    expect(lastSent().payload.text).toContain("🚨");
    expect(lastSent().payload.text).toContain("превышен");

    await sendText(bot, "/budgets", { entities: [{ type: "bot_command", offset: 0, length: 8 }] });
    expect(lastSent().payload.text).toContain("Лимиты на месяц");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("bud:rm:groceries");
  });

  it("creates a savings goal and records a contribution", async () => {
    const tz = "Asia/Tashkent";
    const deadline = DateTime.now().setZone(tz).plus({ months: 3 }).endOf("month").toISODate()!;
    mockExtraction([item({ kind: "goal", amount: 10000000, note: "отпуск", date: deadline, hasDate: true, dateApproximate: true })]);
    await sendText(bot, "+ копим на отпуск 10 млн");
    expect(lastSent().payload.text).toContain("Копилка");
    expect(lastSent().payload.text).toContain("в месяц");
    const [goal] = await listActiveGoals(handle.db, 1);
    expect(goal).toMatchObject({ title: "отпуск", targetAmount: 10000000, deadline });

    const today = DateTime.now().setZone(tz).toISODate()!;
    mockExtraction([item({ kind: "goal_contribution", target: "отпуск", amount: 1000000, date: today })]);
    await sendText(bot, "+ отложили на отпуск 1 млн");
    expect(lastSent().payload.text).toContain("Накоплено");
    expect(lastSent().payload.text).toContain("10%");
    expect((await listRecentTransactions(handle.db, 1, 1))[0]).toMatchObject({ category: "savings", goalId: goal!.id });

    await sendText(bot, "/goals", { entities: [{ type: "bot_command", offset: 0, length: 6 }] });
    expect(lastSent().payload.text).toContain("отпуск");
    await sendText(bot, "/summary", { entities: [{ type: "bot_command", offset: 0, length: 8 }] });
    expect(lastSent().payload.text).toContain("Копилки");
    expect(lastSent().payload.text).toContain("Лимиты");
  });

  it("lists and cancels plans", async () => {
    const later = DateTime.now().setZone("Asia/Tashkent").plus({ months: 2 }).toISODate()!;
    mockExtraction([item({ kind: "planned_expense", amount: 5000000, category: "transport", note: "ремонт машины", date: later, hasDate: true })]);
    await sendText(bot, "+ ремонт машины 5 млн");
    const plan = (await listOpenPlans(handle.db, 1)).find((p) => p.title === "ремонт машины")!;
    await sendText(bot, "/plans", { entities: [{ type: "bot_command", offset: 0, length: 6 }] });
    expect(lastSent().payload.text).toContain("ремонт машины");
    await press(bot, `plan:del:${plan.id}`, plan.botMessageId!, "plan");
    expect((await getPlan(handle.db, plan.id))?.status).toBe("cancelled");
    expect((await getPlanReminder(handle.db, plan.id))?.status).toBe("cancelled");
  });

  it("asks for a date when a plan has none", async () => {
    mockExtraction([item({ kind: "planned_expense", amount: 900000, category: "household", note: "пылесос" })]);
    await sendText(bot, "+ хотим купить пылесос 900к");
    expect(lastSent().payload.text).toContain("Когда планируете");
    expect((await listOpenPlans(handle.db, 1)).some((p) => p.title === "пылесос")).toBe(false);
  });

  it("holds back an implausible amount, keeps history and answers honestly", async () => {
    const tz = "Asia/Tashkent";
    const monthEnd = DateTime.now().setZone(tz).endOf("month").toISODate()!;
    mockExtraction([item({ kind: "planned_expense", amount: 3000000, category: "other", note: "расходы в этом месяце", date: monthEnd, hasDate: true, dateApproximate: true })]);
    await sendText(bot, "Мадат у меня в этом месяце ещё будут 3 миллиона расходов");
    const plan = (await listOpenPlans(handle.db, 1)).find((p) => p.title === "расходы в этом месяце")!;
    const reply = { reply_to_message: { message_id: plan.botMessageId, from: me, chat, date: 1, text: "x" } };

    // "11" read as an amount: not applied, asked with Yes/No instead.
    mockExtraction([item({ kind: "correction", amount: 11, changed: { amount: 11 } })]);
    await sendText(bot, "11", reply);
    expect((await getPlan(handle.db, plan.id))?.amount).toBe(3000000);
    expect(lastSent().payload.text).toContain("Поменять сумму");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain(`fix:amt:plan:${plan.id}:11`);
    expect(reactions().at(-1)).toContain("🤔");
    await press(bot, `fix:keep:plan:${plan.id}`, 901, "q");
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("Оставил");

    // A real change is applied and remembered.
    const day = `${monthEnd.slice(0, 7)}-28`;
    mockExtraction([item({ kind: "correction", changed: { date: day, dateApproximate: false } })]);
    await sendText(bot, "28 числа", reply);
    expect((await getPlan(handle.db, plan.id))?.plannedOn).toBe(day);
    mockExtraction([item({ kind: "correction", changed: {} })]);
    await sendText(bot, "сумму верни как было", reply);
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: expect.stringContaining("Edit history") }));
    expect(String(vi.mocked(extractItems).mock.lastCall![0].replyTo)).toContain(`"${monthEnd}"`);
    // Nothing changed: no 👌, the bot says it did not understand.
    expect(lastSent().payload.text).toContain("Не понял");
    expect(reactions().at(-1)).toContain("🤔");

    // A question about the record is answered by the model's clarify text; the last record is in context.
    mockExtraction([item({ kind: "clarify", note: "Сумма плана сейчас 3 000 000 сум. Поменять?" })]);
    await sendText(bot, "Мадат почему сумму не изменил?");
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ lastRecord: expect.stringContaining("расходы в этом месяце") }));
    expect(lastSent().payload.text).toBe("Сумма плана сейчас 3 000 000 сум. Поменять?");
    expect(reactions().at(-1)).toContain("🤔");

    // "Yes" on a held amount applies it.
    mockExtraction([item({ kind: "correction", amount: 5000, changed: { amount: 5000 } })]);
    await sendText(bot, "5000", reply);
    await press(bot, `fix:amt:plan:${plan.id}:5000`, 902, "q");
    expect((await getPlan(handle.db, plan.id))?.amount).toBe(5000);
  });

  it("lets the family rename the assistant and answers to the new name", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    await sendText(bot, "/name", cmd("/name"));
    expect(lastSent().payload.text).toContain("меня зовут <b>Madat</b>");

    await sendText(bot, "/name +++", cmd("/name +++"));
    expect(lastSent().payload.text).toContain("Имя должно быть");
    expect((await getHouseholdByChatId(handle.db, chat.id))?.assistantName).toBeNull();

    await sendText(bot, "/name Кексик", cmd("/name Кексик"));
    expect(lastSent().payload.text).toContain("зовут <b>Кексик</b>");
    expect((await getHouseholdByChatId(handle.db, chat.id))?.assistantName).toBe("Кексик");

    mockExtraction([item({ amount: 20000, category: "transport", note: "такси" })]);
    await sendText(bot, "Кексик, такси 20к");
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ text: "такси 20к", assistantName: "Кексик" }));
    expect(lastSent().payload.text).toContain("Расход");

    await sendText(bot, "/settings", cmd("/settings"));
    expect(lastSent().payload.text).toContain("Имя ассистента: <b>Кексик</b>");

    // Renamed by a plain request; the built-in name still works.
    mockExtraction([item({ kind: "rename", note: "Пончик" })]);
    await sendText(bot, "мадат, теперь тебя зовут Пончик");
    expect(lastSent().payload.text).toContain("зовут <b>Пончик</b>");
    await sendText(bot, "/name reset", cmd("/name reset"));
    expect(lastSent().payload.text).toContain("снова Мадат");
    expect((await getHouseholdByChatId(handle.db, chat.id))?.assistantName).toBeNull();
  });

  it("builds PDF reports for a chosen period", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    await sendText(bot, "/report", cmd("/report"));
    const picker = JSON.stringify(lastSent().payload.reply_markup);
    expect(lastSent().payload.text).toContain("За какой период");
    const thisMonth = /rep:(\d{8}-\d{8})/g;
    const keys = [...picker.matchAll(thisMonth)].map((m) => m[1]);
    expect(keys).toHaveLength(4);

    await press(bot, `rep:${keys[2]}`, 950, "picker");
    await vi.waitFor(() => expect(calls.some((c) => c.method === "sendDocument")).toBe(true));
    expect(htmlToPdf).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(htmlToPdf).mock.lastCall![0])).toContain("Все операции");
    await vi.waitFor(() => expect(calls.some((c) => c.method === "deleteMessage")).toBe(true));

    await sendText(bot, "/report вчера и позавчера", cmd("/report"));
    expect(lastSent().payload.text).toContain("Не понял период");

    await sendText(bot, "/report 2020-01", cmd("/report"));
    await vi.waitFor(() => expect(String(lastSent().payload.text)).toContain("записей нет"));

    // Asked in words; the summary keyboard carries the PDF button too.
    const month = DateTime.now().setZone("Asia/Tashkent");
    mockExtraction([item({ kind: "report_request", date: month.startOf("month").toISODate()!, hasDate: true, dateTo: month.endOf("month").toISODate()! })]);
    calls.length = 0;
    await sendText(bot, "+ пришли отчёт за этот месяц");
    await vi.waitFor(() => expect(calls.some((c) => c.method === "sendDocument")).toBe(true));
    await sendText(bot, "/summary", cmd("/summary"));
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("rep:");
  });

  it("changes settings from inline buttons", async () => {
    await sendText(bot, "/settings", { entities: [{ type: "bot_command", offset: 0, length: 9 }] });
    const settingsMsg = lastSent();
    expect(settingsMsg.payload.text).toContain("UZS");
    await press(bot, "set:cur:USD", 555, "settings");
    const edited = calls.filter((c) => c.method === "editMessageText").at(-1);
    expect(edited?.payload.text).toContain("USD");
  });

  it("keeps the money on hand from a stated balance, answers how much is left and warns below a threshold", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const digits = (text: unknown) => String(text).replace(/\D/g, "");
    // The settings test above switched the family to USD; sums are stated in UZS again from here on.
    await press(bot, "set:cur:UZS", 555, "settings");
    // Records dated before the checkpoint day do not move the balance, so these are dated today.
    const today = DateTime.now().setZone("Asia/Tashkent").toISODate()!;
    mockExtraction([item({ kind: "balance_set", amount: 800000 })]);
    await sendText(bot, "Мадат у нас осталось 800к");
    expect(lastSent().payload.text).toContain("Остаток");
    expect(digits(lastSent().payload.text)).toContain("800000");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("bal:del:");

    mockExtraction([item({ kind: "balance_alert", amount: 700000 })]);
    await sendText(bot, "Мадат предупреди когда останется 700к");
    expect(lastSent().payload.text).toContain("Предупрежу");
    expect(lastSent().payload.text).toContain("Сейчас");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("alr:del:balance");

    calls.length = 0;
    mockExtraction([item({ amount: 150000, category: "transport", note: "такси", date: today })]);
    await sendText(bot, "+ такси 150к");
    const texts = sent().map((c) => String(c.payload.text));
    expect(texts[0]).toContain("Расход");
    expect(texts.some((x) => x.includes("Остаток ниже"))).toBe(true);
    // Still below: no second warning on the next expense.
    calls.length = 0;
    mockExtraction([item({ amount: 10000, category: "transport", note: "автобус", date: today })]);
    await sendText(bot, "+ автобус 10к");
    expect(sent().some((c) => String(c.payload.text).includes("Остаток ниже"))).toBe(false);

    mockExtraction([item({ kind: "balance_request", amount: null })]);
    await sendText(bot, "Мадат сколько осталось?");
    expect(lastSent().payload.text).toContain("Остаток");
    expect(digits(lastSent().payload.text)).toContain("640000");
    expect(reactions().at(-1)).toContain("🤔");

    // Restated: the gap against the records is shown and the new amount is the base from now on.
    mockExtraction([item({ kind: "balance_set", amount: 500000 })]);
    await sendText(bot, "Мадат у нас сейчас 500к");
    expect(lastSent().payload.text).toContain("разница −");
    expect(digits(lastSent().payload.text)).toContain("140000");
    await sendText(bot, "/balance", cmd("/balance"));
    expect(digits(lastSent().payload.text)).toContain("500000");

    // Income above the threshold re-arms the alert; the next drop warns again.
    calls.length = 0;
    mockExtraction([item({ kind: "income", amount: 400000, category: "salary", note: "аванс", date: today })]);
    await sendText(bot, "+ аванс 400к");
    expect(sent().some((c) => String(c.payload.text).includes("Остаток ниже"))).toBe(false);
    calls.length = 0;
    mockExtraction([item({ amount: 300000, category: "groceries", note: "рынок", date: today })]);
    await sendText(bot, "+ рынок 300к");
    expect(sent().some((c) => String(c.payload.text).includes("Остаток ниже"))).toBe(true);
  });

  it("keeps a budget for the whole month and shows it under every expense", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    mockExtraction([item({ kind: "budget_limit", category: "total", amount: 10000000 })]);
    await sendText(bot, "+ бюджет на месяц 10 млн");
    expect(lastSent().payload.text).toContain("Бюджет на месяц");
    mockExtraction([item({ amount: 100000, category: "transport", note: "такси" })]);
    await sendText(bot, "+ такси 100к");
    expect(lastSent().payload.text).toContain("🧮 Бюджет на месяц");
    await sendText(bot, "/budgets", cmd("/budgets"));
    expect(lastSent().payload.text).toContain("Бюджет на месяц");
    mockExtraction([item({ kind: "balance_request", category: "total", amount: null })]);
    await sendText(bot, "Мадат сколько осталось от бюджета?");
    expect(lastSent().payload.text).toContain("Бюджет на месяц");
    expect(lastSent().payload.text).toContain("осталось");
    mockExtraction([item({ kind: "balance_request", category: "beauty", amount: null })]);
    await sendText(bot, "Мадат сколько осталось на красоту?");
    expect(lastSent().payload.text).toContain("лимита нет");
  });

  it("creates a family category, files records under it, limits it and lists it", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    mockExtraction([item({ kind: "category_create", note: "Машина", target: "expense", emoji: "🚗", amount: null })]);
    await sendText(bot, "Мадат создай категорию Машина");
    expect(lastSent().payload.text).toContain("🚗 Машина");
    const car = (await listCustomCategories(handle.db, 1)).find((c) => c.name === "Машина")!;
    expect(car).toMatchObject({ kind: "expense", emoji: "🚗", status: "active" });
    const key = customCategoryKey(car.id);
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain(`cat:del:${key}`);

    mockExtraction([item({ amount: 50000, category: key, note: "мойка" })]);
    await sendText(bot, "+ мойка машины 50к");
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ customCategories: [expect.objectContaining({ key, kind: "expense", name: "Машина" })] }));
    expect(lastSent().payload.text).toContain("🚗 Машина");
    expect((await listRecentTransactions(handle.db, 1, 1))[0]).toMatchObject({ category: key });

    mockExtraction([item({ kind: "budget_limit", category: key, amount: 300000 })]);
    await sendText(bot, "+ лимит на машину 300к");
    expect(lastSent().payload.text).toContain("Лимит на 🚗 Машина");
    await sendText(bot, "/summary", cmd("/summary"));
    expect(lastSent().payload.text).toContain("🚗 Машина");
    await sendText(bot, "/categories", cmd("/categories"));
    expect(lastSent().payload.text).toContain("Машина");
    expect(lastSent().payload.text).toContain("Продукты");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain(`cat:rm:${key}`);

    // An income category, a duplicate, and a built-in one that cannot be removed.
    mockExtraction([item({ kind: "category_create", note: "Аренда", target: "income", emoji: null, amount: null })]);
    await sendText(bot, "Мадат новая категория доходов Аренда");
    expect(lastSent().payload.text).toContain("💵 Аренда");
    mockExtraction([item({ kind: "category_create", note: "аренда", target: "income", emoji: null, amount: null })]);
    await sendText(bot, "Мадат новая категория доходов аренда");
    expect(lastSent().payload.text).toContain("уже есть");
    mockExtraction([item({ kind: "category_remove", note: "Продукты", amount: null })]);
    await sendText(bot, "Мадат удали категорию Продукты");
    expect(lastSent().payload.text).toContain("встроенная");
    mockExtraction([item({ kind: "category_create", note: "Транспорт", target: "expense", emoji: "🚌", amount: null })]);
    await sendText(bot, "Мадат создай категорию Транспорт");
    expect(lastSent().payload.text).toContain("🚕 Транспорт уже есть");

    mockExtraction([item({ kind: "category_remove", note: "машина", amount: null })]);
    await sendText(bot, "Мадат удали категорию машина");
    expect(lastSent().payload.text).toContain("убрал");
    expect((await listCustomCategories(handle.db, 1)).find((c) => c.id === car.id)?.status).toBe("archived");
    expect((await listBudgets(handle.db, 1)).some((b) => b.category === key)).toBe(false);
    // Old records keep the name; the model no longer gets the category.
    await sendText(bot, "/last", cmd("/last"));
    expect(lastSent().payload.text).toContain("🚗 Машина");
    mockExtraction([item({ amount: 1000, category: "other", note: "" })]);
    await sendText(bot, "+ расход 1к");
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ customCategories: [expect.objectContaining({ name: "Аренда" })] }));
  });

  it("names who recorded what and builds a record up by positions from replies", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const reply = (message_id: number) => ({ reply_to_message: { message_id, from: me, chat, date: 1, text: "x" } });
    mockExtraction([item({ amount: 313000, category: "groceries", note: "корзинка продукты" })]);
    await sendText(bot, "+ корзинка продукты 313к");
    expect(lastSent().payload.text).toContain("<i>корзинка продукты</i> · Zoir");
    const tx = (await listRecentTransactions(handle.db, 1, 1))[0]!;

    // The wife adds grapes: the total and the joined note are computed, each position keeps its author.
    mockExtraction([item({ kind: "correction", changed: { addAmount: 20000, addNote: "виноград" } })]);
    await sendText(bot, "добавь ещё 20к виноград", { from: malika, ...reply(tx.botMessageId!) });
    const card = flat(calls.find((c) => c.method === "editMessageText")!.payload.text);
    expect(card).toContain("333 000");
    expect(card).toContain("<i>корзинка продукты</i> · 313 000 UZS · Zoir");
    expect(card).toContain("<i>виноград</i> · 20 000 UZS · Malika");
    expect(reactions().at(-1)).toContain("👌");
    const grown = (await listRecentTransactions(handle.db, 1, 1))[0]!;
    expect(grown).toMatchObject({ id: tx.id, amount: 333000, note: "корзинка продукты + виноград" });
    expect(grown.items).toHaveLength(2);

    // The model sees the positions; a position in another currency is refused; a missing one is reported.
    mockExtraction([item({ kind: "clarify", note: "Да, две позиции." })]);
    await sendText(bot, "там две позиции?", reply(tx.botMessageId!));
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: expect.stringContaining('positions: "корзинка продукты" 313000, "виноград" 20000') }));
    calls.length = 0;
    mockExtraction([item({ kind: "correction", changed: { addAmount: 5, currency: "USD", addNote: "жвачка" } })]);
    await sendText(bot, "плюс 5 долларов жвачка", reply(tx.botMessageId!));
    expect(lastSent().payload.text).toContain("в одной валюте");
    mockExtraction([item({ kind: "correction", changed: { removeItem: "хлеб" } })]);
    await sendText(bot, "убери хлеб", reply(tx.botMessageId!));
    expect(lastSent().payload.text).toContain("Не нашёл позицию «хлеб»");
    expect((await listRecentTransactions(handle.db, 1, 1))[0]?.amount).toBe(333000);

    // Removing the grapes folds the record back into a plain one.
    calls.length = 0;
    mockExtraction([item({ kind: "correction", changed: { removeItem: "Виноград" } })]);
    await sendText(bot, "убери виноград", reply(tx.botMessageId!));
    const back = (await listRecentTransactions(handle.db, 1, 1))[0]!;
    expect(back).toMatchObject({ amount: 313000, note: "корзинка продукты", items: null });
    expect(String(calls.find((c) => c.method === "editMessageText")!.payload.text)).toContain("<i>корзинка продукты</i> · Zoir");

    // Two spenders this month: the summary says who spent what.
    mockExtraction([item({ amount: 80000, category: "dining", note: "кафе" })]);
    await sendText(bot, "+ кафе 80к", { from: malika });
    expect(lastSent().payload.text).toContain("<i>кафе</i> · Malika");
    // The records above carry the fixture date (October 2026), so the summary is asked for that month.
    await sendText(bot, "/summary 2026-10", cmd("/summary 2026-10"));
    expect(lastSent().payload.text).toMatch(/👥 Потратили: Zoir .* · Malika .*\(\d+%\)/);
  });

  it("turns a stated remainder for a category into its limit", async () => {
    const household = (await getHouseholdByChatId(handle.db, chat.id))!;
    const summary = await loadMonthlySummary(handle.db, household);
    const spent = summary.categories.find((c) => c.category === "groceries")?.amount ?? 0;
    mockExtraction([item({ kind: "balance_set", category: "groceries", amount: 100000 })]);
    await sendText(bot, "Мадат остаток на продукты 100к");
    expect(flat(lastSent().payload.text)).toContain("🛒 Продукты: осталось <b>100 000 UZS</b> из лимита");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("bud:del:groceries");
    expect((await listBudgets(handle.db, 1)).find((b) => b.category === "groceries")?.amount).toBe(spent + 100000);
    // The money on hand is untouched by it.
    expect((await latestBalance(handle.db, 1))?.amount).toBe(500000);
  });

  it("explains a balance checkpoint when asked about it, takes a corrected amount and undoes it", async () => {
    const reply = (message_id: number) => ({ reply_to_message: { message_id, from: me, chat, date: 1, text: "x" } });
    mockExtraction([item({ kind: "balance_set", amount: 100000 })]);
    await sendText(bot, "Мадат остаток 100к");
    expect(lastSent().payload.text).toContain("разница");
    expect(flat(lastSent().payload.text)).toMatch(/было 500 000 UZS\. С тех пор поступило 400 000 UZS, потрачено 300 000 UZS\./);
    const checkpoint = (await latestBalance(handle.db, 1))!;
    expect(checkpoint.amount).toBe(100000);

    mockExtraction([item({ kind: "clarify", note: "По записям было больше." })]);
    await sendText(bot, "по каким записям?", reply(checkpoint.botMessageId!));
    expect(extractItems).toHaveBeenLastCalledWith(
      expect.objectContaining({ replyTo: expect.stringMatching(/balance checkpoint: the family said they had 100000 UZS.*stated before, 500000 UZS/s) }),
    );

    calls.length = 0;
    mockExtraction([item({ kind: "correction", amount: 1000000, changed: { amount: 1000000 } })]);
    await sendText(bot, "не 100к, а 1 млн", reply(checkpoint.botMessageId!));
    expect(flat(calls.find((c) => c.method === "editMessageText")!.payload.text)).toContain("1 000 000 UZS");
    expect((await latestBalance(handle.db, 1))?.amount).toBe(1000000);
    expect(extractItems).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: expect.stringContaining("balance checkpoint") }));

    // "Undo" removes the checkpoint; the one before it is current again.
    // (the balance alert from the earlier test fires too, as the money on hand drops back under its threshold)
    mockExtraction([item({ kind: "cancel_last" })]);
    await sendText(bot, "Мадат отмени");
    expect(sent().some((c) => flat(c.payload.text).includes("Остаток: <b>1 000 000 UZS</b>"))).toBe(true);
    expect((await latestBalance(handle.db, 1))?.amount).toBe(500000);
  });

  it("keeps an open-ended stash without a target", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    mockExtraction([item({ kind: "goal", note: "заначка", amount: null })]);
    await sendText(bot, "+ копим в заначку");
    expect(lastSent().payload.text).toContain("Без цели");
    const goal = (await listActiveGoals(handle.db, 1)).find((g) => g.title === "заначка")!;
    expect(goal.targetAmount).toBeNull();
    mockExtraction([item({ kind: "goal_contribution", target: "заначка", amount: 300000 })]);
    await sendText(bot, "+ в заначку 300к");
    expect(lastSent().payload.text).toContain("Отложено");
    expect((await listRecentTransactions(handle.db, 1, 1))[0]).toMatchObject({ goalId: goal.id, category: "savings" });
    await sendText(bot, "/goals", cmd("/goals"));
    expect(lastSent().payload.text).toContain("заначка");
    await sendText(bot, "/summary", cmd("/summary"));
    expect(lastSent().payload.text).toContain("заначка");
  });

  it("says the records are behind instead of showing negative money", async () => {
    const today = DateTime.now().setZone("Asia/Tashkent").toISODate()!;
    mockExtraction([item({ kind: "balance_set", amount: 100000 })]);
    await sendText(bot, "Мадат у нас осталось 100к");
    mockExtraction([item({ amount: 400000, category: "other", note: "ремонт", date: today, hasDate: true })]);
    await sendText(bot, "+ ремонт 400к");
    await sendText(bot, "/balance", { entities: [{ type: "bot_command", offset: 0, length: 8 }] });
    const text = flat(lastSent().payload.text);
    expect(text).toContain("Расходы превысили остаток на <b>300 000 UZS</b>");
    expect(text).toMatch(/у вас было 100 000 UZS, с тех пор вы потратили 400 000 UZS\./);
    expect(text).toContain("Возможно, не записан какой-то доход.");
    expect(text).toContain("<i>у нас осталось 500к</i>");
    expect(text).not.toContain("-300");
    expect(text).not.toContain("Не хватает");
  });

  it("stops listening to chatter on request and turns built-in keywords off", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const triggers = async () => (await getHouseholdByChatId(handle.db, chat.id))!.triggers;

    await sendText(bot, "/keywords remove заплатил", cmd("/keywords remove заплатил"));
    expect(lastSent().payload.text).toContain("Отключены: заплатил, заплатила, заплатили");
    expect((await triggers()).mutedKeywords).toEqual(["заплатил", "заплатила", "заплатили"]);
    await sendText(bot, "/keywords remove выдумка", cmd("/keywords remove выдумка"));
    expect(lastSent().payload.text).toContain("Такого слова нет в списке: выдумка");

    vi.mocked(extractItems).mockClear();
    calls.length = 0;
    await sendText(bot, "заплатила за садик");
    expect(extractItems).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);

    await sendText(bot, "/keywords add заплатила", cmd("/keywords add заплатила"));
    expect((await triggers()).mutedKeywords).toEqual([]);
    await sendText(bot, "/keywords remove потратил", cmd("/keywords remove потратил"));
    await sendText(bot, "/keywords reset", cmd("/keywords reset"));
    expect((await triggers()).mutedKeywords).toEqual([]);

    await press(bot, "set:listen", 556, "settings");
    expect((await triggers()).explicitOnly).toBe(true);
    const on = String(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text);
    expect(on).toContain("Теперь отвечаю только по обращению");
    expect(on).toContain("Когда отвечаю: <b>только по обращению</b>");

    vi.mocked(extractItems).mockClear();
    calls.length = 0;
    await sendText(bot, "потратили 150 000 сум на садик");
    expect(extractItems).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
    await sendText(bot, "/keywords", cmd("/keywords"));
    expect(lastSent().payload.text).toContain("ключевые слова не работают");

    mockExtraction([item({ amount: 1000, category: "other", note: "чай" })]);
    await sendText(bot, "+ чай 1к");
    expect(extractItems).toHaveBeenCalled();

    await press(bot, "set:listen", 556, "settings");
    expect((await triggers()).explicitOnly).toBe(false);
  });

  it("shows platform stats only to the owner in a private chat", async () => {
    const cmd = { entities: [{ type: "bot_command", offset: 0, length: 6 }] };
    const dm = (from: { id: number }) => ({ from, chat: { id: from.id, type: "private" } });
    await sendText(bot, "/stats", { ...cmd, ...dm(zoir) });
    expect(sent().some((c) => String(c.payload.text).includes("Статистика"))).toBe(false);

    env().OWNER_TELEGRAM_ID = zoir.id;
    try {
      calls.length = 0;
      await sendText(bot, "/stats", { ...cmd, ...dm(malika) });
      await sendText(bot, "/stats", cmd);
      expect(sent().some((c) => String(c.payload.text).includes("Статистика"))).toBe(false);

      await sendText(bot, "/stats", { ...cmd, ...dm(zoir) });
      expect(lastSent().payload.text).toMatch(/Пользователи: <b>[1-9]\d*<\/b>/);
      expect(lastSent().payload.text).toMatch(/Записи: <b>[1-9]\d*<\/b>/);
    } finally {
      env().OWNER_TELEGRAM_ID = undefined;
    }
  });

  it("takes any real currency code and refuses made-up ones", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const baseCurrency = async () => (await getHouseholdByChatId(handle.db, chat.id))?.baseCurrency;
    await sendText(bot, "/currency", cmd("/currency"));
    expect(lastSent().payload.text).toContain("/currency CHF");
    expect(JSON.stringify(lastSent().payload.reply_markup)).toContain("set:cur:KRW");

    // Rates have not loaded yet: the code cannot be checked, so it is taken.
    await sendText(bot, "/currency chf", cmd("/currency chf"));
    expect(await baseCurrency()).toBe("CHF");

    const fetchedAt = new Date();
    await handle.db.insert(schema.exchangeRates).values([
      { currency: "KRW", rate: 1335, fetchedAt },
      { currency: "UZS", rate: 12000, fetchedAt },
    ]);
    await sendText(bot, "/currency ABC", cmd("/currency ABC"));
    expect(lastSent().payload.text).toContain("Не знаю такую валюту");
    await sendText(bot, "/currency вон", cmd("/currency вон"));
    expect(lastSent().payload.text).toContain("Не знаю такую валюту");
    expect(await baseCurrency()).toBe("CHF");
    await sendText(bot, "/currency krw", cmd("/currency krw"));
    expect(await baseCurrency()).toBe("KRW");
  });

  it("shows the guessed currency and time zone right after the first private welcome, with buttons to change them", async () => {
    const alexey = { id: 77, is_bot: false, first_name: "Alexey", language_code: "en" };
    mockExtraction([item({ kind: "balance_set", amount: 500000 })]);
    await sendText(bot, "у меня 500000", { from: alexey, chat: { id: alexey.id, type: "private" } });
    const setup = sent().find((c) => String(c.payload.text).includes("Currency: <b>UZS</b>"));
    expect(String(setup?.payload.text)).toContain("Asia/Tashkent");
    expect(JSON.stringify(setup?.payload.reply_markup)).toContain('"set:cur"');
    expect(JSON.stringify(setup?.payload.reply_markup)).toContain('"set:tz"');
  });

  it("offers to count in the currency a record was corrected to, and a bill paid without a currency keeps its own", async () => {
    const baseCurrency = async () => (await getHouseholdByChatId(handle.db, chat.id))?.baseCurrency;
    await sendText(bot, "/currency UZS", { entities: [{ type: "bot_command", offset: 0, length: 9 }] });
    expect(await baseCurrency()).toBe("UZS");
    mockExtraction([item({ amount: 47000, category: "groceries", note: "купанг" })]);
    await sendText(bot, "+ купанг 47000");
    const tx = (await listRecentTransactions(handle.db, 1))[0]!;
    expect(tx).toMatchObject({ note: "купанг", currency: "UZS" });

    mockExtraction([item({ kind: "correction", currency: "KRW", currencyStated: true, changed: { currency: "KRW" } })]);
    await sendText(bot, "это в вонах", { reply_to_message: { message_id: tx.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect((await listRecentTransactions(handle.db, 1))[0]).toMatchObject({ id: tx.id, currency: "KRW" });
    const offer = lastSent();
    expect(offer.payload.text).toContain("Считать в KRW по умолчанию?");
    expect(offer.payload.text).toContain("UZS");
    expect(JSON.stringify(offer.payload.reply_markup)).toContain("cur:set:KRW");

    // An amount fix that keeps the currency does not ask again.
    calls.length = 0;
    mockExtraction([item({ kind: "correction", amount: 48000, changed: { amount: 48000 } })]);
    await sendText(bot, "не 47, а 48", { reply_to_message: { message_id: tx.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect(sent().some((c) => String(c.payload.text).includes("по умолчанию"))).toBe(false);

    await press(bot, "cur:keep", 9001, String(offer.payload.text));
    expect(calls.some((c) => c.method === "deleteMessage")).toBe(true);
    expect(await baseCurrency()).toBe("UZS");
    await press(bot, "cur:set:KRW", 9002, String(offer.payload.text));
    expect(await baseCurrency()).toBe("KRW");
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)?.payload.text).toContain("Теперь считаю в KRW");

    mockExtraction([item({ kind: "recurring_payment", note: "аренда", amount: 500, currency: "USD", currencyStated: true, dayOfMonth: 1, category: "loans" })]);
    await sendText(bot, "+ аренда 500$ каждое 1 число");
    mockExtraction([item({ kind: "payment_done", target: "аренда", note: "оплатили аренду", amount: 500, currency: "KRW" })]);
    await sendText(bot, "оплатили аренду 500");
    expect((await listRecentTransactions(handle.db, 1))[0]).toMatchObject({ note: "аренда", amount: 500, currency: "USD" });
  });
  it("shows lists when asked in words, warns about a duplicate and removes reminders from the list", async () => {
    const tz = "Asia/Tashkent";
    const day = DateTime.now().setZone(tz).plus({ days: 3 }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "митап течстар", dueAt: day.toJSDate(), timeSpecified: true })]);
    await sendText(bot, "+ напомни про митап течстар");
    expect(lastSent().payload.text).not.toContain("Похожее");
    // The same day again, with a typo: created, but the family is told.
    mockExtraction([item({ kind: "reminder", note: "завтра митап техстар", dueAt: day.set({ hour: 13 }).toJSDate(), timeSpecified: true })]);
    await sendText(bot, "+ напомни завтра митап техстар");
    expect(lastSent().payload.text).toContain("Похожее напоминание уже есть");
    expect(lastSent().payload.text).toContain("митап течстар");

    // "What is there this month?": everything ahead in one message, no question back.
    const today = DateTime.now().setZone(tz).toISODate()!;
    mockExtraction([item({ kind: "list_request", target: "overview", date: today, hasDate: true, dateTo: day.toISODate()! })]);
    await sendText(bot, "Мадат в этом месяце какие есть");
    expect(lastSent().payload.text).toMatch(/^📋 <b>/);
    expect(lastSent().payload.text).toContain("Открытые напоминания");
    expect(lastSent().payload.text).toContain("митап течстар");

    // A bare "напоминания" in reply to the bot: the numbered list with a delete button per line.
    mockExtraction([item({ kind: "list_request", target: "reminders" })]);
    await sendText(bot, "напоминания", { reply_to_message: { message_id: 1, from: me, chat, date: 1, text: "Что показать?" } });
    const list = lastSent();
    expect(list.payload.text).toMatch(/\d+\. .*завтра митап техстар/);
    const dup = (await listOpenReminders(handle.db, 1, 100, { kind: "reminder" })).find((r) => r.title === "завтра митап техстар")!;
    expect(JSON.stringify(list.payload.reply_markup)).toContain(`rem:rm:${dup.id}`);
    await press(bot, `rem:rm:${dup.id}`, 5555, String(list.payload.text));
    expect((await getReminder(handle.db, dup.id))?.status).toBe("cancelled");
    const redrawn = String(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text);
    expect(redrawn).toContain("митап течстар");
    expect(redrawn).not.toContain("завтра митап техстар");
  });

  it("repeats a reminder, schedules the next one after each alert, takes a new time and stops", async () => {
    const tz = "Asia/Tashkent";
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const soon = DateTime.now().setZone(tz).plus({ hours: 2 }).set({ second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "записать расходы", dueAt: soon.toJSDate(), timeSpecified: true, repeat: "daily" })]);
    await sendText(bot, "+ каждый день напоминай записать расходы");
    const confirm = lastSent();
    expect(confirm.payload.text).toContain(`Буду напоминать <b>каждый день в ${soon.toFormat("HH:mm")}</b>`);
    expect(JSON.stringify(confirm.payload.reply_markup)).toContain("rser:del:");
    const occurrences = async () => (await listOpenReminders(handle.db, 1, 100, { kind: "reminder" })).filter((r) => r.title === "записать расходы");
    const [first] = await occurrences();
    expect(first?.dueAt.getTime()).toBe(soon.toMillis());
    const seriesId = first!.seriesId!;

    // The alert goes out with a "stop" button, and the next day's occurrence is scheduled; the sent one stays open.
    await updateReminder(handle.db, first!.id, { dueAt: new Date(Date.now() - 1000) });
    const before = sent().length;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    try {
      await createScheduler(bot.api, { db: handle.db }).tick();
    } finally {
      vi.unstubAllGlobals();
    }
    const alert = sent().slice(before).find((c) => String(c.payload.text).includes("записать расходы"))!;
    expect(JSON.stringify(alert.payload.reply_markup)).toContain(`rser:stop:${seriesId}:${first!.id}`);
    expect((await occurrences()).map((r) => r.status).sort()).toEqual(["scheduled", "sent"]);

    // A new time in reply to the confirmation moves the series and its waiting occurrence.
    const series = (await getSeries(handle.db, seriesId))!;
    mockExtraction([item({ kind: "correction", dueAt: soon.set({ hour: 20, minute: 30 }).toJSDate(), timeSpecified: true })]);
    await sendText(bot, "в 20:30", { reply_to_message: { message_id: series.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect(await getSeries(handle.db, seriesId)).toMatchObject({ hour: 20, minute: 30 });
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("каждый день в 20:30");
    const upcoming = (await occurrences()).find((r) => r.status === "scheduled")!;
    expect(DateTime.fromJSDate(upcoming.dueAt).setZone(tz).toFormat("HH:mm")).toBe("20:30");

    await sendText(bot, "/reminders", cmd("/reminders"));
    expect(lastSent().payload.text).toContain("записать расходы 🔁");

    // 🔕 under the alert: no more occurrences, the alert itself is done.
    await press(bot, `rser:stop:${seriesId}:${first!.id}`, 4242, String(alert.payload.text));
    expect((await getSeries(handle.db, seriesId))?.active).toBe(false);
    expect((await getReminder(handle.db, first!.id))?.status).toBe("done");
    expect(await occurrences()).toHaveLength(0);
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("Больше не напоминаю");

    // Weekly without a time: the household default, with a button to pick the hour.
    const monday = DateTime.now().setZone(tz).plus({ weeks: 1 }).set({ weekday: 1, hour: 9, minute: 0, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "вынести мусор", dueAt: monday.toJSDate(), timeSpecified: false, repeat: "weekly", weekdays: [1] })]);
    await sendText(bot, "+ каждый понедельник вынести мусор");
    expect(lastSent().payload.text).toContain("время по умолчанию");
    expect(lastSent().payload.text).toMatch(/каждую неделю \(пн\) в \d\d:00/);
    const trash = (await listOpenReminders(handle.db, 1, 100, { kind: "reminder" })).find((r) => r.title === "вынести мусор");
    expect(trash?.defaultTime).toBe(true);
    await press(bot, `rser:time:${trash!.seriesId}:8`, 4343, "x");
    expect(await getSeries(handle.db, trash!.seriesId!)).toMatchObject({ hour: 8, minute: 0 });
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("каждую неделю (пн) в 08:00");

    // "И так каждый день" in reply to a one-off reminder: it becomes a repeating one from its own day and time.
    const later = DateTime.now().setZone(tz).plus({ days: 2 }).set({ hour: 7, minute: 45, second: 0, millisecond: 0 });
    mockExtraction([item({ kind: "reminder", note: "выпить таблетку", dueAt: later.toJSDate(), timeSpecified: true })]);
    await sendText(bot, "+ напомни послезавтра в 7:45 выпить таблетку");
    const pill = (await listOpenReminders(handle.db, 1, 100, { kind: "reminder" })).find((r) => r.title === "выпить таблетку")!;
    mockExtraction([item({ kind: "correction", repeat: "daily" })]);
    await sendText(bot, "и так каждый день", { reply_to_message: { message_id: pill.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect((await getReminder(handle.db, pill.id))?.status).toBe("cancelled");
    const pills = (await listOpenReminders(handle.db, 1, 100, { kind: "reminder" })).filter((r) => r.title === "выпить таблетку");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.dueAt.getTime()).toBe(later.toMillis());
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("каждый день в 07:45");
    // A reply to the same confirmation now reaches the repeating reminder.
    mockExtraction([item({ kind: "correction", note: "выпить витамины", changed: { note: "выпить витамины" } })]);
    await sendText(bot, "не таблетку, а витамины", { reply_to_message: { message_id: pill.botMessageId, from: me, chat, date: 1, text: "x" } });
    expect(await getSeries(handle.db, pills[0]!.seriesId!)).toMatchObject({ title: "выпить витамины" });
  });
  it("tracks a loan: term, money left, early repayment, payment, payoff and reopen", async () => {
    const cmd = (text: string) => ({ entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] });
    const yandex = async () => (await listRecurring(handle.db, 1, false)).find((rp) => rp.name === "Яндекс")!;

    // A loan with its term: the confirmation says what is left and how many payments.
    mockExtraction([item({ kind: "recurring_payment", note: "Яндекс", amount: 1_000_000, dayOfMonth: 28, category: "loans", paymentsLeft: 3 })]);
    await sendText(bot, "+ кредит Яндекс 1 млн каждое 28 число, осталось 3 платежа");
    expect(flat(lastSent().payload.text)).toContain("🏦 Осталось выплатить <b>3 000 000");
    expect(lastSent().payload.text).toContain("платежей: 3");
    const rp = await yandex();
    expect(rp.endPeriod).not.toBeNull();

    // "Сколько у нас кредитов?" and /loans: the same list with the loan and a total.
    mockExtraction([item({ kind: "list_request", target: "loans" })]);
    await sendText(bot, "Мадат сколько у нас кредитов?");
    expect(lastSent().payload.text).toContain("🏦 <b>Кредиты</b>");
    expect(lastSent().payload.text).toContain("<b>Яндекс</b>");
    await sendText(bot, "/loans", cmd("/loans"));
    expect(flat(lastSent().payload.text)).toContain("<b>Яндекс</b> · 1 000 000");

    // The bank says what is left: the later statement counts, the stated term still gives the last month.
    mockExtraction([item({ kind: "loan_update", target: "Яндекс", debtLeft: 2_500_000 })]);
    await sendText(bot, "+ по Яндексу осталось 2.5 млн");
    expect(flat(lastSent().payload.text)).toContain("Осталось выплатить <b>2 500 000");
    expect(await yandex()).toMatchObject({ debtLeft: 2_500_000, endPeriod: rp.endPeriod });
    expect((await listEdits(handle.db, "recurring", rp.id)).length).toBeGreaterThan(0);

    // The whole sum of the loan: the share paid shows up; the sum is not taken for the money left.
    mockExtraction([item({ kind: "loan_update", target: "Яндекс", amount: 5_000_000, loanTotal: 5_000_000 })]);
    await sendText(bot, "+ Яндекс брали на 5 млн");
    expect(lastSent().payload.text).toContain("выплачено 50%");
    expect(await yandex()).toMatchObject({ principal: 5_000_000, debtLeft: 2_500_000 });
    await sendText(bot, "/loans", cmd("/loans"));
    expect(lastSent().payload.text).toContain("выплачено 50%");

    // An early repayment: an expense linked to the loan with no month, taken off what is left; the end is estimated.
    mockExtraction([item({ kind: "loan_prepayment", target: "Яндекс", amount: 500_000, category: "loans" })]);
    await sendText(bot, "+ досрочно внесли 500к по Яндексу");
    const early = flat(lastSent().payload.text);
    expect(early).toContain("🏦 <b>Досрочно</b> · Яндекс · 500 000");
    expect(early).toContain("Осталось выплатить <b>2 000 000");
    expect(early).toContain("платежей: ≈ 2");
    const [prepaid] = await listRecentTransactions(handle.db, 1, 1);
    expect(prepaid).toMatchObject({ recurringPaymentId: rp.id, period: null, category: "loans", amount: 500_000 });

    // The monthly payment marks its month and is taken off as well.
    mockExtraction([item({ kind: "payment_done", target: "Яндекс" })]);
    await sendText(bot, "+ оплатили Яндекс");
    expect(flat(lastSent().payload.text)).toContain("Осталось выплатить <b>1 000 000");
    const [paid] = await listRecentTransactions(handle.db, 1, 1);
    expect(paid?.recurringPaymentId).toBe(rp.id);
    expect(paid?.period).not.toBeNull();
    expect((await yandex()).lastPaidPeriod).toBe(paid!.period);

    // Paying off the rest closes the loan with congratulations and a way back.
    mockExtraction([item({ kind: "loan_prepayment", target: "Яндекс", amount: 1_000_000, category: "loans" })]);
    await sendText(bot, "+ закрыли Яндекс, внесли последний миллион");
    const congrats = lastSent();
    expect(congrats.payload.text).toContain("🎉 <b>Яндекс</b> — выплачено!");
    expect(JSON.stringify(congrats.payload.reply_markup)).toContain(`loan:open:${rp.id}`);
    expect((await yandex()).active).toBe(false);
    await sendText(bot, "/loans", cmd("/loans"));
    expect(lastSent().payload.text).not.toContain("Яндекс");

    // "↩ Ещё платим": back in the list without a term, waiting for what is left.
    await press(bot, `loan:open:${rp.id}`, 6161, String(congrats.payload.text));
    expect(await yandex()).toMatchObject({ active: true, endPeriod: null, debtLeft: null, principal: 5_000_000, botMessageId: 6161 });
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)!.payload.text).toContain("снова в списке");

    // Deleting the monthly payment opens its month again.
    await press(bot, `tx:del:${paid!.id}`, 6262, "x");
    expect((await yandex()).lastPaidPeriod).not.toBe(paid!.period);

    // The monthly summary has a loans line.
    await sendText(bot, "/summary", cmd("/summary"));
    expect(lastSent().payload.text).toContain("🏦 Кредиты:");
  });
});
