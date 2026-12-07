import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { createTestDb, type DbHandle } from "../db/client.js";
import type { RecurringPayment, Transaction } from "../db/schema.js";
import { getOrCreateHousehold } from "./households.js";
import { createRecurring, markPaid, periodToPay, unmarkPaid, getRecurring } from "./recurring.js";
import { createTransaction, softDeleteTransaction } from "./transactions.js";
import { computeLoan, firstUnpaidPeriod, isLoan, loadLoans, loanPatch, monthsBetween, summarizeLoans } from "./loans.js";
import { listOpenReminders } from "./reminders.js";

const TZ = "Asia/Tashkent";
const at = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();

function loan(partial: Partial<RecurringPayment> = {}): RecurringPayment {
  return {
    id: 1, householdId: 1, userId: null, name: "Яндекс", amount: 2_000_000, currency: "UZS", category: "loans", dayOfMonth: 15,
    remindDaysBefore: null, active: true, lastPaidPeriod: null, endPeriod: null, endSetAt: null, debtLeft: null, debtSetAt: null, principal: null,
    sourceChatId: null, sourceMessageId: null, botMessageId: null, createdAt: at("2026-10-01T10:00"), updatedAt: at("2026-10-01T10:00"),
    ...partial,
  };
}

let txId = 1;
function payment(amount: number, createdAt: string, period: string | null, partial: Partial<Transaction> = {}): Transaction {
  return {
    id: txId++, householdId: 1, userId: null, kind: "expense", amount, currency: "UZS", amountBase: amount, baseCurrency: "UZS", category: "loans",
    note: "Яндекс", items: null, occurredOn: createdAt.slice(0, 10), status: "confirmed", confidence: 1, recurringPaymentId: 1, period, planId: null,
    goalId: null, sourceChatId: null, sourceMessageId: null, botMessageId: null, createdAt: at(createdAt), updatedAt: at(createdAt), ...partial,
  };
}

describe("loan arithmetic", () => {
  it("counts months and the first unpaid one", () => {
    expect(monthsBetween("2026-12", "2027-06")).toBe(7);
    expect(monthsBetween("2026-12", "2026-12")).toBe(1);
    expect(monthsBetween("2027-01", "2026-12")).toBe(0);
    // This month, unpaid (its day may have passed: still owed).
    expect(firstUnpaidPeriod(loan(), TZ, "2026-12-20")).toBe("2026-12");
    // Paid this month: the next one.
    expect(firstUnpaidPeriod(loan({ lastPaidPeriod: "2026-12" }), TZ, "2026-12-20")).toBe("2027-01");
    // Added after this month's day: the bot tracks from next month.
    expect(firstUnpaidPeriod(loan({ dayOfMonth: 5, createdAt: at("2026-12-07T10:00") }), TZ, "2026-12-07")).toBe("2027-01");
    // Months gone by without a record are behind the family, not owed.
    expect(firstUnpaidPeriod(loan({ lastPaidPeriod: "2026-08" }), TZ, "2026-12-01")).toBe("2026-12");
  });

  it("knows what a loan is", () => {
    expect(isLoan(loan())).toBe(true);
    expect(isLoan(loan({ category: "utilities" }))).toBe(false);
    expect(isLoan(loan({ category: "education", endPeriod: "2027-06" }))).toBe(true);
    expect(isLoan(loan({ category: "education", debtLeft: 5 }))).toBe(true);
    expect(isLoan(loan({ category: "education", principal: 5 }))).toBe(true);
  });

  it("counts a stated term: payment × payments left, the last month as stated", () => {
    const rp = loan({ endPeriod: "2027-06", endSetAt: at("2026-12-01T10:00") });
    expect(computeLoan(rp, [], TZ, {}, "2026-12-07")).toMatchObject({ left: 14_000_000, paymentsLeft: 7, endPeriod: "2027-06", estimated: false, paidOff: false });
    // A monthly payment marks its month: one less to make, the same last month.
    const paid = { ...rp, lastPaidPeriod: "2026-12" };
    expect(computeLoan(paid, [payment(2_000_000, "2026-12-15T10:00", "2026-12")], TZ, {}, "2026-12-15")).toMatchObject({
      left: 12_000_000, paymentsLeft: 6, endPeriod: "2027-06", estimated: false,
    });
    // The last one paid: nothing is left.
    expect(computeLoan({ ...rp, lastPaidPeriod: "2027-06" }, [], TZ, {}, "2027-06-15")).toMatchObject({ left: 0, paymentsLeft: 0, paidOff: true });
    // The term passed without the last payment recorded: over as well.
    expect(computeLoan(rp, [], TZ, {}, "2027-07-01")).toMatchObject({ paidOff: true });
  });

  it("shortens a term by an early repayment and re-plans the last month", () => {
    const rp = loan({ endPeriod: "2027-06", endSetAt: at("2026-12-01T10:00") });
    const early = payment(5_000_000, "2026-12-05T10:00", null);
    const stat = computeLoan(rp, [early], TZ, {}, "2026-12-07");
    expect(stat).toMatchObject({ left: 9_000_000, paymentsLeft: 5, endPeriod: "2027-04", estimated: true, paidOff: false });
    // A deleted early repayment no longer counts.
    expect(computeLoan(rp, [{ ...early, status: "deleted" }], TZ, {}, "2026-12-07")).toMatchObject({ left: 14_000_000, estimated: false });
    // One made before the term was stated is already in it.
    expect(computeLoan(rp, [payment(5_000_000, "2026-11-20T10:00", null)], TZ, {}, "2026-12-07")).toMatchObject({ left: 14_000_000 });
    // Paying it all off closes the loan.
    expect(computeLoan(rp, [payment(14_000_000, "2026-12-05T10:00", null)], TZ, {}, "2026-12-07")).toMatchObject({ left: 0, paidOff: true });
  });

  it("counts down a stated remaining sum by every payment since, and estimates the end", () => {
    const rp = loan({ debtLeft: 12_000_000, debtSetAt: at("2026-12-01T10:00") });
    expect(computeLoan(rp, [], TZ, {}, "2026-12-07")).toMatchObject({ left: 12_000_000, paymentsLeft: 6, endPeriod: "2027-05", estimated: true });
    const after = [payment(2_000_000, "2026-12-15T10:00", "2026-12"), payment(3_000_000, "2026-12-20T10:00", null), payment(2_000_000, "2026-11-15T10:00", "2026-11")];
    expect(computeLoan({ ...rp, lastPaidPeriod: "2026-12" }, after, TZ, {}, "2026-12-20")).toMatchObject({ left: 7_000_000, paymentsLeft: 4, endPeriod: "2027-04" });
    // In another currency: converted at the rate, left out when there is none.
    const usd = payment(100, "2026-12-16T10:00", null, { currency: "USD" });
    expect(computeLoan(rp, [usd], TZ, { UZS: 12_000 }, "2026-12-20").left).toBe(10_800_000);
    expect(computeLoan(rp, [usd], TZ, {}, "2026-12-20").left).toBe(12_000_000);
    // No monthly payment: the sum without an end.
    expect(computeLoan({ ...rp, amount: null }, [], TZ, {}, "2026-12-07")).toMatchObject({ left: 12_000_000, paymentsLeft: null, endPeriod: null });
  });

  it("takes the later statement for the money left; a term stays the last month", () => {
    const both = loan({ endPeriod: "2027-06", endSetAt: at("2026-12-01T10:00"), debtLeft: 11_000_000, debtSetAt: at("2026-12-02T10:00") });
    expect(computeLoan(both, [], TZ, {}, "2026-12-07")).toMatchObject({ left: 11_000_000, paymentsLeft: 7, endPeriod: "2027-06", estimated: false });
    const termLater = { ...both, endSetAt: at("2026-12-03T10:00") };
    expect(computeLoan(termLater, [], TZ, {}, "2026-12-07")).toMatchObject({ left: 14_000_000 });
    // Nothing known: nothing made up.
    expect(computeLoan(loan(), [], TZ, {}, "2026-12-07")).toMatchObject({ left: null, paymentsLeft: null, endPeriod: null, paidOff: false });
  });

  it("shows the share paid of the whole loan, only when it adds up", () => {
    const setAt = at("2026-12-01T10:00");
    const mortgage = computeLoan(loan({ debtLeft: 180_000_000, debtSetAt: setAt, principal: 300_000_000 }), [], TZ, {}, "2026-12-07");
    expect(mortgage).toMatchObject({ left: 180_000_000, principal: 300_000_000, paidPct: 40 });
    // Left counted from a term includes interest and is above the sum taken: no share rather than a wrong one.
    expect(computeLoan(loan({ endPeriod: "2036-12", endSetAt: setAt, principal: 100_000_000 }), [], TZ, {}, "2026-12-07")).toMatchObject({ left: 242_000_000, paidPct: null });
    // Almost nothing and almost everything stay off 0% and 100%.
    expect(computeLoan(loan({ debtLeft: 299_900_000, debtSetAt: setAt, principal: 300_000_000 }), [], TZ, {}, "2026-12-07").paidPct).toBe(1);
    expect(computeLoan(loan({ debtLeft: 100_000, debtSetAt: setAt, principal: 300_000_000 }), [], TZ, {}, "2026-12-07").paidPct).toBe(99);
    expect(computeLoan(loan({ debtLeft: 300_000_000, debtSetAt: setAt, principal: 300_000_000 }), [], TZ, {}, "2026-12-07").paidPct).toBe(0);
    // Without the whole sum, or without what is left: no share.
    expect(computeLoan(loan({ debtLeft: 1_000_000, debtSetAt: setAt }), [], TZ, {}, "2026-12-07").paidPct).toBeNull();
    expect(computeLoan(loan({ principal: 300_000_000 }), [], TZ, {}, "2026-12-07")).toMatchObject({ left: null, paidPct: null });

    // Totals in the base currency, over the loans that have a share.
    const car = computeLoan(loan({ id: 2, amount: 500, currency: "USD", debtLeft: 15_000, debtSetAt: setAt, principal: 20_000 }), [], TZ, {}, "2026-12-07");
    const phone = computeLoan(loan({ id: 3, amount: 800_000 }), [], TZ, {}, "2026-12-07");
    expect(summarizeLoans([mortgage, car, phone], "UZS", { UZS: 12_000 })).toMatchObject({
      monthly: 2_000_000 + 6_000_000 + 800_000, left: 180_000_000 + 180_000_000, unknown: 1, principal: 540_000_000, paidPct: 33,
    });
    expect(summarizeLoans([phone], "UZS", {})).toMatchObject({ principal: null, paidPct: null });
  });

  it("turns what the family said into stored fields", () => {
    const now = at("2026-12-07T10:00");
    const rp = loan({ createdAt: now });
    expect(loanPatch(rp, { paymentsLeft: 14 }, TZ, now)).toEqual({ endPeriod: "2028-01", endSetAt: now });
    expect(loanPatch(rp, { endDate: "2027-06-30", debtLeft: 12_000_000.004 }, TZ, now)).toEqual({ endPeriod: "2027-06", endSetAt: now, debtLeft: 12_000_000, debtSetAt: now });
    expect(loanPatch(rp, { paymentsLeft: 0 }, TZ, now).endPeriod).toBe("2026-11");
    expect(loanPatch(rp, { paymentsLeft: -1, debtLeft: -5, endDate: "июнь", principal: 0 }, TZ, now)).toEqual({});
    expect(loanPatch(rp, { principal: 300_000_000.004 }, TZ, now)).toEqual({ principal: 300_000_000 });
  });

  it("closes the month that was paid late, not the next one", () => {
    expect(periodToPay(loan(), TZ, "2026-12-20")).toBe("2026-12");
    expect(periodToPay(loan(), TZ, "2026-12-10")).toBe("2026-12");
    expect(periodToPay(loan({ lastPaidPeriod: "2026-12" }), TZ, "2026-12-20")).toBe("2027-01");
    expect(periodToPay(loan({ lastPaidPeriod: "2026-12" }), TZ, "2026-12-10")).toBe("2027-01");
  });
});

describe("loans (pglite)", () => {
  let handle: DbHandle;
  beforeAll(async () => {
    handle = await createTestDb();
  });
  afterAll(async () => {
    await handle.close();
  });

  it("lists active loans with linked payments, and a deleted payment opens its month again", async () => {
    const { household } = await getOrCreateHousehold(handle.db, { chatId: -3001, chatType: "supergroup" }, { locale: "ru", currency: "UZS", timezone: TZ });
    const now = new Date();
    const today = DateTime.now().setZone(TZ);
    const rp = await createRecurring(handle.db, {
      householdId: household.id, name: "Яндекс", amount: 1_000_000, currency: "UZS", category: "loans", dayOfMonth: 28,
      ...loanPatch({ dayOfMonth: 28, lastPaidPeriod: null, createdAt: now }, { paymentsLeft: 5 }, TZ, now),
    });
    await createRecurring(handle.db, { householdId: household.id, name: "интернет", amount: 200_000, currency: "UZS", category: "utilities", dayOfMonth: 10 });
    const first = await loadLoans(handle.db, household, {});
    expect(first.loans.map((l) => l.name)).toEqual(["Яндекс"]);
    expect(first).toMatchObject({ monthly: 1_000_000, left: 5_000_000, unknown: 0 });

    const period = firstUnpaidPeriod(rp, TZ);
    const paid = (await markPaid(handle.db, rp, period))!;
    const tx = await createTransaction(handle.db, {
      householdId: household.id, kind: "expense", amount: 1_000_000, currency: "UZS", amountBase: 1_000_000, baseCurrency: "UZS", category: "loans",
      note: "Яндекс", occurredOn: today.toISODate()!, recurringPaymentId: rp.id, period,
    });
    expect((await loadLoans(handle.db, household, {})).left).toBe(4_000_000);

    await softDeleteTransaction(handle.db, tx.id);
    const reopened = (await unmarkPaid(handle.db, paid, period, household))!;
    expect(reopened.lastPaidPeriod).toBe(DateTime.fromFormat(period, "yyyy-LL").minus({ months: 1 }).toFormat("yyyy-LL"));
    expect((await loadLoans(handle.db, household, {})).left).toBe(5_000_000);
    expect((await listOpenReminders(handle.db, household.id, 50)).some((r) => r.recurringPaymentId === rp.id && r.period === period)).toBe(true);
    // An older month than the last paid one changes nothing.
    expect((await unmarkPaid(handle.db, reopened, "2020-01", household))?.lastPaidPeriod).toBe(reopened.lastPaidPeriod);
    expect((await getRecurring(handle.db, rp.id))?.active).toBe(true);
  });
});
