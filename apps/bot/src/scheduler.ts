import type { Api } from "grammy";
import { DateTime } from "luxon";
import {
  cleanupProcessed,
  cleanupStalePending,
  dueReminders,
  ensureNextOccurrence,
  ensureRemindersFor,
  getSeries,
  listAllActiveSeries,
  stopSeries,
  evaluateAlerts,
  getHouseholdById,
  listHouseholdsWithAlerts,
  getPlan,
  getRecurring,
  isLoan,
  listAllActiveRecurring,
  listAllHouseholds,
  listTransactionsForMonth,
  log,
  markReminderSent,
  ratesAreStale,
  refreshRates,
  shiftMonthKey,
  t,
  updateHousehold,
  updateReminder,
  type Household,
} from "@madat/core";
import { loadScope, scopeFromHousehold, type Deps } from "./bot/context.js";
import { alertFiredText, alertKeyboard, alertText } from "./bot/render.js";
import { sendSummary } from "./bot/summary.js";
import { closeIfPaidOff } from "./bot/actions.js";
import { isChatGone } from "./bot/telegram.js";

export interface Scheduler {
  tick: () => Promise<void>;
  start: (intervalMs: number) => void;
  stop: () => void;
}

export function createScheduler(api: Api, deps: Deps): Scheduler {
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let lastHourly = 0;
  const householdCache = new Map<number, Household>();

  async function household(id: number): Promise<Household | undefined> {
    const cached = householdCache.get(id);
    if (cached) return cached;
    const row = await getHouseholdById(deps.db, id);
    if (row) householdCache.set(id, row);
    return row;
  }

  async function sendDueReminders(): Promise<void> {
    const now = new Date();
    const due = await dueReminders(deps.db, now);
    for (const reminder of due) {
      const h = await household(reminder.householdId);
      if (!h) continue;
      const scope = scopeFromHousehold(h);
      const rp = reminder.recurringPaymentId ? await getRecurring(deps.db, reminder.recurringPaymentId) : undefined;
      if (reminder.recurringPaymentId && (!rp || !rp.active || rp.lastPaidPeriod === reminder.period)) {
        await updateReminder(deps.db, reminder.id, { status: "cancelled" });
        continue;
      }
      const plan = reminder.planId ? await getPlan(deps.db, reminder.planId) : undefined;
      if (reminder.planId && (!plan || plan.status !== "planned")) {
        await updateReminder(deps.db, reminder.id, { status: "cancelled" });
        continue;
      }
      const series = reminder.seriesId ? await getSeries(deps.db, reminder.seriesId) : undefined;
      if (reminder.seriesId && (!series || !series.active)) {
        await updateReminder(deps.db, reminder.id, { status: "cancelled" });
        continue;
      }
      try {
        const sent = await api.sendMessage(h.telegramChatId, alertText(scope, reminder, rp, plan), { reply_markup: alertKeyboard(scope, reminder) });
        await markReminderSent(deps.db, reminder.id, sent.message_id);
        if (reminder.botMessageId) {
          // The confirmation's "change time" / "cancel" buttons are meaningless once the alert is out.
          await api
            .editMessageReplyMarkup(reminder.sourceChatId ?? h.telegramChatId, reminder.botMessageId, { reply_markup: { inline_keyboard: [] } })
            .catch(() => undefined);
        }
      } catch (err) {
        if (isChatGone(err)) {
          await updateReminder(deps.db, reminder.id, { status: "cancelled" });
          if (series) await stopSeries(deps.db, series.id);
          continue;
        }
        log.error("reminder send failed", { err, reminderId: reminder.id });
        continue;
      }
      // The next occurrence of a repeating reminder is scheduled as soon as this one is out.
      if (series) {
        try {
          await ensureNextOccurrence(deps.db, series, h);
        } catch (err) {
          log.error("series scheduling failed", { err, seriesId: series.id });
        }
      }
    }
  }

  async function scheduleRecurring(): Promise<void> {
    const list = await listAllActiveRecurring(deps.db);
    for (const rp of list) {
      const h = await household(rp.householdId);
      if (!h) continue;
      try {
        await ensureRemindersFor(deps.db, rp, h);
        // A loan whose term ran out without the last payment marked is over all the same.
        if (isLoan(rp)) await closeIfPaidOff(api, deps.db, scopeFromHousehold(h), h.telegramChatId, rp.id);
      } catch (err) {
        log.error("recurring scheduling failed", { err, id: rp.id });
      }
    }
  }

  /** Safety net: every active repeating reminder has its next occurrence (normally made right after the previous alert). */
  async function scheduleSeries(): Promise<void> {
    for (const series of await listAllActiveSeries(deps.db)) {
      const h = await household(series.householdId);
      if (!h) continue;
      try {
        await ensureNextOccurrence(deps.db, series, h);
      } catch (err) {
        log.error("series scheduling failed", { err, seriesId: series.id });
      }
    }
  }

  async function monthlySummaries(): Promise<void> {
    const list = await listAllHouseholds(deps.db);
    for (const h of list) {
      const now = DateTime.now().setZone(h.timezone);
      const prevMonth = shiftMonthKey(now.toFormat("yyyy-LL"), -1);
      if (now.day !== h.summaryDay || now.hour < h.summaryHour || h.lastMonthlySummary === prevMonth) continue;
      try {
        const rows = await listTransactionsForMonth(deps.db, h.id, prevMonth);
        await updateHousehold(deps.db, h.id, { lastMonthlySummary: prevMonth });
        householdCache.delete(h.id);
        if (!rows.length) continue;
        const scope = await loadScope(deps.db, h);
        await sendSummary(api, deps, scope, h.telegramChatId, prevMonth, { intro: t(h.locale, "summary.monthly_auto") });
      } catch (err) {
        if (!isChatGone(err)) log.error("monthly summary failed", { err, householdId: h.id });
      }
    }
  }

  /** Threshold alerts: the bot checks them right after a record; this catches edits made elsewhere (dashboard, deletions). */
  async function thresholdAlerts(): Promise<void> {
    for (const id of await listHouseholdsWithAlerts(deps.db)) {
      const h = await household(id);
      if (!h) continue;
      try {
        const fired = await evaluateAlerts(deps.db, h);
        if (!fired.length) continue;
        const scope = await loadScope(deps.db, h);
        for (const event of fired) await api.sendMessage(h.telegramChatId, alertFiredText(scope, event));
      } catch (err) {
        if (!isChatGone(err)) log.error("threshold alert failed", { err, householdId: id });
      }
    }
  }

  async function hourlyJobs(): Promise<void> {
    if (Date.now() - lastHourly < 3600 * 1000) return;
    lastHourly = Date.now();
    householdCache.clear();
    try {
      if (await ratesAreStale(deps.db, 24)) await refreshRates(deps.db);
    } catch (err) {
      log.warn("rates refresh failed", { err });
    }
    await cleanupStalePending(deps.db, new Date(Date.now() - 48 * 3600 * 1000));
    await cleanupProcessed(deps.db, new Date(Date.now() - 7 * 24 * 3600 * 1000));
    await scheduleRecurring();
    await scheduleSeries();
  }

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      await hourlyJobs();
      await sendDueReminders();
      await thresholdAlerts();
      await monthlySummaries();
    } catch (err) {
      log.error("scheduler tick failed", { err });
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start(intervalMs) {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
