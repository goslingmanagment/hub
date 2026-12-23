import type { z } from "zod";

import type { AccountPayQuery, AccountPayResponse, LedgerDayState, TeamLedgerPayoutPersonResponse } from "@agency_hub_core/contracts";
import { ACCOUNT_PAY_MAX_DAYS } from "@agency_hub_core/contracts";
import { findOwnPayPerson } from "@agency_hub_core/db";
import { ownPayOf, payMillsOf, previousBusinessDate } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { NotFoundError, ServiceUnavailableError } from "./errors.ts";
import { BUSINESS_DAY } from "./ledger-answers.ts";
import { ledgerPersonPaySchema } from "./ledger-pay-rules.ts";
import { checkWindow, ledgerChecked, ledgerGet } from "./ledger-payouts.ts";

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

/** The ledger's GET /v1/payouts/person answer, parsed. */
export type LedgerPersonPay = z.infer<typeof ledgerPersonPaySchema>;

const stateOf = (value: string): LedgerDayState => (value === "paid" || value === "to_pay" ? value : "none");
const dayOrNull = (value: string) => (BUSINESS_DAY.test(value) ? value : null);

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

  const read = { from: previousBusinessDate(query.from), to: query.to };
  const pay = await readLedgerPersonPay(app, person.code, read, { client: "account-pay", ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  if (pay === undefined) return { ...off, enabled: true };
  return { enabled: true, from: query.from, to: query.to, pay: ownPayOf(pay, query), serverNow };
}
