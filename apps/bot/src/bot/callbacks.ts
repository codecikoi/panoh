import type { Bot } from "grammy";
import { DateTime } from "luxon";
import {
  archiveCustomCategory,
  cancelPlan,
  cancelReminder,
  currentMonthKey,
  customCategoryId,
  deleteBalance,
  diffFields,
  getBalance,
  loadCategoryLookup,
  removeAlert,
  getGoal,
  getPlan,
  loadMonthlySummary,
  removeBudget,
  updateGoal,
  currencyName,
  deactivateRecurring,
  ensureRemindersFor,
  escapeHtml,
  formatDateTime,
  getRates,
  getRecurring,
  getReminder,
  getSeries,
  getTransaction,
  hasLocale,
  isValidMonthKey,
  periodFromKey,
  isValidTimezone,
  languageName,
  log,
  logEdit,
  markReminderDone,
  rescheduleDefaultHour,
  rescheduleSeries,
  snoozeReminder,
  stopSeries,
  updateSeries,
  softDeleteTransaction,
  t,
  toBase,
  updateHousehold,
  updateRecurring,
  updateReminder,
  updateTransaction,
} from "@madat/core";
import type { BotContext } from "./context.js";
import * as R from "./render.js";
import {
  applyCorrection,
  budgetLineFor,
  closeIfPaidOff,
  correctionOf,
  loadTarget,
  loanLineFor,
  notifyAlerts,
  payPlan,
  recordPayment,
  reopenPaidMonth,
} from "./actions.js";
import { sendSummary } from "./summary.js";
import { remindersMessage } from "./lists.js";
import { sendReport } from "../report/send.js";
import { safeEdit } from "./telegram.js";

export function registerCallbacks(bot: Bot<BotContext>): void {
  bot.on("callback_query:data", async (ctx) => {
    const [ns = "", action = "", ...rest] = ctx.callbackQuery.data.split(":");
    const scope = ctx.scope;
    const db = ctx.deps.db;
    const message = ctx.callbackQuery.message;
    const chatId = message?.chat.id ?? scope.household.telegramChatId;
    const messageId = message?.message_id;
    const currentText = message && "text" in message ? (message.text ?? "") : "";
    const edit = async (text: string, keyboard?: ReturnType<typeof R.txKeyboard>) => {
      if (messageId) await safeEdit(ctx.api, chatId, messageId, text, keyboard);
    };
    const answer = (text?: string, alert = false) => ctx.answerCallbackQuery(text ? { text, show_alert: alert } : undefined).catch(() => undefined);

    try {
      if (ns === "tx") {
        const id = Number(rest[0]);
        const tx = await getTransaction(db, id);
        if (!tx || tx.householdId !== scope.household.id || tx.status === "deleted") return answer(t(scope.locale, "hint.not_found"));
        if (action === "del" || action === "no") {
          await softDeleteTransaction(db, id);
          await reopenPaidMonth(db, scope, tx);
          await edit(action === "no" ? t(scope.locale, "confirm.not_recorded") : R.deletedText(scope, currentText));
          if (tx.status === "confirmed") await notifyAlerts(ctx.api, ctx.deps, scope, chatId);
          return answer();
        }
        if (action === "yes") {
          const { rates } = await getRates(db);
          const updated = await updateTransaction(db, id, {
            status: "confirmed",
            amountBase: toBase(tx.amount, tx.currency, scope.currency, rates),
            baseCurrency: scope.currency,
          });
          if (updated) await edit(R.txText(scope, updated) + (await budgetLineFor(db, scope, updated)), R.txKeyboard(scope, updated));
          await notifyAlerts(ctx.api, ctx.deps, scope, chatId);
          return answer();
        }
        if (action === "edit") return answer(t(scope.locale, "hint.edit"), true);
        return answer();
      }

      if (ns === "rem") {
        const id = Number(rest[0]);
        const reminder = await getReminder(db, id);
        if (!reminder || reminder.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        if (action === "done") {
          await markReminderDone(db, id);
          await edit(t(scope.locale, "alert.done", { title: escapeHtml(reminder.title) }));
          return answer();
        }
        if (action === "del") {
          await cancelReminder(db, id);
          await edit(R.deletedText(scope, currentText));
          return answer();
        }
        if (action === "rm") {
          // 🗑 N in /reminders: the upcoming occurrence of a repeating reminder stops the whole series
          // (otherwise the next one would take its place); anything else is just that reminder.
          let toast = "";
          if (reminder.seriesId && reminder.status === "scheduled" && reminder.snoozeCount === 0) {
            const series = await stopSeries(db, reminder.seriesId);
            if (series) toast = t(scope.locale, "series.stopped", { title: series.title }).replace(/<[^>]+>/g, "");
          } else if (reminder.status === "scheduled" || reminder.status === "sent") {
            await cancelReminder(db, id);
          }
          const list = await remindersMessage(db, scope);
          await edit(list.text, list.keyboard);
          return answer(toast || undefined);
        }
        if (action === "time" || action === "date" || action === "back") {
          if (reminder.status === "done" || reminder.status === "cancelled") return answer(t(scope.locale, "hint.not_found"));
          const now = DateTime.now().setZone(scope.tz);
          const due = DateTime.fromJSDate(reminder.dueAt).setZone(scope.tz);
          const title = escapeHtml(reminder.title);
          const confirmation = (row: typeof reminder) =>
            edit(R.reminderText(scope, row, { defaultTime: row.defaultTime }), R.reminderKeyboard(scope, row));
          const move = async (dueAt: DateTime, defaultTime: boolean) => {
            const next = { dueAt: dueAt.toJSDate(), defaultTime };
            const diff = diffFields(reminder, next);
            const updated = await updateReminder(db, id, { ...next, status: "scheduled" });
            if (!updated) return answer(t(scope.locale, "hint.not_found"));
            if (diff) await logEdit(db, scope.household.id, "reminder", id, diff);
            await confirmation(updated);
            return answer(t(scope.locale, "confirm.done"));
          };

          if (action === "back") {
            await confirmation(reminder);
            return answer();
          }

          if (action === "time") {
            if (rest[1] === undefined) {
              const back = { text: t(scope.locale, "btn.back"), data: `rem:back:${id}` };
              await edit(t(scope.locale, "hint.pick_time", { title }), R.hourPickerKeyboard(`rem:time:${id}`, { back }));
              return answer();
            }
            if (!/^\d{1,2}$/.test(rest[1]) || Number(rest[1]) > 23) return answer();
            // A day picked in the calendar rides along when it needed a later hour (today, past the old time).
            const day = rest[2] === undefined ? due : DateTime.fromISO(rest[2], { zone: scope.tz });
            if (rest[2] !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(rest[2]) || !day.isValid)) return answer();
            const hour = Number(rest[1]);
            let next = day.set({ hour, minute: 0, second: 0, millisecond: 0 });
            // A stale date (already fired) moves to the next occurrence of that hour instead of the past.
            if (next <= now) next = now.set({ hour, minute: 0, second: 0, millisecond: 0 });
            if (next <= now) next = next.plus({ days: 1 });
            return move(next, false);
          }

          // date: no argument or YYYY-MM shows the calendar, YYYY-MM-DD moves the reminder there.
          const arg = rest[1];
          if (arg === undefined || /^\d{4}-\d{2}$/.test(arg)) {
            let month = arg === undefined ? (due > now ? due : now) : DateTime.fromISO(`${arg}-01`, { zone: scope.tz });
            if (!month.isValid) return answer();
            if (month < now.startOf("month")) month = now;
            const keyboard = R.datePickerKeyboard(scope, `rem:date:${id}`, month, now, { selected: due, back: `rem:back:${id}` });
            await edit(t(scope.locale, "hint.pick_date", { title }), keyboard);
            return answer();
          }
          const day = /^\d{4}-\d{2}-\d{2}$/.test(arg) ? DateTime.fromISO(arg, { zone: scope.tz }) : null;
          if (!day?.isValid || day < now.startOf("day")) return answer();
          // Same time of day as before; the household hour while the time is still the default.
          const time = reminder.defaultTime ? { hour: scope.household.reminderHour, minute: 0 } : { hour: due.hour, minute: due.minute };
          const next = day.set({ ...time, second: 0, millisecond: 0 });
          if (next <= now) {
            // Today, but that time has already passed: pick a later hour for today.
            const back = { text: t(scope.locale, "btn.back"), data: `rem:date:${id}` };
            await edit(t(scope.locale, "hint.pick_time", { title }), R.hourPickerKeyboard(`rem:time:${id}`, { after: now.hour, suffix: arg, back }));
            return answer();
          }
          return move(next, reminder.defaultTime);
        }
        if (action === "snz") {
          const minutes = Number(rest[1]) || 60;
          const until = minutes >= 1440
            ? DateTime.now().setZone(scope.tz).plus({ days: 1 }).set({ hour: scope.household.reminderHour, minute: 0, second: 0, millisecond: 0 }).toJSDate()
            : new Date(Date.now() + minutes * 60_000);
          await snoozeReminder(db, id, until);
          await edit(`${escapeHtml(currentText)}\n${t(scope.locale, "alert.snoozed", { when: formatDateTime(until, scope.tz, scope.locale) })}`);
          return answer();
        }
        return answer();
      }

      if (ns === "rser") {
        const series = await getSeries(db, Number(rest[0]));
        if (!series || series.householdId !== scope.household.id || !series.active) return answer(t(scope.locale, "hint.not_found"));
        if (action === "del") {
          await stopSeries(db, series.id);
          await edit(R.deletedText(scope, currentText));
          return answer();
        }
        if (action === "stop") {
          // 🔕 under an alert: no more occurrences, and this one is done.
          await stopSeries(db, series.id);
          const occurrence = Number(rest[1]);
          if (Number.isInteger(occurrence)) {
            const row = await getReminder(db, occurrence);
            if (row && row.seriesId === series.id) await markReminderDone(db, occurrence);
          }
          await edit(t(scope.locale, "series.stopped", { title: escapeHtml(series.title) }));
          return answer();
        }
        if (action === "time") {
          if (rest[1] === undefined) {
            await edit(t(scope.locale, "hint.pick_time", { title: escapeHtml(series.title) }), R.hourPickerKeyboard(`rser:time:${series.id}`));
            return answer();
          }
          if (!/^\d{1,2}$/.test(rest[1]) || Number(rest[1]) > 23) return answer();
          const updated = await updateSeries(db, series.id, { hour: Number(rest[1]), minute: 0 });
          if (!updated) return answer(t(scope.locale, "hint.not_found"));
          const next = await rescheduleSeries(db, updated, scope.household);
          await edit(R.seriesText(scope, updated, next), R.seriesKeyboard(scope, updated));
          return answer(t(scope.locale, "confirm.done"));
        }
        return answer();
      }

      if (ns === "rp") {
        const id = Number(rest[0]);
        const rp = await getRecurring(db, id);
        if (!rp || rp.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        if (action === "del") {
          await deactivateRecurring(db, id);
          await edit(R.deletedText(scope, currentText));
          return answer();
        }
        if (action === "paid") {
          const period = rest[1] && /^\d{4}-\d{2}$/.test(rest[1]) ? rest[1] : DateTime.now().setZone(scope.tz).toFormat("yyyy-LL");
          const { rates } = await getRates(db);
          const tx = await recordPayment(db, scope, rp, period, { chatId, rates });
          const text = R.paidText(scope, rp.name, tx?.amount ?? null, tx?.currency ?? rp.currency) + (await loanLineFor(db, scope, rp.id));
          await edit(text, tx ? R.txKeyboard(scope, tx) : undefined);
          if (tx && messageId) await updateTransaction(db, tx.id, { botMessageId: messageId });
          if (tx) await notifyAlerts(ctx.api, ctx.deps, scope, chatId);
          await closeIfPaidOff(ctx.api, db, scope, chatId, rp.id);
          return answer(t(scope.locale, "confirm.done"));
        }
        return answer();
      }

      if (ns === "loan" && action === "open") {
        // "↩ Still paying" under the paid-off message: the loan is back, and the family says what is left.
        const rp = await getRecurring(db, Number(rest[0]));
        if (!rp || rp.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        if (rp.active) return answer();
        const reopened = await updateRecurring(db, rp.id, { active: true, endPeriod: null, endSetAt: null, debtLeft: null, debtSetAt: null });
        if (!reopened) return answer(t(scope.locale, "hint.not_found"));
        await logEdit(db, scope.household.id, "recurring", rp.id, { before: { endPeriod: rp.endPeriod, debtLeft: rp.debtLeft }, after: { endPeriod: null, debtLeft: null } });
        await ensureRemindersFor(db, reopened, scope.household);
        await edit(t(scope.locale, "loan.reopened", { name: escapeHtml(rp.name) }));
        // Replies to this message now reach the loan ("осталось 2 платежа").
        if (messageId) await updateRecurring(db, rp.id, { botMessageId: messageId });
        return answer();
      }

      if (ns === "plan") {
        const plan = await getPlan(db, Number(rest[0]));
        if (!plan || plan.householdId !== scope.household.id || plan.status !== "planned") return answer(t(scope.locale, "hint.not_found"));
        if (action === "del") {
          await cancelPlan(db, plan.id);
          await edit(R.deletedText(scope, currentText));
          return answer();
        }
        if (action === "paid") {
          const { rates } = await getRates(db);
          const tx = await payPlan(db, scope, plan, { chatId, rates });
          await edit(R.planPaidText(scope, plan, tx) + (await budgetLineFor(db, scope, tx)), R.txKeyboard(scope, tx));
          if (messageId) await updateTransaction(db, tx.id, { botMessageId: messageId });
          await notifyAlerts(ctx.api, ctx.deps, scope, chatId);
          return answer(t(scope.locale, "confirm.done"));
        }
        return answer();
      }

      if (ns === "fix") {
        // Yes/No on a suspicious amount correction: fix:amt:<type>:<id>:<amount> or fix:keep:<type>:<id>
        const target = await loadTarget(db, rest[0] ?? "", Number(rest[1]));
        if (!target || target.row.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        if (action === "amt") {
          const amount = Number(rest[2]);
          if (!Number.isFinite(amount) || amount <= 0) return answer();
          const { rates } = await getRates(db);
          const place = { chatId, isPrivate: message?.chat.type === "private" };
          await applyCorrection(ctx, target, correctionOf({ amount }), place, rates, { trustAmount: true });
          await edit(t(scope.locale, "confirm.updated"));
          return answer(t(scope.locale, "confirm.done"));
        }
        if (action === "keep") {
          const row = target.row as { amount?: number | null; targetAmount?: number | null; currency: string };
          const amount = row.amount ?? row.targetAmount;
          await edit(t(scope.locale, "correction.amount_kept", { amount: amount != null ? R.money(scope, amount, row.currency) : "—" }));
        }
        return answer();
      }

      if (ns === "goal") {
        const goal = await getGoal(db, Number(rest[0]));
        if (!goal || goal.householdId !== scope.household.id || goal.status !== "active") return answer(t(scope.locale, "hint.not_found"));
        if (action === "del") {
          await updateGoal(db, goal.id, { status: "cancelled" });
          await edit(R.deletedText(scope, currentText));
        }
        return answer();
      }

      if (ns === "bud") {
        const category = rest[0] ?? "";
        await removeBudget(db, scope.household.id, category);
        if (action === "rm") {
          // Pressed in the /budgets list: show what is left.
          const stats = (await loadMonthlySummary(db, scope.household, currentMonthKey(scope.tz))).outlook.budgets;
          await edit(R.budgetsListText(scope, stats), stats.length ? R.budgetsKeyboard(scope, stats) : undefined);
        } else {
          await edit(R.deletedText(scope, currentText));
        }
        return answer(t(scope.locale, "confirm.budget_removed", { category: R.catLabel(scope, category) }));
      }

      if (ns === "bal") {
        // 🗑 on a balance checkpoint: the previous one (if any) is current again.
        const balance = await getBalance(db, Number(rest[0]));
        if (!balance || balance.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        if (action === "del") {
          await deleteBalance(db, balance.id);
          await edit(R.deletedText(scope, currentText));
        }
        return answer();
      }

      if (ns === "alr") {
        if (action === "del") {
          const alertScope = rest.join(":");
          await removeAlert(db, scope.household.id, alertScope);
          await edit(R.deletedText(scope, currentText));
          return answer(t(scope.locale, "alert.removed"));
        }
        return answer();
      }

      if (ns === "cat") {
        const id = customCategoryId(rest[0] ?? "");
        if (id === null) return answer();
        const row = await archiveCustomCategory(db, id);
        if (!row || row.householdId !== scope.household.id) return answer(t(scope.locale, "hint.not_found"));
        scope.categories = await loadCategoryLookup(db, scope.household.id);
        if (action === "rm") {
          // Pressed in the /categories list: show what is left.
          await edit(R.categoriesListText(scope), R.categoriesKeyboard(scope));
        } else {
          await edit(R.deletedText(scope, currentText));
        }
        return answer(t(scope.locale, "confirm.category_removed", { name: row.name }).replace(/<[^>]+>/g, ""));
      }

      // The offer under a currency correction: count in that currency by default, or leave the household's as it is.
      if (ns === "cur") {
        const code = rest[0] ?? "";
        if (action === "set" && /^[A-Z]{3}$/.test(code)) {
          scope.household = await updateHousehold(db, scope.household.id, { baseCurrency: code });
          scope.currency = code;
          await edit(t(scope.locale, "currency.switched", { currency: `${code} · ${currencyName(code, scope.locale)}` }));
          return answer(t(scope.locale, "settings.saved", { value: code }));
        }
        await ctx.deleteMessage().catch(() => edit(escapeHtml(currentText)));
        return answer();
      }

      if (ns === "set") {
        const value = rest.join(":");
        if (action === "cur" && !value) {
          await edit(t(scope.locale, "settings.choose_currency"), R.currencyKeyboard());
          return answer();
        }
        if (action === "tz" && !value) {
          await edit(t(scope.locale, "settings.choose_timezone"), R.timezoneKeyboard());
          return answer();
        }
        if (action === "lang" && !value) {
          await edit(t(scope.locale, "settings.choose_language"), R.languageKeyboard());
          return answer();
        }
        if (action === "name") {
          await edit(t(scope.locale, "rename.current", { name: escapeHtml(R.assistantName(scope)) }), R.settingsKeyboard(scope));
          return answer();
        }
        if (action === "hour" && !value) {
          await edit(t(scope.locale, "settings.choose_reminder_time"), R.hourPickerKeyboard("set:hour"));
          return answer();
        }
        if (action === "listen") {
          const explicitOnly = !scope.household.triggers.explicitOnly;
          scope.household = await updateHousehold(db, scope.household.id, { triggers: { ...scope.household.triggers, explicitOnly } });
          const notice = explicitOnly
            ? t(scope.locale, "settings.listen_on", { prefix: escapeHtml(R.prefixOf(scope)), name: escapeHtml(R.assistantName(scope)) })
            : t(scope.locale, "settings.listen_off");
          await edit(`${notice}\n\n${R.settingsText(scope)}`, R.settingsKeyboard(scope));
          return answer();
        }
        let saved = "";
        if (action === "cur" && /^[A-Z]{3}$/.test(value)) {
          scope.household = await updateHousehold(db, scope.household.id, { baseCurrency: value });
          scope.currency = value;
          saved = `${value} · ${currencyName(value, scope.locale)}`;
        } else if (action === "tz" && isValidTimezone(value)) {
          scope.household = await updateHousehold(db, scope.household.id, { timezone: value });
          scope.tz = value;
          await rescheduleDefaultHour(db, scope.household.id, value, scope.household.reminderHour);
          saved = value;
        } else if (action === "hour" && /^\d{1,2}$/.test(value) && Number(value) >= 0 && Number(value) <= 23) {
          scope.household = await updateHousehold(db, scope.household.id, { reminderHour: Number(value) });
          await rescheduleDefaultHour(db, scope.household.id, scope.tz, Number(value));
          saved = R.formatHour(Number(value));
        } else if (action === "lang" && hasLocale(value)) {
          scope.household = await updateHousehold(db, scope.household.id, { locale: value });
          scope.locale = value;
          saved = languageName(value, value);
        }
        await edit(R.settingsText(scope), R.settingsKeyboard(scope));
        return answer(saved ? t(scope.locale, "settings.saved", { value: saved }) : undefined);
      }

      if (ns === "rep") {
        const period = periodFromKey(action);
        if (!period) return answer();
        await answer(t(scope.locale, "report.started"));
        void sendReport(ctx.api, ctx.deps, scope, chatId, period);
        return;
      }

      if (ns === "sum") {
        const month = action;
        if (!isValidMonthKey(month) || !messageId) return answer();
        await answer();
        await sendSummary(ctx.api, ctx.deps, scope, chatId, month, { editMessageId: messageId });
        return;
      }
      return answer();
    } catch (err) {
      log.error("callback failed", { err, data: ctx.callbackQuery.data });
      await answer(t(scope.locale, "error.generic"));
    }
  });
}
