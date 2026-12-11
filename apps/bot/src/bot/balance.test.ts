import { describe, expect, it } from "vitest";
import { EMPTY_OUTLOOK, type Balance, type BalanceInfo, type Household, type MonthlySummary } from "@madat/core";
import type { Scope } from "./context.js";
import { balanceAnswerText } from "./render.js";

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
