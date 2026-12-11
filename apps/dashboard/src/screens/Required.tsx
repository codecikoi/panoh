import type { IconName } from "@madat/core/brand/icons";
import { Plate, Row } from "../components";
import { dayLabel, formatMoney } from "../format";
import { useI18n } from "../i18n";
import type { MonthlySummary } from "../types";

interface DueRow {
  key: string;
  icon: IconName;
  title: string;
  amount: string;
  /** For sorting: the day it is due; savings go last. */
  sortDate: string;
  date: string | null;
  overdue: boolean;
}

/**
 * As in the chat's "how much is left": what must still be paid this month (bills not marked paid, open plans,
 * savings still missing), one row each with the overdue ones marked, then what stays of the money on hand.
 */
export function RequiredBlock({ summary }: { summary: MonthlySummary }) {
  const { t, locale } = useI18n();
  const ar = summary.afterRequired;
  if (!ar || ar.required <= 0) return null;
  const money = (n: number, currency = summary.currency) => formatMoney(n, currency, locale);
  const o = summary.outlook;
  const rows: DueRow[] = [
    ...o.payments
      .filter((p) => p.amount !== null)
      .map((p) => ({ key: `p${p.id}`, icon: "credit-card" as const, title: p.name, amount: money(p.amount!), sortDate: p.date, date: p.date, overdue: p.overdue })),
    ...o.plans
      .filter((p) => p.amount !== null)
      .map((p) => ({
        key: `l${p.id}`,
        icon: "calendar" as const,
        title: p.title,
        amount: p.currency !== summary.currency ? `${money(p.originalAmount, p.currency)} ≈ ${money(p.amount!)}` : money(p.amount!),
        sortDate: p.date,
        date: p.approximate ? null : p.date,
        overdue: p.overdue,
      })),
    ...o.goals
      .filter((g) => g.remainingThisMonth > 0)
      .map((g) => ({ key: `g${g.id}`, icon: "piggy-bank" as const, title: g.title, amount: money(g.remainingThisMonth, g.currency), sortDate: "9999", date: null, overdue: false })),
  ].sort((a, b) => a.sortDate.localeCompare(b.sortDate));

  return (
    <>
      <div className="section-title split">
        <span>{t("dash.required")}</span>
        <span className="num">{money(ar.required)}</span>
      </div>
      <div className="card rows required">
        {rows.map((r) => (
          <Row key={r.key} plate={<Plate icon={r.icon} />}>
            <div className="title">{r.title}</div>
            <div className="right num strong">{r.amount}</div>
            {r.date || r.overdue ? (
              <div className="meta full">
                {r.date ? dayLabel(r.date, locale, true) : null}
                {r.overdue ? <span className="unknown">{`${r.date ? " · " : ""}${t("dash.not_marked")}`}</span> : null}
              </div>
            ) : null}
          </Row>
        ))}
      </div>
      <div className="kpi wide after-required">
        <div className="label">{ar.after >= 0 ? t("dash.after_required") : t("dash.short_required")}</div>
        <div className={`value num ${ar.after < 0 ? "negative" : ""}`}>{money(Math.abs(ar.after))}</div>
        {ar.after >= 0 && ar.perDay ? <div className="sub">{t("dash.per_day", { amount: money(ar.perDay) })}</div> : null}
      </div>
    </>
  );
}
