import { describe, expect, it } from "vitest";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { RawExtraction, buildExtractionUserMessage, normalizeItems, type ExtractionContext } from "./extract.js";

const ctx: ExtractionContext = {
  text: "продукты 150к и такси 20к",
  authorName: "Zoir",
  locale: "ru",
  timezone: "Asia/Tashkent",
  baseCurrency: "UZS",
  recurringPayments: [{ name: "кредит", amount: 2000000, currency: "UZS", dayOfMonth: 15 }],
};

describe("normalizeItems", () => {
  it("applies defaults and validates categories", () => {
    const items = normalizeItems(
      [
        { kind: "expense", amount: 150000, currency: null, category: "groceries", note: "продукты", date: null, date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.95 },
        { kind: "expense", amount: -20000, currency: "сум", category: "spaceships", note: "такси", date: "2026-10-12", date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 7 },
        { kind: "none", amount: null, currency: null, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 1 },
      ],
      ctx,
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "expense", amount: 150000, currency: "UZS", category: "groceries" });
    expect(items[1]).toMatchObject({ amount: 20000, currency: "UZS", category: "other", date: "2026-10-12", confidence: 1 });
  });

  it("keeps only changed fields for corrections", () => {
    const [item] = normalizeItems(
      [{ kind: "correction", amount: 115000, currency: null, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 }],
      ctx,
    );
    expect(item?.changed).toEqual({ amount: 115000 });
    expect(item?.timeSpecified).toBe(false);
  });

  it("takes a currency only when the message names it; a guess falls back to the household's", () => {
    const krw = { ...ctx, baseCurrency: "KRW" };
    const raw = (currency: string | null, kind: "expense" | "correction" = "expense") => ({
      kind, amount: kind === "expense" ? 5000 : null, currency, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null,
      day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9,
    });
    // "кофе 5000" in a KRW family: the model's UZS (amount size, Tashkent, earlier records) is a guess.
    expect(normalizeItems([raw("UZS")], { ...krw, text: "кофе 5000" })[0]).toMatchObject({ currency: "KRW", currencyStated: false });
    expect(normalizeItems([raw("KRW")], { ...krw, baseCurrency: "UZS", text: "кофе 5000 вон" })[0]).toMatchObject({ currency: "KRW", currencyStated: true });
    expect(normalizeItems([raw("вона")], { ...krw, baseCurrency: "UZS", text: "кофе 5000 вона" })[0]).toMatchObject({ currency: "KRW", currencyStated: true });
    expect(normalizeItems([raw("USD")], { ...krw, text: "кофе 5$" })[0]).toMatchObject({ currency: "USD", currencyStated: true });
    expect(normalizeItems([raw("CHF")], { ...krw, text: "lunch 30 chf" })[0]).toMatchObject({ currency: "CHF", currencyStated: true });
    expect(normalizeItems([raw("GEL")], { ...krw, text: "обед 30 GEL" })[0]).toMatchObject({ currency: "GEL", currencyStated: true });
    expect(normalizeItems([raw(null)], { ...krw, text: "кофе 5000" })[0]).toMatchObject({ currency: "KRW", currencyStated: false });
    // A correction changes the currency only when the reply names one.
    expect(normalizeItems([raw("KRW", "correction")], { ...ctx, text: "это было в вонах" })[0]?.changed).toEqual({ currency: "KRW" });
    expect(normalizeItems([raw("USD", "correction")], { ...ctx, text: "dollarda edi" })[0]?.changed).toEqual({ currency: "USD" });
    expect(normalizeItems([{ ...raw("UZS", "correction"), amount: 6000 }], { ...krw, text: "не 5000, а 6000" })[0]?.changed).toEqual({ amount: 6000 });
  });

  it("keeps additions and removals of positions apart from a new total", () => {
    const base = { kind: "correction" as const, amount: null, currency: null, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 };
    const [add, remove, both] = normalizeItems(
      [
        { ...base, add_amount: -20000, add_note: " виноград " },
        { ...base, remove_item: "виноград" },
        { ...base, amount: 333000, add_amount: 0, remove_item: "  " },
      ],
      ctx,
    );
    expect(add?.changed).toEqual({ addAmount: 20000, addNote: "виноград" });
    expect(remove?.changed).toEqual({ removeItem: "виноград" });
    expect(both?.changed).toEqual({ amount: 333000 });
  });

  it("converts reminder times from household timezone and keeps the time_specified flag", () => {
    const [item] = normalizeItems(
      [{ kind: "reminder", amount: null, currency: null, category: null, note: "позвонить маме", date: null, date_approximate: false, date_to: null, due_at: "2026-10-15T10:00", day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 }],
      ctx,
    );
    expect(item?.dueAt?.toISOString()).toBe("2026-10-15T05:00:00.000Z");
    expect(item?.timeSpecified).toBe(false);
    const [explicit] = normalizeItems(
      [{ kind: "reminder", amount: null, currency: null, category: null, note: "врач", date: null, date_approximate: false, date_to: null, due_at: "2026-10-15T15:30", day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: true, confidence: 0.9 }],
      ctx,
    );
    expect(explicit?.timeSpecified).toBe(true);
  });

  it("keeps the repeat of a reminder, and a list request's target and period", () => {
    const raw = { amount: null, currency: null, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 };
    const [weekly, stray] = normalizeItems(
      [
        { ...raw, kind: "reminder", note: "вынести мусор", due_at: "2026-11-23T09:00", repeat: "weekly", weekdays: [3, 1, 8, 1] },
        // A repeat on something that is not a reminder is dropped.
        { ...raw, kind: "expense", amount: 5000, repeat: "daily", weekdays: [1] },
      ],
      ctx,
    );
    expect(weekly).toMatchObject({ kind: "reminder", repeat: "weekly", weekdays: [1, 3] });
    expect(stray).toMatchObject({ repeat: null, weekdays: null });
    const [month, unknown] = normalizeItems(
      [
        { ...raw, kind: "list_request", target: "Reminders", date: "2026-11-01", date_to: "2026-11-30" },
        { ...raw, kind: "list_request", target: "everything" },
      ],
      ctx,
    );
    expect(month).toMatchObject({ target: "reminders", date: "2026-11-01", hasDate: true, dateTo: "2026-11-30" });
    expect(unknown).toMatchObject({ target: "overview", hasDate: false, dateTo: null });
  });

  it("puts month-only plans on the last day of the month", () => {
    const [plan, exact] = normalizeItems(
      [
        { kind: "planned_expense", amount: 3000000, currency: null, category: "gifts", note: "подарок на свадьбу", date: "2026-12-01", date_approximate: true, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 },
        { kind: "planned_expense", amount: 2000000, currency: null, category: null, note: "коляска", date: "2026-10-17", date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 },
      ],
      ctx,
    );
    expect(plan).toMatchObject({ date: "2026-12-31", hasDate: true, dateApproximate: true, category: "gifts", timeSpecified: false });
    expect(exact).toMatchObject({ date: "2026-10-17", dateApproximate: false, category: "other" });
    const [fix] = normalizeItems(
      [{ kind: "correction", amount: null, currency: null, category: null, note: "", date: "2026-12-15", date_approximate: false, date_to: null, due_at: null, day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9 }],
      ctx,
    );
    expect(fix?.changed).toEqual({ date: "2026-12-15", dateApproximate: false });
  });

  it("builds a prompt with household context", () => {
    const msg = buildExtractionUserMessage({
      ...ctx,
      replyTo: "expense record: 150000 UZS",
      plans: [{ name: "подарок", amount: 3000000, currency: "UZS", date: "2026-12-31" }],
      goals: [{ name: "отпуск", target: 10000000, currency: "UZS" }],
    });
    expect(msg).toContain('Known planned expenses: "подарок"');
    expect(msg).toContain('Known savings goals: "отпуск"');
    expect(msg).toContain("Asia/Tashkent");
    expect(msg).toContain("Default reminder time when none is given: 09:00");
    expect(msg).toContain('"кредит"');
    expect(msg).toContain("REPLY");
    expect(msg).not.toContain("Most recent record");
    expect(buildExtractionUserMessage({ ...ctx, lastRecord: "planned expense: \"x\"" })).toContain('Most recent record in this chat (the message is not a reply): planned expense: "x"');
    expect(msg).toContain(ctx.text);
    expect(buildExtractionUserMessage({ ...ctx, addressed: true })).toContain("addresses the bot directly");
    expect(buildExtractionUserMessage({ ...ctx, addressed: false })).toContain("does not address the bot");
    expect(msg).not.toContain("address");
  });

  it("files records under the household's own categories, keeps the month total and category requests", () => {
    const own = { ...ctx, customCategories: [{ key: "custom_12", kind: "expense" as const, name: "Машина" }, { key: "custom_13", kind: "income" as const, name: "Аренда" }] };
    const raw = (partial: Partial<Parameters<typeof normalizeItems>[0][number]>) => ({
      kind: "expense" as const, amount: 50000, currency: null, category: null, note: "", date: null, date_approximate: false, date_to: null, due_at: null,
      day_of_month: null, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9, ...partial,
    });
    const items = normalizeItems(
      [
        raw({ category: "custom_12", note: "мойка" }),
        raw({ category: "машина", note: "мойка" }),
        raw({ kind: "income", category: "Аренда", amount: 3000000 }),
        raw({ kind: "expense", category: "Аренда" }),
        raw({ kind: "budget_limit", category: "total", amount: 5000000 }),
        raw({ kind: "expense", category: "total" }),
        raw({ kind: "balance_request", category: "custom_12", amount: null }),
        raw({ kind: "balance_alert", category: null, amount: 100000 }),
        raw({ kind: "category_create", note: "Дача", target: "Income", emoji: "🏡", amount: null }),
        raw({ kind: "category_create", note: "Хобби", target: null, emoji: "", amount: null }),
        raw({ kind: "goal", note: "заначка", amount: null }),
      ],
      own,
    );
    expect(items.map((i) => i.category)).toEqual(["custom_12", "custom_12", "custom_13", "other", "total", "other", "custom_12", null, null, null, null]);
    expect(items[8]).toMatchObject({ kind: "category_create", note: "Дача", target: "income", emoji: "🏡" });
    expect(items[9]).toMatchObject({ kind: "category_create", note: "Хобби", target: "expense", emoji: null });
    expect(items[10]).toMatchObject({ kind: "goal", amount: null });
    // Without the household list, a custom key is not accepted.
    expect(normalizeItems([raw({ category: "custom_12" })], ctx)[0]?.category).toBe("other");
    const msg = buildExtractionUserMessage(own);
    expect(msg).toContain('Household\'s own expense categories (key = name): custom_12 = "Машина"');
    expect(msg).toContain('Household\'s own income categories (key = name): custom_13 = "Аренда"');
    expect(buildExtractionUserMessage({ ...ctx, goals: [{ name: "заначка", target: null, currency: "UZS" }] })).toContain('"заначка" (no target)');
  });

  it("keeps a loan's term and money left only on loan kinds, and marks loans for the model", () => {
    const raw = (partial: Partial<Parameters<typeof normalizeItems>[0][number]>) => ({
      kind: "recurring_payment" as const, amount: 2000000, currency: null, category: "loans", note: "кредит", date: null, date_approximate: false, date_to: null, due_at: null,
      day_of_month: 15, repeat: null, weekdays: [], remind_days_before: null, debt_left: null, payments_left: null, loan_total: null, target: null, emoji: "", add_amount: null, add_note: "", remove_item: "", time_specified: false, confidence: 0.9, ...partial,
    });
    const [created, update, prepay, expense, list] = normalizeItems(
      [
        raw({ date_to: "2027-06-30", debt_left: 12000000, loan_total: 30000000 }),
        raw({ kind: "loan_update", amount: null, target: "кредит", payments_left: 14, debt_left: -5, date_to: "июнь", loan_total: 0 }),
        raw({ kind: "loan_prepayment", amount: 5000000, target: "кредит", debt_left: 7000000, payments_left: 3, date_to: "2027-01-31", loan_total: 9000000 }),
        raw({ kind: "expense", debt_left: 1, payments_left: 2, date_to: "2027-01-31" }),
        raw({ kind: "list_request", amount: null, target: "loans" }),
      ],
      ctx,
    );
    expect(created).toMatchObject({ dateTo: "2027-06-30", debtLeft: 12000000, paymentsLeft: null, amount: 2000000, loanTotal: 30000000 });
    expect(update).toMatchObject({ kind: "loan_update", target: "кредит", paymentsLeft: 14, debtLeft: null, dateTo: null, loanTotal: null });
    expect(prepay).toMatchObject({ kind: "loan_prepayment", amount: 5000000, debtLeft: null, paymentsLeft: null, dateTo: null, loanTotal: null });
    expect(expense).toMatchObject({ debtLeft: null, paymentsLeft: null, dateTo: null });
    expect(list?.target).toBe("loans");
    const msg = buildExtractionUserMessage({ ...ctx, recurringPayments: [{ name: "Яндекс", amount: 2000000, currency: "UZS", dayOfMonth: 15, loan: true }] });
    expect(msg).toContain('"Яндекс" (2000000 UZS, day 15, loan)');
  });

  it("keeps the output schema within the API limit of 16 union-typed fields", () => {
    // The API rejects every request (400) when a structured-output schema has more than 16 nullable/union fields;
    // tests mock the model, so only this count catches it. Use "" or [] for "none" instead of a new nullable field.
    let unions = 0;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      const o = node as Record<string, unknown>;
      if (o.anyOf || Array.isArray(o.type)) unions++;
      Object.values(o).forEach(walk);
    };
    walk((zodOutputFormat(RawExtraction) as unknown as { schema: unknown }).schema);
    expect(unions).toBeGreaterThan(0);
    expect(unions).toBeLessThanOrEqual(16);
  });
});
