import { and, eq, inArray } from "drizzle-orm";
import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { recurringPayments, transactions, type Household, type RecurringPayment, type Transaction } from "../db/schema.js";
import { nextDueDate, shiftMonthKey, todayISO } from "../dates.js";
import { convert, roundMoney, type RateTable } from "../money.js";
import { getRates } from "./rates.js";

/**
 * A loan is a recurring payment in the loans category, or any bill the family gave a term or a remaining sum
 * (an instalment plan filed elsewhere). What is left is counted from what the family said, never guessed:
 * - a term ("до июня 2027", "осталось 14 платежей") → the monthly payment × the payments still to make;
 * - a remaining sum ("осталось 12 млн") → that sum minus every payment recorded on the loan since.
 * When both are known, the one stated later counts for the sum; the term still gives the last month.
 */
export function isLoan(rp: Pick<RecurringPayment, "category" | "endPeriod" | "debtLeft" | "principal">): boolean {
  return rp.category === "loans" || rp.endPeriod !== null || rp.debtLeft !== null || rp.principal !== null;
}

export interface LoanStat {
  id: number;
  name: string;
  /** Monthly payment, loan currency; null when the family never named it. */
  amount: number | null;
  currency: string;
  dayOfMonth: number;
  /** Money still to pay (loan currency); null when neither a term (with a payment) nor a remaining sum is known. */
  left: number | null;
  /** Payments still to make, this month's unpaid one included; null when unknown. */
  paymentsLeft: number | null;
  /** Month (YYYY-MM) of the last payment; null when unknown. */
  endPeriod: string | null;
  /** paymentsLeft / endPeriod are worked out from the money left (no term, or an early repayment since), not stated. */
  estimated: boolean;
  /** Nothing is left to pay: the term is over or the money left reached zero. */
  paidOff: boolean;
  /** The whole sum of the loan as the family named it (loan currency); null when never said. */
  principal: number | null;
  /** Share of the loan already paid, 0–100: (principal − left) / principal; null without both or when left is above the principal (interest). */
  paidPct: number | null;
}

type LoanRow = Pick<
  RecurringPayment,
  "id" | "name" | "amount" | "currency" | "dayOfMonth" | "lastPaidPeriod" | "createdAt" | "endPeriod" | "endSetAt" | "debtLeft" | "debtSetAt" | "principal"
>;

/** Months from `from` to `to`, both included (0 or less when `to` is earlier). */
export function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm) + 1;
}

/**
 * The first month whose payment is still to make: never before this month (earlier months are behind the family,
 * recorded or not), never before the first payment the bot tracked, and after the last month marked paid.
 */
export function firstUnpaidPeriod(rp: Pick<RecurringPayment, "dayOfMonth" | "lastPaidPeriod" | "createdAt">, tz: string, today = todayISO(tz)): string {
  const created = DateTime.fromJSDate(rp.createdAt).setZone(tz).toISODate()!;
  const candidates = [today.slice(0, 7), nextDueDate(rp.dayOfMonth, created).slice(0, 7)];
  if (rp.lastPaidPeriod) candidates.push(shiftMonthKey(rp.lastPaidPeriod, 1));
  return candidates.sort().at(-1)!;
}

export function computeLoan(rp: LoanRow, linked: Transaction[], tz: string, rates: RateTable, today = todayISO(tz)): LoanStat {
  const first = firstUnpaidPeriod(rp, tz, today);
  const own = linked.filter((tx) => tx.recurringPaymentId === rp.id && tx.status === "confirmed");
  // A payment in another currency without a rate cannot be taken off; it is left out rather than guessed.
  const sum = (rows: Transaction[]) => rows.reduce((total, tx) => total + (convert(tx.amount, tx.currency, rp.currency, rates) ?? 0), 0);
  const since = (at: Date | null) => (at ? own.filter((tx) => tx.createdAt.getTime() > at.getTime()) : []);

  const amount = rp.amount !== null && rp.amount > 0 ? rp.amount : null;
  const scheduled = rp.endPeriod ? Math.max(0, monthsBetween(first, rp.endPeriod)) : null;
  // Early repayments (linked records with no month) made after the term was stated.
  const prepaid = sum(since(rp.endSetAt).filter((tx) => tx.period === null));
  const byTerm = scheduled !== null && amount !== null ? scheduled * amount - prepaid : null;
  const byDebt = rp.debtLeft !== null && rp.debtSetAt ? rp.debtLeft - sum(since(rp.debtSetAt)) : null;
  // The later statement wins; on a tie (one message) the sum the family named.
  const debtCounts = byDebt !== null && (byTerm === null || !rp.endSetAt || rp.debtSetAt!.getTime() >= rp.endSetAt.getTime());
  const raw = debtCounts ? byDebt : byTerm;
  const left = raw === null ? null : Math.max(0, roundMoney(raw));

  // The stated schedule holds until an early repayment changes it (or there is no payment to re-plan it with).
  const termHolds = scheduled !== null && (prepaid === 0 || amount === null);
  let paymentsLeft: number | null = null;
  let endPeriod: string | null = null;
  let estimated = false;
  if (termHolds) {
    paymentsLeft = scheduled;
    endPeriod = rp.endPeriod;
  } else if (left !== null && amount !== null) {
    paymentsLeft = Math.ceil(left / amount - 1e-9);
    endPeriod = paymentsLeft > 0 ? shiftMonthKey(first, paymentsLeft - 1) : null;
    estimated = true;
  }
  const paidOff = termHolds ? scheduled === 0 : left !== null && left <= 0;
  const principal = rp.principal !== null && rp.principal > 0 ? rp.principal : null;
  // Left counted from a term includes interest and can be above the sum taken: then there is no honest share to show.
  const paidPct = principal !== null && left !== null && left <= principal ? paidShare(principal - left, principal) : null;
  return {
    id: rp.id,
    name: rp.name,
    amount,
    currency: rp.currency,
    dayOfMonth: rp.dayOfMonth,
    left,
    paymentsLeft,
    endPeriod,
    estimated,
    paidOff,
    principal,
    paidPct,
  };
}

/** Whole percent paid, kept off 0 and 100 unless it really is nothing or everything. */
function paidShare(paid: number, total: number): number {
  if (paid <= 0) return 0;
  if (paid >= total) return 100;
  return Math.min(99, Math.max(1, Math.round((paid / total) * 100)));
}

export interface LoanTerms {
  /** A day in the month of the last payment (ISO date). */
  endDate?: string | null;
  /** Payments still to make, counted from the first unpaid month. */
  paymentsLeft?: number | null;
  /** Money still to pay, loan currency. */
  debtLeft?: number | null;
  /** The whole sum of the loan, loan currency. */
  principal?: number | null;
}

/** The fields to store for a term or a remaining sum stated now; empty when nothing usable was said. */
export function loanPatch(
  rp: Pick<RecurringPayment, "dayOfMonth" | "lastPaidPeriod" | "createdAt">,
  terms: LoanTerms,
  tz: string,
  now = new Date(),
): Partial<Pick<RecurringPayment, "endPeriod" | "endSetAt" | "debtLeft" | "debtSetAt" | "principal">> {
  const patch: Partial<Pick<RecurringPayment, "endPeriod" | "endSetAt" | "debtLeft" | "debtSetAt" | "principal">> = {};
  const count = terms.paymentsLeft;
  if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 600) {
    patch.endPeriod = shiftMonthKey(firstUnpaidPeriod(rp, tz, DateTime.fromJSDate(now).setZone(tz).toISODate()!), count - 1);
    patch.endSetAt = now;
  } else if (terms.endDate && /^\d{4}-\d{2}-\d{2}$/.test(terms.endDate)) {
    patch.endPeriod = terms.endDate.slice(0, 7);
    patch.endSetAt = now;
  }
  if (typeof terms.debtLeft === "number" && Number.isFinite(terms.debtLeft) && terms.debtLeft >= 0) {
    patch.debtLeft = roundMoney(terms.debtLeft);
    patch.debtSetAt = now;
  }
  if (typeof terms.principal === "number" && Number.isFinite(terms.principal) && terms.principal > 0) patch.principal = roundMoney(terms.principal);
  return patch;
}

/** Confirmed records linked to the given recurring payments: monthly payments and early repayments. */
export async function listLoanTransactions(db: Db, householdId: number, ids: number[]): Promise<Transaction[]> {
  if (!ids.length) return [];
  return db
    .select()
    .from(transactions)
    .where(and(eq(transactions.householdId, householdId), inArray(transactions.recurringPaymentId, ids), eq(transactions.status, "confirmed")));
}

export async function loadLoan(db: Db, rp: RecurringPayment, tz: string, rates?: RateTable): Promise<LoanStat> {
  const table = rates ?? (await getRates(db)).rates;
  return computeLoan(rp, await listLoanTransactions(db, rp.householdId, [rp.id]), tz, table);
}

export interface LoansSummary {
  loans: LoanStat[];
  /** Monthly payments of the loans that name one, base currency (a payment without a rate is left out). */
  monthly: number;
  /** Money still to pay over the loans where it is known, base currency; null when none has it. */
  left: number | null;
  /** Loans whose money left is not known (no term with a payment, no remaining sum, or no rate). */
  unknown: number;
  /** The whole sum of the loans that have a share paid (base currency); null when none has. */
  principal: number | null;
  /** Share paid over those loans, 0–100; null when none has a share. */
  paidPct: number | null;
}

export function summarizeLoans(loans: LoanStat[], currency: string, rates: RateTable): LoansSummary {
  let monthly = 0;
  let left: number | null = null;
  let unknown = 0;
  let principal = 0;
  let paid = 0;
  let shared = 0;
  for (const loan of loans) {
    if (loan.amount !== null) monthly += convert(loan.amount, loan.currency, currency, rates) ?? 0;
    const inBase = loan.left === null ? null : convert(loan.left, loan.currency, currency, rates);
    if (inBase === null) unknown++;
    else left = (left ?? 0) + inBase;
    const whole = loan.paidPct === null || loan.principal === null ? null : convert(loan.principal, loan.currency, currency, rates);
    if (whole !== null && inBase !== null) {
      principal += whole;
      paid += whole - inBase;
      shared++;
    }
  }
  return {
    loans,
    monthly: roundMoney(monthly),
    left: left === null ? null : roundMoney(left),
    unknown,
    principal: shared ? roundMoney(principal) : null,
    paidPct: shared ? paidShare(paid, principal) : null,
  };
}

/** The household's active loans, biggest monthly payment first. */
export async function loadLoans(db: Db, household: Household, rates?: RateTable): Promise<LoansSummary> {
  const table = rates ?? (await getRates(db)).rates;
  const rows = (
    await db
      .select()
      .from(recurringPayments)
      .where(and(eq(recurringPayments.householdId, household.id), eq(recurringPayments.active, true)))
  ).filter(isLoan);
  const linked = await listLoanTransactions(db, household.id, rows.map((r) => r.id));
  const stats = rows
    .map((rp) => computeLoan(rp, linked, household.timezone, table))
    .sort((a, b) => (convert(b.amount ?? 0, b.currency, household.baseCurrency, table) ?? 0) - (convert(a.amount ?? 0, a.currency, household.baseCurrency, table) ?? 0));
  return summarizeLoans(stats, household.baseCurrency, table);
}
