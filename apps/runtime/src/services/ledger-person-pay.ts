import { z } from "zod";

import type { AccountPayQuery, AccountPayResponse, LedgerDayState, TeamLedgerPayoutPersonResponse } from "@agency_hub_core/contracts";
import { ACCOUNT_PAY_MAX_DAYS } from "@agency_hub_core/contracts";
import { findOwnPayPerson } from "@agency_hub_core/db";
import { previousBusinessDate } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { NotFoundError, ServiceUnavailableError } from "./errors.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { checkWindow, ledgerChecked, ledgerGet, list, micros, payMillsOf } from "./ledger-payouts.ts";

/**
 * One person's pay as the agency ledger keeps it (ledger #80, GET /v1/payouts/person, the `payouts` scope only): the
 * days accrued in a window, each with its state by the payouts, the manual postings on the debt with their memo, the
 * payouts, the last payout and the debt now. No pay terms are in the answer (no rate, no fix, no revenue). Two doors:
 *   - the owner's «Выплаты» panel of a person (`teamLedgerPayoutPerson`, owner session, any person);
 *   - the chatter's «Мои деньги» (`accountPay`): the person is the session user's, found through the people
 *     registry, and only while their switch «видит свои деньги» is on. Nothing in the request names the person.
 * Read-only; the ledger's answer is checked field by field, and an answer of another person than the one asked is a
 * 503, never someone else's numbers on the screen.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(DAY);

const payout = z.object({ date: day, document: z.number().int().nonnegative(), amountMicros: micros });

const ledgerPersonPaySchema = z.object({
  person: z.string(),
  name: z.string(),
  from: day,
  to: day,
  accrualFrom: day,
  // "" — not switched.
  factsFrom: z.string(),
  reportsFrom: z.string(),
  generatedAt: z.string(),
  accruedMicros: micros,
  paidMicros: micros,
  balanceMicros: micros,
  oldestUnpaidDate: day.nullable(),
  lastPayout: payout.nullable(),
  // Absent on older ledger builds. Empty means the ledger found no booked Workboard shares.
  potPay: z.array(z.object({
    date: day,
    code: z.string().min(1),
    distributions: z.number().int().positive(),
    amountMicros: micros,
  })).nullish(),
  days: list(z.object({
    date: day,
    model: z.string(),
    amountMicros: micros,
    worked: z.boolean(),
    source: z.string(),
    posts: list(z.number().int()),
    state: z.string(),
    paidMicros: micros,
    unpaidMicros: micros,
    paidBy: list(z.number().int()),
  })),
  adjustments: list(z.object({ date: day, amountMicros: micros, memo: z.string(), document: z.number().int().nullable() })),
  payouts: list(payout),
  deductions: list(z.object({
    eventId: z.number().int().positive(),
    kind: z.enum(["deduct", "restore"]),
    date: day,
    reportDate: day,
    pageLabel: z.string(),
    fanName: z.string(),
    amountMicros: micros,
    waivedMicros: micros.optional().default(0),
    state: z.enum(["open", "settled", "returned"]),
    settledBy: list(z.number().int()),
  })).optional().default([]),
  checks: z.object({ stale: z.boolean(), lastRebuildAt: z.string().nullable() }),
});

/** The ledger's GET /v1/payouts/person answer, parsed. */
export type LedgerPersonPay = z.infer<typeof ledgerPersonPaySchema>;

const stateOf = (value: string): LedgerDayState => (value === "paid" || value === "to_pay" ? value : "none");
const dayOrNull = (value: string) => (DAY.test(value) ? value : null);

/**
 * The ledger's GET /v1/payouts/person for one code, parsed; undefined — the ledger has no payout tab of the person
 * (its 404). Throws 503 when the ledger is away, answers in another shape, or answers of someone else.
 */
async function readLedgerPersonPay(
  app: Pick<AppContext, "config" | "logger">,
  slug: string,
  window: { from: string; to: string },
  options: { fetchImpl?: typeof fetch; client: string },
): Promise<LedgerPersonPay | undefined> {
  const body = await ledgerGet(app, "/v1/payouts/person", { person: slug, from: window.from, to: window.to }, {
    client: options.client,
    absentOn: [404],
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (body === undefined) return undefined;
  const pay = ledgerChecked(app.logger, ledgerPersonPaySchema, body, "/v1/payouts/person", "ledger person pay: unexpected answer");
  if (pay.person !== slug) {
    app.logger.warn({ asked: slug }, "ledger person pay: the answer is of another person, dropped");
    throw new ServiceUnavailableError("The ledger's GET /v1/payouts/person answered of another person");
  }
  return pay;
}

/** The owner's: one person's pay in a window, every day by model with its source, state and the payouts that paid it. */
export async function readTeamLedgerPayoutPerson(
  app: Pick<AppContext, "config" | "logger">,
  query: { person: string; from: string; to: string },
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<TeamLedgerPayoutPersonResponse> {
  checkWindow(query.from, query.to);
  const pay = await readLedgerPersonPay(app, query.person, query, { client: "workboard-payouts", ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  if (pay === undefined) throw new NotFoundError("The ledger has no payout tab of this person");
  return {
    slug: pay.person,
    name: pay.name,
    from: pay.from,
    to: pay.to,
    accrualFrom: pay.accrualFrom,
    factsFrom: dayOrNull(pay.factsFrom),
    reportsFrom: dayOrNull(pay.reportsFrom),
    generatedAt: pay.generatedAt,
    accruedMills: payMillsOf(pay.accruedMicros),
    paidMills: payMillsOf(pay.paidMicros),
    balanceMills: payMillsOf(pay.balanceMicros),
    oldestUnpaidDate: pay.oldestUnpaidDate,
    lastPayout: pay.lastPayout === null ? null : { date: pay.lastPayout.date, document: pay.lastPayout.document, amountMills: payMillsOf(pay.lastPayout.amountMicros) },
    days: pay.days.map((one) => ({
      date: one.date,
      model: one.model,
      amountMills: payMillsOf(one.amountMicros),
      worked: one.worked,
      source: one.source,
      state: stateOf(one.state),
      paidMills: payMillsOf(one.paidMicros),
      unpaidMills: payMillsOf(one.unpaidMicros),
      paidBy: one.paidBy,
    })),
    adjustments: pay.adjustments.map((one) => ({ date: one.date, amountMills: payMillsOf(one.amountMicros), memo: one.memo, document: one.document })),
    payouts: pay.payouts.map((one) => ({ date: one.date, document: one.document, amountMills: payMillsOf(one.amountMicros) })),
    deductions: pay.deductions.map((one) => ({
      eventId: one.eventId,
      kind: one.kind,
      date: one.date,
      reportDate: one.reportDate,
      pageLabel: one.pageLabel,
      fanName: one.fanName,
      amountMills: payMillsOf(one.amountMicros),
      waivedMills: payMillsOf(one.waivedMicros),
      state: one.state,
      settledBy: one.settledBy,
    })),
    checks: pay.checks,
    serverNow: (options.now ?? new Date()).toISOString(),
  };
}

/**
 * The person of a login who sees their own money (the person right «Видит свои деньги», `seesOwnPaySince`); null —
 * no person, or the switch is off. The one rule behind `accountPay`'s `enabled` and `me`'s `ownMoney`.
 */
export async function ownMoneyPersonOf(db: AppContext["db"], userId: number): Promise<{ readonly code: string } | null> {
  const person = await findOwnPayPerson(db, userId);
  return person === null || person.seesOwnPaySince === null ? null : person;
}

/** Whether a login's person sees their own money (`me`'s `ownMoney`): the same switch as `accountPay`. */
export async function seesOwnMoney(db: AppContext["db"], userId: number): Promise<boolean> {
  return (await ownMoneyPersonOf(db, userId)) !== null;
}

/**
 * The chatter's «Мои деньги»: the session user's person, through the registry; their switch off (or no person) — the
 * answer says so and carries no sums. On, the ledger's read of that person's code alone, the days added up by date
 * (every model of a day is one accrual on the screen) and nothing of the journal: no document numbers, no posts, no
 * memo, no model. The query names the window only; the ledger is read from the day before it (a night begun that
 * evening is dated by it); the window's totals are the sums of the rows the screen shows (`ownPayOf`).
 */
export async function readAccountPay(
  app: Pick<AppContext, "db" | "config" | "logger">,
  principal: AuthPrincipal,
  query: AccountPayQuery,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<AccountPayResponse> {
  requireSessionUser(principal);
  checkWindow(query.from, query.to, ACCOUNT_PAY_MAX_DAYS);
  const serverNow = (options.now ?? new Date()).toISOString();
  const off: AccountPayResponse = { enabled: false, from: query.from, to: query.to, pay: null, serverNow };
  const person = await ownMoneyPersonOf(app.db, principal.user.id);
  if (person === null) return off;
  // A test person's money is never asked of the ledger (sandbox/realm.ts): «нет данных».
  if (isTestPrincipal(principal)) return { ...off, enabled: true };

  const read = { from: previousBusinessDate(query.from), to: query.to };
  const pay = await readLedgerPersonPay(app, person.code, read, { client: "account-pay", ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  if (pay === undefined) return { ...off, enabled: true };
  return { enabled: true, from: query.from, to: query.to, pay: ownPayOf(pay, query), serverNow };
}

/**
 * The person's own sums from the ledger's answer: the days by date (every model of a day added up in micro-dollars,
 * then to the ledger's cent, as a row shows it), and the window's totals as the sums of what is shown — the window's
 * day rows, each payout to its cent — so a total is never a cent apart from its rows. Pure.
 */
export function ownPayOf(pay: LedgerPersonPay, window: { from: string; to: string }): NonNullable<AccountPayResponse["pay"]> {
  const inWindow = (date: string) => date >= window.from && date <= window.to;
  const byDate = new Map<string, { amount: number; paid: number; unpaid: number; pot: number }>();
  for (const one of pay.days) {
    const sum = byDate.get(one.date) ?? { amount: 0, paid: 0, unpaid: 0, pot: 0 };
    sum.amount += one.amountMicros;
    sum.paid += one.paidMicros;
    sum.unpaid += one.unpaidMicros;
    byDate.set(one.date, sum);
  }
  // These are already earnings from booked entries. Never price a live pot or add it to the day's accrual.
  const byPot = new Map<string, { amount: number; distributions: number }>();
  const complete = pay.potPay?.every((row) => byDate.has(row.date));
  for (const row of pay.potPay ?? []) {
    const total = byDate.get(row.date);
    if (!total) continue;
    total.pot += row.amountMicros;
    if (!inWindow(row.date)) continue;
    const pot = byPot.get(row.code) ?? { amount: 0, distributions: 0 };
    pot.amount += row.amountMicros;
    pot.distributions += row.distributions;
    byPot.set(row.code, pot);
  }
  const days = [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, sum]) => ({
      date,
      amountMills: payMillsOf(sum.amount),
      potPayMills: complete ? payMillsOf(sum.pot) : null,
      state: (sum.unpaid > 0 ? "to_pay" : sum.paid > 0 ? "paid" : "none") as LedgerDayState,
      paidMills: payMillsOf(sum.paid),
      unpaidMills: payMillsOf(sum.unpaid),
    }));
  const period = days.filter((one) => inWindow(one.date));
  const potTotal = period.reduce((sum, one) => sum + (one.potPayMills ?? 0), 0);
  return {
    accruedMills: period.reduce((sum, one) => sum + one.amountMills, 0),
    potPay: !complete ? null : {
      amountMills: potTotal,
      pots: [...byPot].map(([code, pot]) => ({
        // A sole pot is exactly the same total as the day rows. Independent subtotals may round apart.
        code, distributions: pot.distributions, amountMills: byPot.size === 1 ? potTotal : payMillsOf(pot.amount),
      })),
    },
    paidMills: pay.payouts.filter((one) => inWindow(one.date)).reduce((sum, one) => sum + payMillsOf(one.amountMicros), 0),
    balanceMills: payMillsOf(pay.balanceMicros),
    oldestUnpaidDate: pay.oldestUnpaidDate,
    lastPayout: pay.lastPayout === null ? null : { date: pay.lastPayout.date, amountMills: payMillsOf(pay.lastPayout.amountMicros) },
    days,
    deductions: pay.deductions.map((one) => ({
      eventId: one.eventId,
      kind: one.kind,
      date: one.date,
      reportDate: one.reportDate,
      fanName: one.fanName.trim() === "" ? null : one.fanName,
      amountMills: payMillsOf(one.amountMicros),
      waivedMills: payMillsOf(one.waivedMicros),
      state: one.state,
    })),
    reportsFrom: dayOrNull(pay.reportsFrom),
    stale: pay.checks.stale,
    generatedAt: pay.generatedAt,
  };
}
