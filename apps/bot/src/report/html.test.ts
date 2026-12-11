import { describe, expect, it } from "vitest";
import type { ReportData, Transaction } from "@madat/core";
import { EMPTY_OUTLOOK, monthPeriod, previousPeriod, weekPeriod } from "@madat/core";
import { renderReportHtml } from "./html.js";

function tx(partial: Partial<Transaction>): Transaction {
  return {
    id: 1, householdId: 1, userId: null, kind: "expense", amount: 1000, currency: "UZS", amountBase: 1000, baseCurrency: "UZS", category: "groceries",
    note: "", items: null, occurredOn: "2026-10-05", status: "confirmed", confidence: 1, recurringPaymentId: null, period: null, planId: null, goalId: null,
    sourceChatId: null, sourceMessageId: null, botMessageId: null, createdAt: new Date(), updatedAt: new Date(), ...partial,
  };
}

const cat = (category: string, amount: number, share: number) => ({ category, emoji: "", amount, count: 1, share, prevAmount: 0, delta: amount, deltaPct: null });

function data(partial: Partial<ReportData> = {}): ReportData {
  const period = monthPeriod("2026-10");
  return {
    period, prevPeriod: previousPeriod(period), currency: "UZS", income: 0, expense: 700, net: -700, prevIncome: 0, prevExpense: 0, hasPrev: false,
    expenseDeltaPct: null, incomeDeltaPct: null, avgPerDay: 22, biggest: [], unconverted: [], incomeCategories: [], month: null, byPerson: [], names: {},
    categories: ["groceries", "dining", "transport", "health", "kids", "pets", "gifts"].map((c, i) => cat(c, 100, i === 0 ? 16 : 14)),
    transactions: [tx({ note: '<script>alert("x")</script>' }), tx({ id: 2, kind: "income", category: "salary", occurredOn: "2026-10-06" })],
    ...partial,
  };
}

describe("renderReportHtml", () => {
  it("escapes user text, folds small categories into a hatched Other and blocks the network", () => {
    const html = renderReportHtml({ locale: "ru", tz: "Asia/Tashkent", assistantName: "Кекс<ик>", title: "Семья & друзья", data: data() });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("Кекс&lt;ик&gt;");
    expect(html).toContain("Семья &amp; друзья");
    expect(html).toContain("Прочее");
    expect(html).toContain('class="hatch"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('dir="ltr"');
    expect(html).toContain("Все операции (2)");
    expect(html).not.toContain("Лимиты");
  });

  it("draws the mark and Lucide category icons instead of emoji, in the brand colours", () => {
    const html = renderReportHtml({ locale: "en", tz: "UTC", assistantName: "Madat", title: null, data: data() });
    expect(html).toContain('viewBox="0 0 64 64"'); // the mark in the header
    expect(html).toContain('<span class="cat"><svg'); // category labels carry an icon
    expect(html).toContain("--accent:#E40163");
    expect(html).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
  });

  it("names who recorded what in a group, lists positions, and keeps a private report nameless", () => {
    const group = data({
      names: { 1: "Zoir", 2: "Malika" },
      byPerson: [
        { userId: 1, name: "Zoir", expense: 500, income: 0, share: 71, count: 1 },
        { userId: 2, name: "Malika", expense: 200, income: 0, share: 29, count: 1 },
      ],
      transactions: [
        tx({ userId: 1, amount: 333, note: "корзинка + виноград", items: [{ amount: 313, note: "корзинка", userId: 1 }, { amount: 20, note: "виноград", userId: 2 }] }),
        tx({ id: 2, userId: 2, amount: 200, note: "кафе", category: "dining" }),
      ],
    });
    const html = renderReportHtml({ locale: "ru", tz: "UTC", assistantName: "Madat", title: "Семья", data: group });
    expect(html).toContain("Кто сколько потратил");
    expect(html).toContain("<th>Кто</th>");
    expect(html).toContain("виноград");
    expect(html).toContain("Malika");
    // The same data from a private chat: one person, so no author column and no split.
    const alone = renderReportHtml({ locale: "ru", tz: "UTC", assistantName: "Madat", title: null, data: group });
    expect(alone).not.toContain("Кто сколько потратил");
    expect(alone).not.toContain("<th>Кто</th>");
  });

  it("lists loans in a monthly report: share paid when the whole sum is known, the totals after", () => {
    const loan = { dayOfMonth: 15, paidOff: false, estimated: false, currency: "UZS" };
    const loans = {
      loans: [
        { ...loan, id: 1, name: "Ипотека <дом>", amount: 4_500_000, left: 180_000_000, paymentsLeft: 40, endPeriod: "2030-03", principal: 300_000_000, paidPct: 40 },
        { ...loan, id: 2, name: "Рассрочка", amount: 800_000, left: null, paymentsLeft: null, endPeriod: null, principal: null, paidPct: null },
      ],
      monthly: 5_300_000, left: 180_000_000, unknown: 1, principal: 300_000_000, paidPct: 40,
    };
    const html = renderReportHtml({
      locale: "ru", tz: "UTC", assistantName: "Madat", title: null,
      data: data({ month: { outlook: EMPTY_OUTLOOK, insights: null, balance: null, loans, afterRequired: null } }),
    });
    const flat = html.replace(/[\u00a0\u202f]/g, " ");
    expect(flat).toContain("<h2>Кредиты</h2>");
    expect(flat).toContain("Ипотека &lt;дом&gt;");
    expect(flat).toContain("выплачено 40% из 300 000 000");
    expect(flat).toContain("платежей: 40 · последний — март 2030");
    expect(flat).toContain("остаток не указан");
    expect(flat).toContain("осталось выплатить 180 000 000");
    expect(renderReportHtml({ locale: "ru", tz: "UTC", assistantName: "Madat", title: null, data: data() })).not.toContain("<h2>Кредиты</h2>");
  });

  it("shows the money on hand, the required payments and what stays after them in a monthly report", () => {
    const forecast = { payments: 1_199_000, plans: 1_900_000, goals: 0, ahead: 3_099_000, free: 33_000_000, daysLeft: 20, perDay: 1_000_000 };
    const month = {
      outlook: { ...EMPTY_OUTLOOK, forecast },
      insights: null,
      loans: null,
      balance: { current: 10_000_000, asOf: "2026-10-30", amount: 100_000, currency: "UZS" },
      afterRequired: { onHand: 10_000_000, required: 3_099_000, after: 6_901_000, perDay: 345_050 },
    };
    const flat = renderReportHtml({ locale: "ru", tz: "UTC", assistantName: "Madat", title: null, data: data({ month }) }).replace(/[\u00a0\u202f]/g, " ");
    expect(flat).toContain("Остаток на сегодня: <b>10 000 000");
    expect(flat).toContain("Обязательные платежи в этом месяце: <b>3 099 000");
    expect(flat).toContain("(платежи 1 199 000");
    expect(flat).toContain("После обязательных платежей останется: <b>6 901 000");
    expect(flat).toContain("≈ 345 050");
    expect(flat).not.toContain("Свободно");
    const short = { ...month, afterRequired: { onHand: 1_000_000, required: 3_099_000, after: -2_099_000, perDay: null } };
    const shortHtml = renderReportHtml({ locale: "ru", tz: "UTC", assistantName: "Madat", title: null, data: data({ month: short }) }).replace(/[\u00a0\u202f]/g, " ");
    expect(shortHtml).toContain("На обязательные платежи не хватает: <b>2 099 000");
  });

  it("goes right-to-left for Arabic and skips month-only blocks for a week", () => {
    const week = weekPeriod("2026-10-20");
    const html = renderReportHtml({ locale: "ar", tz: "UTC", assistantName: "Madat", title: null, data: data({ period: week, prevPeriod: previousPeriod(week) }) });
    expect(html).toContain('dir="rtl"');
    expect(html).not.toContain('class="forecast"');
  });
});
