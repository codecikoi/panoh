import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { EMPTY_OUTLOOK, computeAfterRequired, computeSummary, type Balance, type BalanceInfo, type Household, type MonthlySummary, type Transaction } from "@madat/core";
import type { Scope } from "./context.js";
import { balanceAnswerText, summaryText } from "./render.js";

const scope: Scope = { household: {} as Household, locale: "ru", tz: "Asia/Tashkent", currency: "UZS", categories: new Map(), names: new Map() };
const flat = (s: string) => s.replace(/[  ]/g, " ");

const balance = (current: number): BalanceInfo => ({
  checkpoint: { asOf: "2026-10-30" } as Balance,
  start: 100000,
  income: current + 1000000 - 100000,
  expense: 1000000,
  current,
  currency: "UZS",
});

const outlook: MonthlySummary["outlook"] = {
  ...EMPTY_OUTLOOK,
  payments: [
    { id: 1, name: "телефон", amount: 642000, date: "2026-12-18", overdue: false },
    { id: 2, name: "тренажёр <зал>", amount: 557000, date: "2026-12-05", overdue: true },
  ],
  plans: [
    { id: 9, title: "налог за машину", amount: 1900000, originalAmount: 207890, currency: "KRW", category: "transport", date: "2026-12-20", approximate: false, overdue: false },
  ],
  forecast: { payments: 1199000, plans: 1900000, goals: 0, ahead: 3099000, free: 33000000, daysLeft: 20, perDay: null },
};

const ask = (current: number | null, o = outlook) =>
  flat(balanceAnswerText(scope, { balance: current === null ? null : balance(current), budgets: [], category: null, spentInCategory: null, outlook: o }));

describe("how much is left", () => {
  it("shows the money on hand, what must still be paid this month and what stays after it", () => {
    const text = ask(10000000);
    expect(text).toContain("🧮 Остаток на сегодня: <b>10 000 000 UZS</b>");
    expect(text).toContain("📌 Обязательные платежи в этом месяце: <b>3 099 000 UZS</b>");
    expect(text).toContain("✅ После обязательных платежей останется: <b>6 901 000 UZS</b>");
    // Earliest first; an overdue bill is marked, with how to clear it; a plan in another currency shows both sums.
    const gym = text.indexOf("💳 тренажёр &lt;зал&gt; · 557 000 UZS");
    expect(gym).toBeGreaterThan(0);
    expect(gym).toBeLessThan(text.indexOf("💳 телефон · 642 000 UZS"));
    expect(text).toMatch(/тренажёр &lt;зал&gt; · 557 000 UZS · 5 дек\.? · ⏳ не отмечено/);
    expect(text.trim().split("\n").at(-1)).toContain("«оплатили тренажёр &lt;зал&gt;»");
    expect(text).toMatch(/🗓 налог за машину · 207 890 ₩ ≈ 1 900 000 UZS · 20 дек/);
    // The month forecast from income received is not shown next to it any more.
    expect(text).not.toContain("Свободно");
  });

  it("says how much is missing when the bills are more than the money on hand", () => {
    expect(ask(1000000)).toContain("⚠️ На обязательные платежи не хватает: <b>2 099 000 UZS</b>");
  });

  it("shows only the money on hand when nothing is left to pay, and caps a long list", () => {
    const paidUp = ask(10000000, { ...EMPTY_OUTLOOK, forecast: { ...outlook.forecast!, payments: 0, plans: 0, ahead: 0 } });
    expect(paidUp).toContain("Остаток на сегодня");
    expect(paidUp).not.toContain("Обязательные");
    const many = Array.from({ length: 9 }, (_, i) => ({ id: i, name: `платёж ${i}`, amount: 1000, date: `2026-12-${String(20 + i)}`, overdue: false }));
    const long = ask(10000000, { ...outlook, payments: many, plans: [], forecast: { ...outlook.forecast!, ahead: 9000 } });
    expect(long).toContain("платёж 5");
    expect(long).not.toContain("платёж 6");
    expect(long).toContain("… и ещё 3");
    expect(long).not.toContain("оплатили");
  });

  it("keeps the month forecast when the money on hand is unknown", () => {
    const text = ask(null);
    expect(text).toContain("Пока не знаю, сколько у вас есть");
    expect(text).toContain("✅ Свободно: <b>33 000 000 UZS</b>");
    expect(text).not.toContain("Обязательные");
  });
});

describe("the summary's money block", () => {
  const summary = (current: number | null) => {
    const tx = { kind: "expense", amount: 50000, currency: "UZS", amountBase: 50000, baseCurrency: "UZS", category: "groceries", note: "", occurredOn: "2026-12-05", items: null, userId: null } as unknown as Transaction;
    const s = computeSummary({ month: "2026-12", currency: "UZS", now: DateTime.fromISO("2026-12-11T12:00", { zone: "Asia/Tashkent" }), transactions: [tx], prevTransactions: [] });
    s.outlook = outlook;
    s.balance = current === null ? null : { current, asOf: "2026-10-30", amount: 100000, currency: "UZS" };
    s.afterRequired = computeAfterRequired(s.balance, s.outlook);
    return flat(summaryText(scope, s));
  };

  it("reads like the answer to how much is left once the money on hand is known", () => {
    const text = summary(10000000);
    expect(text).toContain("🧮 Остаток на сегодня: <b>10 000 000 UZS</b>");
    expect(text).toContain("📌 Обязательные платежи в этом месяце: <b>3 099 000 UZS</b> (платежи 1 199 000 UZS, планы 1 900 000 UZS)");
    expect(text).toContain("✅ После обязательных платежей останется: <b>6 901 000 UZS</b> · ≈ 345 050 UZS в день до конца месяца");
    expect(text).not.toContain("Свободно");
    expect(text).not.toContain("Ещё предстоит");
    expect(summary(1000000)).toContain("⚠️ На обязательные платежи не хватает: <b>2 099 000 UZS</b>");
  });

  it("keeps the forecast from income received while the money on hand is unknown", () => {
    const text = summary(null);
    expect(text).toContain("Ещё предстоит в этом месяце");
    expect(text).not.toContain("Остаток на сегодня");
  });
});
