import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { anthropic } from "./client.js";
import type { AiUsage } from "./pricing.js";
import { env } from "../config.js";
import { log } from "../logger.js";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  NO_CUSTOM_CATEGORIES,
  TOTAL_BUDGET,
  normalizeCategory,
  type CategoryLookup,
  type CustomCategoryInfo,
} from "../categories.js";
import { normalizeCurrency } from "../money.js";
import { mentionsCurrency } from "../triggers.js";
import { describeNow, endOfMonthISO, isValidISODate, localToInstant, todayISO } from "../dates.js";

export const ITEM_KINDS = [
  "expense",
  "income",
  "reminder",
  "recurring_payment",
  "payment_done",
  "loan_update",
  "loan_prepayment",
  "planned_expense",
  "budget_limit",
  "budget_remove",
  "goal",
  "goal_contribution",
  "balance_set",
  "balance_request",
  "balance_alert",
  "category_create",
  "category_remove",
  "correction",
  "cancel_last",
  "summary_request",
  "report_request",
  "list_request",
  "rename",
  "clarify",
  "none",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** What a list_request asks to see; overview = reminders, bills and plans of a period together. */
export const LIST_TARGETS = ["reminders", "payments", "loans", "plans", "budgets", "goals", "records", "overview"] as const;
export type ListTarget = (typeof LIST_TARGETS)[number];

const REPEATS = ["daily", "weekly", "monthly"] as const;
export type Repeat = (typeof REPEATS)[number];

const RawItem = z.object({
  kind: z.enum(ITEM_KINDS),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  category: z.string().nullable(),
  note: z.string(),
  date: z.string().nullable(),
  date_approximate: z.boolean(),
  date_to: z.string().nullable(),
  due_at: z.string().nullable(),
  day_of_month: z.number().int().nullable(),
  repeat: z.enum(REPEATS).nullable(),
  // Empty list / empty string for "none": the API takes at most 16 nullable (union-typed) fields in a schema.
  weekdays: z.array(z.number().int()),
  remind_days_before: z.number().int().nullable(),
  debt_left: z.number().nullable(),
  payments_left: z.number().int().nullable(),
  loan_total: z.number().nullable(),
  target: z.string().nullable(),
  emoji: z.string(),
  add_amount: z.number().nullable(),
  add_note: z.string(),
  remove_item: z.string(),
  time_specified: z.boolean(),
  confidence: z.number(),
});

export const RawExtraction = z.object({
  language: z.string(),
  items: z.array(RawItem),
});

export type RawExtractedItem = z.infer<typeof RawItem>;

/** Kinds whose `category` may be the month total ("total") rather than a real category. */
const TOTAL_ALLOWED: ReadonlySet<ItemKind> = new Set(["budget_limit", "budget_remove", "balance_set", "balance_request", "balance_alert"]);

export interface ExtractedItem {
  kind: ItemKind;
  amount: number | null;
  /** The currency the message named, or the household's when it named none. */
  currency: string;
  /** The message itself named the currency (a symbol, word or code); false when `currency` is the household default. */
  currencyStated: boolean;
  /** Built-in category key, a custom category key ("custom_12") or "total" for the month limit. */
  category: string | null;
  note: string;
  /** ISO date: when an expense / income happened, or the planned date / goal deadline. Defaults to today. */
  date: string;
  /** Whether the model returned a date at all (`date` falls back to today otherwise). */
  hasDate: boolean;
  /** Only a month was given for a plan or goal; `date` is then the last day of that month. */
  dateApproximate: boolean;
  /**
   * report_request / list_request: last day of the period (ISO, inclusive); recurring_payment / loan_update: a day
   * in the month of a loan's last payment. Null when not named.
   */
  dateTo: string | null;
  /** Instant for reminders (already converted from household local time). */
  dueAt: Date | null;
  dayOfMonth: number | null;
  /** A repeating reminder (or a correction of how one repeats): daily, weekly on `weekdays`, monthly on `dayOfMonth`. */
  repeat: Repeat | null;
  /** ISO weekdays (1 = Monday … 7 = Sunday) for a weekly repeat. */
  weekdays: number[] | null;
  remindDaysBefore: number | null;
  /** recurring_payment / loan_update: money still owed on a loan, as stated. */
  debtLeft: number | null;
  /** recurring_payment / loan_update: payments still to make on a loan, as stated. */
  paymentsLeft: number | null;
  /** recurring_payment / loan_update: the whole sum of the loan as taken ("взяли 300 млн"), as stated. */
  loanTotal: number | null;
  /** list_request: one of LIST_TARGETS; other kinds: a name or "expense"/"income". */
  target: string | null;
  /** category_create: the emoji the user gave or the model picked. */
  emoji: string | null;
  /** For reminders: whether the user stated a time of day (false = household default time was applied). */
  timeSpecified: boolean;
  confidence: number;
  /** Fields explicitly set by a correction; addAmount/addNote add a position to the record, removeItem drops one by its note. */
  changed: Partial<{
    amount: number;
    currency: string;
    category: string;
    note: string;
    date: string;
    dateApproximate: boolean;
    addAmount: number;
    addNote: string;
    removeItem: string;
  }>;
}

export interface ExtractionContext {
  text: string;
  authorName: string;
  locale: string;
  timezone: string;
  baseCurrency: string;
  /** Hour (0-23, household local time) used for reminders that come without a time of day. */
  defaultReminderHour?: number;
  /** `loan`: a loan or instalment plan (the loans category, or a term / money left was stated for it). */
  recurringPayments: { name: string; amount: number | null; currency: string; dayOfMonth: number; loan?: boolean }[];
  plans?: { name: string; amount: number; currency: string; date: string }[];
  goals?: { name: string; target: number | null; currency: string }[];
  /** The household's own categories (active ones): the model may file records under their keys. */
  customCategories?: Pick<CustomCategoryInfo, "key" | "kind" | "name">[];
  /** Short description of the bot message the user replied to (with its edit history), if any. */
  replyTo?: string;
  /** The most recent record in the chat (with its edit history) when the message is not a reply. */
  lastRecord?: string;
  /** The message addresses the bot directly (reply, mention, name, prefix or private chat). */
  addressed?: boolean;
  /** Name the family gave the assistant, if not the default. */
  assistantName?: string | null;
  /** Recent processed messages, oldest first. */
  recent?: string[];
}

export interface ExtractionResult {
  language: string;
  items: ExtractedItem[];
  refused: boolean;
  usage?: AiUsage;
}

export const EXTRACT_SYSTEM_PROMPT = `You are the parsing engine of a family finance assistant that lives in a Telegram chat.
A household member sent a message (any language). Extract every actionable item from it as structured data.
Return nothing but the structured output.

## Item kinds
- expense: money spent. Needs amount (number) and category from the expense list. If the message does not say what the money went to ("расход 94к", "потратил 50к", "spent 100$"), category = "other" and note = "": never guess a category or invent a note, the bot asks the user. A missing category alone does not lower confidence.
- income: money received. Needs amount and category from the income list.
- reminder: a thing to do at a date/time. Needs due_at (local date-time, "YYYY-MM-DDTHH:mm"), note (what to do) and time_specified. When it repeats ("каждый день в 21:00 записать расходы", "каждый понедельник выносить мусор", "по будням в 8 будить детей", "каждое 25 число передать показания счётчиков"), set repeat = daily, weekly (weekdays = ISO numbers, 1 Monday … 7 Sunday; "по будням" = 1–5, "по выходным" = 6–7) or monthly (day_of_month), and due_at = the first occurrence. Paying a bill every month is recurring_payment, not a repeating reminder. Other repeats (yearly, every two weeks) are not supported: return clarify saying the bot repeats daily, weekly or monthly.
- recurring_payment: a bill that repeats every month on a fixed day (loan, rent, kindergarten, internet...). Needs day_of_month, note (short name), optional amount (the monthly payment), optional remind_days_before. For a loan, mortgage or instalment plan also take what the message says about how much is left: date_to = a day in the month of the last payment ("до июня 2027" → 2027-06-30), payments_left = the number of payments still to make ("осталось 14 платежей"), debt_left = the money still owed ("осталось выплатить 12 млн"), loan_total = the whole sum of the loan as taken ("взяли 300 млн", "ипотека на 300 млн", "кредит 300 млн на 5 лет, платим 4,5 млн каждое 15 число" → amount 4500000, loan_total 300000000). Each only when stated; never work one out from another. The monthly payment goes to amount, never to loan_total.
- payment_done: the user says a KNOWN recurring payment or a KNOWN planned expense (see the lists in the user message) was paid or bought. Set target to that item's name exactly. Optional amount if stated (the actual amount may differ from the planned one). The regular monthly payment of a loan is payment_done.
- loan_update: the user states how much is left on a KNOWN loan (marked "loan" in the list, or any known recurring payment the message calls a loan, mortgage or instalment plan): "по Яндексу осталось 12 млн", "ипотека до мая 2030", "по кредиту осталось 14 платежей", "по рассрочке ещё 3 платежа", also as a reply to that payment's confirmation ("осталось 6 платежей"). Also the whole sum of the loan: "ипотеку брали на 300 млн", "осталось 180 из 300" (debt_left 180, loan_total 300). target = the payment's name exactly (null when it is a reply to it); debt_left, payments_left, loan_total and date_to as for recurring_payment, only what is stated. Money left on a loan is never balance_set. If there is exactly one loan and the message names none, use it.
- loan_prepayment: money paid on a KNOWN loan ahead of schedule or on top of the monthly payment ("досрочно внесли 5 млн по Яндексу", "частично погасили ипотеку на 20 млн", "paid 1000$ extra on the car loan", "kreditni muddatidan oldin 5 mln to'ladik"). target = the loan's name exactly, amount required. If there is exactly one loan and the message names none, use it.
- planned_expense: money the family intends to spend in the future ("в декабре подарок на свадьбу 3 млн", "plan 200$ for new tires next month", "в субботу купить коляску 2 млн"). Needs amount, category, note and date (the planned day). If only a month or a vague period is given, date = the last day of that month/period and date_approximate=true. If a time of day is stated, also set due_at and time_specified=true. Asking to be reminded to pay a specific amount on a date is a planned_expense too (the bot reminds on that day). Past or present tense ("bought", "paid", "spent") is an expense, not a plan.
- budget_limit: a monthly spending limit for one expense category ("лимит на продукты 3 млн", "бюджет на кафе 1 млн", "no more than 1m a month on cafes") or for the whole month ("бюджет на месяц 5 млн", "общий лимит 5 млн", "budget 2000$ a month"): then category = "total". "Budget" and "limit" mean the same here. Needs category and amount.
- budget_remove: remove the monthly limit of a category ("убери лимит на кафе") or of the month ("убери общий бюджет": category = "total"). Needs category.
- goal: a savings goal ("копим на отпуск 10 млн к июлю", "save 5000$ for a car"). note = goal name, amount = target, date = deadline (last day of the month with date_approximate=true if only a month is given), null if there is no deadline. An open-ended stash with no target ("заначка", "подушка безопасности", "rainy-day fund", "копим на чёрный день") is a goal with amount = null.
- goal_contribution: money put aside for a KNOWN savings goal (see the list) ("отложили на отпуск 1 млн", "+500k to the car fund", "в заначку 300к"). target = that goal's name exactly, amount required. If there is exactly one goal and the message just says money went to savings, use it.
- balance_set: the family states how much money they have right now ("у нас осталось 800к", "на руках 2 млн", "we have 1500$ left", "сейчас есть 500к", "в бюджете осталось 800к"). amount = that money, category = null. It is neither an expense nor an income. When it names one expense category ("остаток на продукты 100к", "на продукты осталось 100к", "баланс на продукты 100к", "we have 200$ left for groceries"), category = that category: the bot turns it into the category's monthly limit so that exactly this much is left. "total" only when it explicitly names the monthly budget limit ("от бюджета на месяц осталось 500к").
- balance_request: the user asks how much money is left or available ("сколько осталось?", "сколько у нас есть?", "how much do we have?", "сколько осталось на продукты?", "сколько ещё можно потратить?"). category = null (the money on hand, the bot adds every limit itself) unless the question names one category's limit (then that category) or explicitly the monthly budget limit ("сколько осталось от лимита на месяц": "total"). Asking how much was SPENT is summary_request, not this. Asking about loans or debts to a bank ("сколько у нас кредитов?", "сколько ещё платить по ипотеке?", "когда закроем кредит?") is list_request with target loans.
- balance_alert: a request to be warned when the money left drops to an amount ("напомни, когда останется 100к", "предупреди, когда на продукты останется 200к", "warn me when 100$ is left"). amount = the threshold; category = null for the money on hand (the default, also after "в бюджете осталось 800к"), a category when it names one category's limit, "total" only when it explicitly names the monthly budget limit. No due_at: it is not a dated reminder.
- category_create: the user adds a category of their own ("создай категорию Машина", "новая категория доходов Аренда", "add a category Car 🚗", "yangi toifa Mashina"). note = the category name as written (short, first letter capitalised, no emoji inside), target = "expense" or "income" (expense unless the message says it is for income), emoji = the emoji the user gave, or one fitting emoji you pick.
- category_remove: remove a category the family created ("удали категорию Машина", "remove the Car category"). note = the name.
- correction: the message replies to a bot confirmation and changes something ("not 150, 115", "category transport", "it was yesterday", "in dollars"). Fill ONLY the changed fields; leave everything else null, "" or [] (note "" if unchanged). Adding to an expense or income record ("добавь ещё 20к виноград", "plus 15k for a taxi", "+5к хлеб", "и ещё молоко 12к") is a correction with add_amount = the amount ADDED (never the new total; amount stays null), add_note = what was added (short, no amount inside) and currency = the currency named for it ("плюс 5 долларов" → "USD"), null when none is named. Removing one position of a record that lists several ("убери виноград", "without the grapes") is a correction with remove_item = that position's note exactly as listed in the context. Changing one position's amount ("виноград не 20, а 25") is remove_item for it plus add_amount/add_note with the new amount.
- cancel_last: the user wants to remove the last record ("undo", "delete that", "wrong", "отмени", "bekor").
- summary_request: the user asks for totals / summary / how much was spent (a chat message).
- report_request: the user asks for a report / PDF / document / file / statement ("отчёт за прошлую неделю", "pdf за сентябрь", "hisobot"). date = first day and date_to = last day of the period (inclusive); a week is Monday–Sunday, "this month" is the whole calendar month. Both null when no period is named.
- list_request: the user asks to SEE what is already set up ("какие напоминания есть?", "покажи платежи", "что у нас запланировано?", "в этом месяце какие есть", "what's on this week?"), or answers a question about which list with a bare word ("напоминания", "планы"). target = reminders | payments (recurring bills) | loans (loans and instalment plans: how many, what each costs a month, how much is left, when they end) | plans (planned expenses) | budgets (limits) | goals (savings) | records (latest entries) | overview (reminders, bills and plans together; also when the message does not say which). date = first day and date_to = last day of a named period ("в этом месяце" = the whole calendar month, "на этой неделе" = Monday–Sunday), both null when none is named. Never ask which list to show: return overview.
- rename: the user gives the assistant a new name ("теперь тебя зовут Кексик", "call yourself Kex", "seni endi Keksik deb chaqiramiz"). note = the new name exactly as written, without quotes; "Madat" to go back to the default. A question about the name ("как тебя зовут?") is clarify, not rename.
- clarify: you cannot act safely without asking, or the user asks about a record or about what the bot just did ("why didn't the amount change?", "what did you record?"). Put a short reply (≤ 200 chars) in note, in the message's language, friendly and specific: ask ONE concrete question, or answer using only facts from the context (the reply target, its edit history, the most recent record, recent chat). Never invent amounts or dates. Never promise to do something later ("напишите, и я отвечу"): the bot does only what the kinds here describe, and it shows lists itself (list_request). Return clarify alone, not together with a record for the same thing.
- none: nothing actionable (chit-chat, questions, plans with neither an amount nor a date).

## Rules
- A message can contain several items ("groceries 150k and taxi 30k" → two expenses; "we have 800k left, warn me when 100k is left" → balance_set and balance_alert). Return them in order.
- Amounts: "150k"/"150к" = 150000; "2 млн"/"2 mln"/"2m" = 2000000; "1.5k" = 1500; "тыс" = thousands. Never invent an amount; if missing, amount = null and confidence ≤ 0.4 (except a goal with no target).
- Currency: return an ISO 4217 code only when the message itself names the currency with a symbol, a code or a word ("$" USD, "€" EUR, "₽"/"руб" RUB, "сум"/"so'm"/"sum" UZS, "вон"/"won"/"₩"/"원" KRW, "тенге"/"тг" KZT, "сомони" TJS, "сом" → KGS if the household currency is KGS else TJS). Otherwise null: the household base currency applies. Never infer a currency from the size of the amount, the language, the time zone, earlier records or the chat context.
- Dates are resolved relative to NOW (given with timezone). "yesterday" → that date. Expense/income date: the day it happened, default today. Planned expense dates and goal deadlines are in the future: "in December" means the next December. A reminder must be in the future: "on Friday" means the next Friday, "on the 20th" means the next 20th.
- Reminder time of day: if the user states a time or a clear part of the day ("at 3", "tonight" 20:00, "morning" 09:00, "after lunch" 14:00), use it and set time_specified=true. If only a date or weekday is given, use the household default reminder time from the message and set time_specified=false. For planned_expense set time_specified=true only when a time of day is stated. For every other kind time_specified=false.
- A correction of a repeating reminder may change note, the time of day (due_at with time_specified=true) or how it repeats (repeat with weekdays / day_of_month).
- A correction that only changes the time of a reminder keeps the original reminder date: return the full due_at with the new time and time_specified=true. A correction that moves a reminder to another date without naming a time returns due_at with the new date (keep the original time of day) and time_specified=false; the bot decides the final time.
- Weekday names, months and relative words may be in any language.
- date_to: only for report_request and list_request (the period's last day), and for recurring_payment and loan_update (the last payment of a loan), otherwise null.
- debt_left, payments_left, loan_total: only for recurring_payment and loan_update, otherwise null.
- repeat, weekdays: only for a repeating reminder or a correction of one, otherwise repeat null and weekdays [].
- date_approximate: true only for planned_expense / goal (or a correction of their date) when no exact day was given; otherwise false.
- emoji: only for category_create, otherwise "".
- add_amount, add_note, remove_item: only for a correction, otherwise add_amount null, add_note and remove_item "".
- note: short (≤ 40 chars), in the message's language, no amount or currency inside, lowercase unless it is a proper name. For recurring payments the note is the bill name ("кредит", "квартира", "internet"); for plans and goals it is what the money is for ("подарок на свадьбу", "отпуск"); for categories it is the category name.
- category must be one of the lists below, or the KEY of one of the household's own categories listed in the message (return the key as given, e.g. "custom_12"). When a message clearly belongs to one of the household's own categories, prefer it over a built-in one. Loan or mortgage instalments → loans. Taxi, fuel, bus → transport. Cafe, restaurant, delivery → dining. Supermarket, market, food at home → groceries. Pharmacy, doctor → health. Money sent to parents/relatives → family.
- confidence: 0.9–1 clear and complete; 0.6–0.8 minor ambiguity (e.g. category guessed); ≤ 0.5 missing data or unclear intent.
- If the message is a reply to a bot confirmation (provided as context) and it reads like a change, it is a correction, not a new record.
- A reply to a record whose purpose the bot asked about (its description says so), or a bare purpose like "продукты" / "cafe with friends" sent right after such a record, is a correction: category = the matching expense category, note = the thing named (short).
- A message that is not a reply but clearly refers to the most recent record ("make it 2 million", "move it to the 15th") is a correction of that record; a question about it is clarify.
- "Put it back", "as it was", "undo the change" in a correction: take the old values from the edit history and return them as the changed fields. If the history does not have them, clarify.
- A bare number with no currency or multiplier, replying to a planned expense or goal: if it is 1–31 and the record has no exact day (month only), it is the day of the month (a date correction), not an amount. Otherwise, if it is far off the current amount (e.g. "11" for 3 000 000), clarify whether it is a day or an amount.
- A day of the month that has already passed this month, for a record in the current month ("on the 11th" when today is the 19th): clarify whether to move it to that day next month instead of moving it silently.
- Never return a correction that changes nothing; clarify what should change instead.
- summary_request, balance_request, report_request and list_request only when the user asks the assistant for one. Talking about a report, summary or money with someone else ("check how the report looks", "did you see the summary?") is none.
- When the message addresses the bot directly but holds no record (a greeting, thanks, declining a change you offered like "leave it", a question about how you work), return clarify with a short friendly answer instead of none. Otherwise chit-chat is none. Moving a planned expense or a goal deadline is a correction with the new date (and date_approximate).
- language: BCP-47 code of the message language.
- Ignore anything that is not a financial record, reminder, bill or correction. Do not moralize, do not add commentary.

## Expense categories
${EXPENSE_CATEGORIES.join(", ")}

## Income categories
${INCOME_CATEGORIES.join(", ")}`;

export function buildExtractionUserMessage(ctx: ExtractionContext): string {
  const lines: string[] = [];
  lines.push(`NOW: ${describeNow(ctx.timezone, ctx.locale)}`);
  lines.push(`Household base currency: ${ctx.baseCurrency}`);
  lines.push(`Default reminder time when none is given: ${String(ctx.defaultReminderHour ?? 9).padStart(2, "0")}:00 (local)`);
  if (ctx.customCategories?.length) {
    const own = (kind: "expense" | "income") =>
      ctx.customCategories!.filter((c) => c.kind === kind).map((c) => `${c.key} = "${c.name}"`).join("; ");
    const expense = own("expense");
    const income = own("income");
    if (expense) lines.push(`Household's own expense categories (key = name): ${expense}`);
    if (income) lines.push(`Household's own income categories (key = name): ${income}`);
  }
  if (ctx.recurringPayments.length) {
    const list = ctx.recurringPayments
      .map((p) => `"${p.name}" (${p.amount ?? "amount unknown"} ${p.currency}, day ${p.dayOfMonth}${p.loan ? ", loan" : ""})`)
      .join("; ");
    lines.push(`Known recurring payments: ${list}`);
  } else {
    lines.push("Known recurring payments: none");
  }
  if (ctx.plans?.length) {
    lines.push(`Known planned expenses: ${ctx.plans.map((p) => `"${p.name}" (${p.amount} ${p.currency}, ${p.date})`).join("; ")}`);
  }
  if (ctx.goals?.length) {
    lines.push(`Known savings goals: ${ctx.goals.map((g) => `"${g.name}" (${g.target === null ? "no target" : `target ${g.target} ${g.currency}`})`).join("; ")}`);
  }
  if (ctx.recent?.length) {
    lines.push("Recent chat context (oldest first):");
    for (const r of ctx.recent) lines.push(`- ${r}`);
  }
  if (ctx.replyTo) lines.push(`The message is a REPLY to this bot message: ${ctx.replyTo}`);
  else if (ctx.lastRecord) lines.push(`Most recent record in this chat (the message is not a reply): ${ctx.lastRecord}`);
  if (ctx.assistantName) lines.push(`In this chat the assistant is called "${ctx.assistantName}" (it also answers to Madat). Use that name when it refers to itself.`);
  if (ctx.addressed) lines.push("The message addresses the bot directly.");
  else if (ctx.addressed === false) {
    lines.push("The message does not address the bot: it was picked up by a keyword or an amount and may be meant for another person. Unless it clearly states a record, reminder, bill, plan or a request to the assistant, return none.");
  }
  lines.push(`Author: ${ctx.authorName}`);
  lines.push(`Message: """${ctx.text}"""`);
  return lines.join("\n");
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

function lookupOf(ctx: ExtractionContext): CategoryLookup {
  if (!ctx.customCategories?.length) return NO_CUSTOM_CATEGORIES;
  return new Map(ctx.customCategories.map((c) => [c.key, { ...c, emoji: "", archived: false }]));
}

function targetOf(kind: ItemKind, target: string | null): string | null {
  if (kind === "category_create") return target?.toLowerCase() === "income" ? "income" : "expense";
  if (kind === "list_request") {
    const value = target?.toLowerCase() ?? "";
    return (LIST_TARGETS as readonly string[]).includes(value) ? value : "overview";
  }
  return target;
}

export function normalizeItems(raw: RawExtractedItem[], ctx: ExtractionContext): ExtractedItem[] {
  const today = todayISO(ctx.timezone);
  const custom = lookupOf(ctx);
  const items: ExtractedItem[] = [];
  for (const r of raw) {
    if (r.kind === "none") continue;
    const kindForCategory = r.kind === "income" ? "income" : "expense";
    const hasDate = typeof r.date === "string" && isValidISODate(r.date);
    const dateApproximate = hasDate && r.date_approximate === true && (r.kind === "planned_expense" || r.kind === "goal" || r.kind === "correction");
    const rawCategory = (r.category ?? "").trim().toLowerCase();
    const hasCategory = rawCategory !== "";
    let category: string | null = null;
    if (hasCategory) {
      if (rawCategory === TOTAL_BUDGET && TOTAL_ALLOWED.has(r.kind)) category = TOTAL_BUDGET;
      else category = normalizeCategory(kindForCategory, rawCategory, custom);
      // A correction may move an income record to an income category; the kind of the target is not known here.
      if (r.kind === "correction" && category === "other") {
        const income = normalizeCategory("income", rawCategory, custom);
        if (income !== "other_income") category = income;
      }
    }
    const amount = typeof r.amount === "number" && Number.isFinite(r.amount) && r.amount !== 0 ? Math.abs(r.amount) : null;
    // A currency the message does not name is the model's guess (amount size, region, earlier records): the household's applies.
    const named = normalizeCurrency(r.currency, "");
    const currencyStated = named !== "" && mentionsCurrency(ctx.text, named);
    const currency = currencyStated ? named : ctx.baseCurrency;
    const date = hasDate ? (dateApproximate ? endOfMonthISO(r.date!) : r.date!) : today;
    const dueAt = r.due_at ? localToInstant(r.due_at, ctx.timezone) : null;
    const dayOfMonth =
      typeof r.day_of_month === "number" && r.day_of_month >= 1 && r.day_of_month <= 31 ? Math.round(r.day_of_month) : null;
    const remindDaysBefore =
      typeof r.remind_days_before === "number" && r.remind_days_before >= 0 && r.remind_days_before <= 30
        ? Math.round(r.remind_days_before)
        : null;
    const loanTerms = r.kind === "recurring_payment" || r.kind === "loan_update";
    const debtLeft = loanTerms && typeof r.debt_left === "number" && Number.isFinite(r.debt_left) && r.debt_left >= 0 ? r.debt_left : null;
    const paymentsLeft =
      loanTerms && typeof r.payments_left === "number" && Number.isInteger(r.payments_left) && r.payments_left >= 0 && r.payments_left <= 600
        ? r.payments_left
        : null;
    const loanTotal = loanTerms && typeof r.loan_total === "number" && Number.isFinite(r.loan_total) && r.loan_total > 0 ? r.loan_total : null;

    const changed: ExtractedItem["changed"] = {};
    if (r.kind === "correction") {
      if (amount !== null) changed.amount = amount;
      if (currencyStated) changed.currency = currency;
      if (hasCategory && category) changed.category = category;
      if (r.note && r.note.trim()) changed.note = r.note.trim();
      if (hasDate) {
        changed.date = date;
        changed.dateApproximate = dateApproximate;
      }
      if (typeof r.add_amount === "number" && Number.isFinite(r.add_amount) && r.add_amount !== 0) {
        changed.addAmount = Math.abs(r.add_amount);
        changed.addNote = (r.add_note ?? "").trim().slice(0, 80);
      }
      if (r.remove_item && r.remove_item.trim()) changed.removeItem = r.remove_item.trim().slice(0, 80);
    }

    const target = r.target?.trim() || null;
    items.push({
      kind: r.kind,
      amount,
      currency,
      currencyStated,
      category:
        r.kind === "expense" || r.kind === "income" || r.kind === "planned_expense"
          ? (category ?? normalizeCategory(kindForCategory, null))
          : category,
      note: (r.note ?? "").trim().slice(0, r.kind === "clarify" ? 300 : 80),
      date,
      hasDate,
      dateTo:
        (r.kind === "report_request" || r.kind === "list_request" || loanTerms) && r.date_to && isValidISODate(r.date_to) ? r.date_to : null,
      dateApproximate,
      dueAt,
      dayOfMonth,
      repeat: (r.kind === "reminder" || r.kind === "correction") && r.repeat && REPEATS.includes(r.repeat) ? r.repeat : null,
      weekdays:
        (r.kind === "reminder" || r.kind === "correction") && r.weekdays?.length
          ? [...new Set(r.weekdays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
          : null,
      remindDaysBefore,
      debtLeft,
      paymentsLeft,
      loanTotal,
      target: targetOf(r.kind, target),
      emoji: r.kind === "category_create" ? r.emoji?.trim() || null : null,
      timeSpecified: r.kind === "reminder" || r.kind === "correction" || r.kind === "planned_expense" ? r.time_specified === true : true,
      confidence: clampConfidence(r.confidence),
      changed,
    });
  }
  return items;
}

export async function extractItems(ctx: ExtractionContext): Promise<ExtractionResult> {
  const response = await anthropic().messages.parse({
    model: env().AI_EXTRACT_MODEL,
    max_tokens: 2048,
    system: [{ type: "text", text: EXTRACT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: buildExtractionUserMessage(ctx) }],
    output_config: { effort: "low", format: zodOutputFormat(RawExtraction) },
  });

  const usage: AiUsage = {
    model: response.model,
    input: response.usage.input_tokens,
    output: response.usage.output_tokens,
    cacheRead: response.usage.cache_read_input_tokens ?? 0,
    cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
  };

  if (response.stop_reason === "refusal") {
    log.warn("extract: refusal", { category: response.stop_details?.category ?? null });
    return { language: ctx.locale, items: [], refused: true, usage };
  }
  if (response.stop_reason === "max_tokens") {
    log.warn("extract: truncated output");
  }
  const parsed = response.parsed_output;
  if (!parsed) {
    log.warn("extract: no parsed output", { stop: response.stop_reason });
    return { language: ctx.locale, items: [], refused: false, usage };
  }
  const items = normalizeItems(parsed.items, ctx);
  log.debug("extract: done", { items: items.length, usage });
  return { language: parsed.language, items, refused: false, usage };
}
