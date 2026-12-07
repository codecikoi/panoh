import { Bar, Plate, Row } from "../components";
import { formatMoney, monthInline } from "../format";
import { useI18n } from "../i18n";
import type { LoanStat, LoansSummary, RecurringRow } from "../types";

/** "Loans" on the Plans tab: what is left over all of them (with the share paid), then one row per loan. */
export function LoansBlock({ data, currency, recurring }: { data: LoansSummary; currency: string; recurring: RecurringRow[] }) {
  const { t, locale } = useI18n();
  const money = (n: number) => formatMoney(n, currency, locale);
  return (
    <>
      <div className="section-title">{t("dash.loans")}</div>
      {data.left !== null ? (
        <div className="kpi wide loans-total">
          <div className="label">{t("dash.loans_left")}</div>
          <div className="value num">{money(data.left)}</div>
          {data.paidPct !== null && data.principal !== null ? (
            <>
              <Bar value={data.paidPct} />
              <div className="sub">{t("dash.loan_paid", { pct: data.paidPct, amount: money(data.principal) })}</div>
            </>
          ) : null}
          <div className="sub">{t("dash.loans_count", { monthly: money(data.monthly), count: data.loans.length })}</div>
        </div>
      ) : null}
      <div className="card rows loans">
        {data.loans.map((loan) => (
          <LoanRow key={loan.id} loan={loan} paidThisMonth={paidThisMonth(recurring.find((r) => r.id === loan.id))} />
        ))}
      </div>
    </>
  );
}

function paidThisMonth(row: RecurringRow | undefined): boolean {
  return row !== undefined && row.lastPaidPeriod === row.next.date.slice(0, 7);
}

function LoanRow({ loan, paidThisMonth }: { loan: LoanStat; paidThisMonth: boolean }) {
  const { t, locale } = useI18n();
  const money = (n: number) => formatMoney(n, loan.currency, locale);
  const approx = loan.estimated ? "≈ " : "";
  const share = loan.paidPct !== null && loan.principal !== null;
  return (
    <Row className={share ? "meter" : ""} plate={<Plate icon="landmark" />}>
      <div className="title">{loan.name}</div>
      <div className="right num strong">{loan.left !== null ? money(loan.left) : "—"}</div>
      {share ? (
        <>
          <Bar value={loan.paidPct!} />
          <div className="meta full num">{t("dash.loan_paid", { pct: loan.paidPct!, amount: money(loan.principal!) })}</div>
        </>
      ) : null}
      {loan.amount !== null ? (
        <div className="meta full num">
          {t("dash.loan_monthly", { amount: money(loan.amount), day: loan.dayOfMonth })}
          {paidThisMonth ? ` · ${t("dash.paid")}` : ""}
        </div>
      ) : null}
      {loan.left === null ? (
        <div className="meta full unknown">{t("dash.loan_unknown")}</div>
      ) : loan.paymentsLeft !== null && loan.paymentsLeft > 0 && loan.endPeriod !== null ? (
        <div className="meta full">{t("dash.loan_term", { count: approx + loan.paymentsLeft, month: approx + monthInline(loan.endPeriod, locale) })}</div>
      ) : null}
    </Row>
  );
}

/** The loans line on the Month tab: what is left over all loans, the monthly total and the share paid. */
export function LoansCard({ data, currency }: { data: LoansSummary; currency: string }) {
  const { t, locale } = useI18n();
  const money = (n: number) => formatMoney(n, currency, locale);
  return (
    <div className="card rows loans-card">
      <Row className={data.paidPct !== null ? "meter" : ""} plate={<Plate icon="landmark" />}>
        <div className="title">{data.left !== null ? t("dash.loans_left") : t("dash.loans")}</div>
        <div className="right num strong">{data.left !== null ? money(data.left) : ""}</div>
        {data.paidPct !== null && data.principal !== null ? (
          <>
            <Bar value={data.paidPct} />
            <div className="meta full num">{t("dash.loan_paid", { pct: data.paidPct, amount: money(data.principal) })}</div>
          </>
        ) : null}
        <div className="meta full num">{t("dash.loans_count", { monthly: money(data.monthly), count: data.loans.length })}</div>
      </Row>
    </div>
  );
}
