import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import type { Household, Transaction } from "../db/schema.js";
import { categoryEmoji, type CategoryLookup, type CustomCategoryInfo } from "../categories.js";
import { currentMonthKey, daysInMonth, monthDateRange, nowIn, shiftMonthKey } from "../dates.js";
import { roundMoney } from "../money.js";
import { listTransactionsForMonth } from "./transactions.js";
import { countReminders, listOpenReminders } from "./reminders.js";
import { listRecurring, upcomingPayments } from "./recurring.js";
import { getRates } from "./rates.js";
import { EMPTY_OUTLOOK, computeOutlook, listActiveGoals, listBudgets, listGoalTransactions, listOpenPlans, type MonthOutlook } from "./planning.js";
import { loadCategoryLookup } from "./categories.js";
import { loadBalance } from "./balance.js";
import { loadMemberNames } from "./households.js";
import { splitByAuthor } from "./items.js";
import { loadLoans, type LoansSummary } from "./loans.js";

export interface CategoryStat {
  category: string;
  emoji: string;
  amount: number;
  count: number;
  share: number;
  prevAmount: number;
  delta: number;
  deltaPct: number | null;
}

export interface BiggestSpend {
  note: string;
  amount: number;
  category: string;
  date: string;
}

export interface UpcomingPaymentInfo {
  name: string;
  amount: number | null;
  currency: string;
  date: string;
  daysLeft: number;
}

/** What one member of the family spent and received over the period (base currency). */
export interface PersonStat {
  userId: number;
  name: string;
  expense: number;
  income: number;
  /** Share of the expenses attributed to a known member, 0–100. */
  share: number;
  /** Records (or positions of records) by this person. */
  count: number;
}

/** The money on hand by the records (see services/balance.ts), for the current month. */
export interface BalanceSummary {
  /** Base currency; null when the checkpoint currency has no rate. */
  current: number | null;
  /** Day of the checkpoint and what the family said they had. */
  asOf: string;
  amount: number;
  currency: string;
}

/**
 * The money on hand, what must still be paid this month (bills not marked paid, open plans, savings still missing:
 * the forecast's "ahead") and what stays after that. Current month only, once the money on hand is known and not
 * below zero; otherwise the forecast from income already received is shown.
 */
export interface AfterRequired {
  onHand: number;
  required: number;
  after: number;
  /** What stays, spread over the days left in the month; null when nothing stays. */
  perDay: number | null;
}

export interface MonthlySummary {
  month: string;
  prevMonth: string;
  currency: string;
  isCurrentMonth: boolean;
  daysElapsed: number;
  daysInMonth: number;
  income: number;
  expense: number;
  net: number;
  prevIncome: number;
  prevExpense: number;
  hasPrev: boolean;
  expenseDeltaPct: number | null;
  incomeDeltaPct: number | null;
  categories: CategoryStat[];
  incomeCategories: CategoryStat[];
  /** Expense categories that appeared this month (none last month); empty when there is no previous month. */
  newCategories: CategoryStat[];
  /** Expense categories that had spending last month and none this month. */
  droppedCategories: CategoryStat[];
  topGrowth: CategoryStat | null;
  topDrop: CategoryStat | null;
  biggest: BiggestSpend[];
  recordCount: number;
  pendingCount: number;
  unconverted: { currency: string; amount: number }[];
  avgPerDay: number;
  projected: number | null;
  upcomingPayments: UpcomingPaymentInfo[];
  openReminders: number;
  doneReminders: number;
  /** Limits, savings goals, planned expenses and the "free money" forecast (forecast only for the current month). */
  outlook: MonthOutlook;
  /** The family's own categories by key, so names can be shown wherever a key appears (chat, dashboard, insights). */
  customCategories: Record<string, CustomCategoryInfo>;
  /** Money on hand by the records; only for the current month and only once the family told the bot a balance. */
  balance: BalanceSummary | null;
  /** Who spent and received how much; only members whose name is known, biggest spender first. */
  byPerson: PersonStat[];
  /**
   * Loans as they stand now (monthly payment, money left, last month): for the current month and the one just
   * ended (the summary sent on the 1st), null for older months and when the family has none.
   */
  loans: LoansSummary | null;
  afterRequired: AfterRequired | null;
}

export interface SummaryInput {
  month: string;
  currency: string;
  now: DateTime;
  transactions: Transaction[];
  prevTransactions: Transaction[];
  pendingCount?: number;
  upcomingPayments?: UpcomingPaymentInfo[];
  openReminders?: number;
  doneReminders?: number;
  outlook?: MonthOutlook;
  categories?: CategoryLookup;
  balance?: BalanceSummary | null;
  /** First names by user id, for the per-person split. */
  members?: ReadonlyMap<number, string>;
  loans?: LoansSummary | null;
}

function baseAmount(tx: Transaction, currency: string): number | null {
  if (tx.amountBase !== null && tx.amountBase !== undefined && tx.baseCurrency === currency) return tx.amountBase;
  if (tx.currency === currency) return tx.amount;
  return null;
}

export function pct(current: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((current - prev) / prev) * 100);
}

export function buildCategoryStats(
  current: Transaction[],
  prev: Transaction[],
  kind: "expense" | "income",
  currency: string,
  custom?: CategoryLookup,
): { stats: CategoryStat[]; total: number; prevTotal: number; unconverted: Map<string, number> } {
  const sums = new Map<string, { amount: number; count: number }>();
  const prevSums = new Map<string, number>();
  const unconverted = new Map<string, number>();
  let total = 0;
  let prevTotal = 0;
  for (const tx of current) {
    if (tx.kind !== kind) continue;
    const amt = baseAmount(tx, currency);
    if (amt === null) {
      unconverted.set(tx.currency, (unconverted.get(tx.currency) ?? 0) + tx.amount);
      continue;
    }
    total += amt;
    const entry = sums.get(tx.category) ?? { amount: 0, count: 0 };
    entry.amount += amt;
    entry.count += 1;
    sums.set(tx.category, entry);
  }
  for (const tx of prev) {
    if (tx.kind !== kind) continue;
    const amt = baseAmount(tx, currency);
    if (amt === null) continue;
    prevTotal += amt;
    prevSums.set(tx.category, (prevSums.get(tx.category) ?? 0) + amt);
  }
  const categories = new Set([...sums.keys(), ...prevSums.keys()]);
  const stats: CategoryStat[] = [];
  for (const category of categories) {
    const entry = sums.get(category) ?? { amount: 0, count: 0 };
    const prevAmount = prevSums.get(category) ?? 0;
    stats.push({
      category,
      emoji: categoryEmoji(category, custom),
      amount: roundMoney(entry.amount),
      count: entry.count,
      share: total > 0 ? Math.round((entry.amount / total) * 100) : 0,
      prevAmount: roundMoney(prevAmount),
      delta: roundMoney(entry.amount - prevAmount),
      deltaPct: pct(entry.amount, prevAmount),
    });
  }
  stats.sort((a, b) => b.amount - a.amount);
  return { stats, total: roundMoney(total), prevTotal: roundMoney(prevTotal), unconverted };
}

/** Per-person totals: a record counts for its author, a record with several positions for the author of each position. */
export function buildPersonStats(rows: Transaction[], currency: string, names: ReadonlyMap<number, string>): PersonStat[] {
  const sums = new Map<number, PersonStat>();
  for (const tx of rows) {
    if (tx.status !== "confirmed") continue;
    const base = baseAmount(tx, currency);
    if (base === null) continue;
    for (const part of splitByAuthor(tx, base)) {
      if (part.userId === null) continue;
      const name = names.get(part.userId);
      if (!name) continue;
      const stat = sums.get(part.userId) ?? { userId: part.userId, name, expense: 0, income: 0, share: 0, count: 0 };
      if (tx.kind === "income") stat.income += part.amount;
      else stat.expense += part.amount;
      stat.count += 1;
      sums.set(part.userId, stat);
    }
  }
  const total = [...sums.values()].reduce((sum, s) => sum + s.expense, 0);
  return [...sums.values()]
    .map((s) => ({ ...s, expense: roundMoney(s.expense), income: roundMoney(s.income), share: total > 0 ? Math.round((s.expense / total) * 100) : 0 }))
    .sort((a, b) => b.expense - a.expense || b.income - a.income);
}

export function computeSummary(input: SummaryInput): MonthlySummary {
  const { month, currency, now } = input;
  const prevMonth = shiftMonthKey(month, -1);
  const isCurrentMonth = month === now.toFormat("yyyy-LL");
  const dim = daysInMonth(month);
  const daysElapsed = isCurrentMonth ? Math.max(1, now.day) : dim;

  const expenses = buildCategoryStats(input.transactions, input.prevTransactions, "expense", currency, input.categories);
  const incomes = buildCategoryStats(input.transactions, input.prevTransactions, "income", currency, input.categories);

  const unconverted = new Map<string, number>();
  for (const [cur, amt] of [...expenses.unconverted, ...incomes.unconverted]) {
    unconverted.set(cur, (unconverted.get(cur) ?? 0) + amt);
  }

  const visibleCategories = expenses.stats.filter((s) => s.amount > 0);
  const grew = expenses.stats.filter((s) => s.prevAmount > 0 && s.delta > 0).sort((a, b) => b.delta - a.delta);
  const dropped = expenses.stats.filter((s) => s.prevAmount > 0 && s.delta < 0).sort((a, b) => a.delta - b.delta);

  const biggest = input.transactions
    .filter((tx) => tx.kind === "expense")
    .map((tx) => ({ tx, amt: baseAmount(tx, currency) }))
    .filter((x): x is { tx: Transaction; amt: number } => x.amt !== null)
    .sort((a, b) => b.amt - a.amt)
    .slice(0, 3)
    .map(({ tx, amt }) => ({ note: tx.note || tx.category, amount: amt, category: tx.category, date: tx.occurredOn }));

  const avgPerDay = roundMoney(expenses.total / daysElapsed);
  const hasPrev = input.prevTransactions.length > 0;

  return {
    month,
    prevMonth,
    currency,
    isCurrentMonth,
    daysElapsed,
    daysInMonth: dim,
    income: incomes.total,
    expense: expenses.total,
    net: roundMoney(incomes.total - expenses.total),
    prevIncome: incomes.prevTotal,
    prevExpense: expenses.prevTotal,
    hasPrev,
    expenseDeltaPct: hasPrev ? pct(expenses.total, expenses.prevTotal) : null,
    incomeDeltaPct: hasPrev ? pct(incomes.total, incomes.prevTotal) : null,
    categories: visibleCategories,
    incomeCategories: incomes.stats.filter((s) => s.amount > 0),
    newCategories: hasPrev ? visibleCategories.filter((s) => s.prevAmount === 0) : [],
    droppedCategories: expenses.stats.filter((s) => s.amount === 0 && s.prevAmount > 0).sort((a, b) => b.prevAmount - a.prevAmount),
    topGrowth: grew[0] ?? null,
    topDrop: dropped[0] ?? null,
    biggest,
    recordCount: input.transactions.length,
    pendingCount: input.pendingCount ?? 0,
    unconverted: [...unconverted.entries()].map(([cur, amount]) => ({ currency: cur, amount: roundMoney(amount) })),
    avgPerDay,
    projected: isCurrentMonth ? roundMoney(avgPerDay * dim) : null,
    upcomingPayments: input.upcomingPayments ?? [],
    openReminders: input.openReminders ?? 0,
    doneReminders: input.doneReminders ?? 0,
    outlook: input.outlook ?? EMPTY_OUTLOOK,
    customCategories: Object.fromEntries([...(input.categories ?? new Map()).entries()]),
    balance: input.balance ?? null,
    byPerson: buildPersonStats(input.transactions, currency, input.members ?? new Map()),
    loans: input.loans ?? null,
    afterRequired: null,
  };
}

export async function loadMonthlySummary(db: Db, household: Household, month = currentMonthKey(household.timezone)): Promise<MonthlySummary> {
  const prevMonth = shiftMonthKey(month, -1);
  const [transactions, withPending, prevTransactions, recurring, open, categories, members] = await Promise.all([
    listTransactionsForMonth(db, household.id, month),
    listTransactionsForMonth(db, household.id, month, { includePending: true }),
    listTransactionsForMonth(db, household.id, prevMonth),
    listRecurring(db, household.id),
    listOpenReminders(db, household.id, 100),
    loadCategoryLookup(db, household.id),
    loadMemberNames(db, household.id),
  ]);
  const range = monthDateRange(month);
  const from = DateTime.fromISO(range.start, { zone: household.timezone }).toJSDate();
  const to = DateTime.fromISO(range.end, { zone: household.timezone }).toJSDate();
  const doneReminders = await countReminders(db, household.id, ["done"], { from, to });
  const upcoming = upcomingPayments(recurring, household.timezone, 14).map((u) => ({
    name: u.payment.name,
    amount: u.payment.amount,
    currency: u.payment.currency,
    date: u.date,
    daysLeft: u.daysLeft,
  }));
  const now = nowIn(household.timezone);
  const [{ rates }, openPlans, budgetRows, goalRows, goalTransactions] = await Promise.all([
    getRates(db),
    listOpenPlans(db, household.id),
    listBudgets(db, household.id),
    listActiveGoals(db, household.id),
    listGoalTransactions(db, household.id),
  ]);
  const isCurrent = month === now.toFormat("yyyy-LL");
  const balanceInfo = isCurrent ? await loadBalance(db, household, rates) : null;
  const loans = month >= shiftMonthKey(now.toFormat("yyyy-LL"), -1) ? await loadLoans(db, household, rates) : null;
  const summary = computeSummary({
    month,
    currency: household.baseCurrency,
    now,
    transactions,
    prevTransactions,
    pendingCount: withPending.length - transactions.length,
    upcomingPayments: upcoming,
    openReminders: open.filter((r) => r.kind === "reminder").length,
    doneReminders,
    categories,
    balance: balanceInfo
      ? { current: balanceInfo.current, asOf: balanceInfo.checkpoint.asOf, amount: balanceInfo.checkpoint.amount, currency: balanceInfo.checkpoint.currency }
      : null,
    members,
    loans: loans?.loans.length ? loans : null,
  });
  summary.outlook = computeOutlook({
    month,
    currency: household.baseCurrency,
    now,
    income: summary.income,
    expense: summary.expense,
    transactions,
    recurring,
    openPlans,
    budgets: budgetRows,
    goals: goalRows,
    goalTransactions,
    rates,
    categories,
  });
  summary.afterRequired = computeAfterRequired(summary.balance, summary.outlook);
  return summary;
}

export function computeAfterRequired(balance: BalanceSummary | null, outlook: MonthOutlook): AfterRequired | null {
  const f = outlook.forecast;
  if (!balance || balance.current === null || balance.current < 0 || !f) return null;
  const after = roundMoney(balance.current - f.ahead);
  return { onHand: balance.current, required: f.ahead, after, perDay: after > 0 ? Math.floor(after / f.daysLeft) : null };
}
