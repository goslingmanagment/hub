import { z } from "zod";

import {
  TEAM_LEDGER_PAYOUTS_MAX_DAYS,
  type ReversalDeductionQuote,
  type TeamLedgerPayoutPrepareResponse,
  type TeamLedgerPayoutsResponse,
} from "@agency_hub_core/contracts";
import { listUsers, readLiveReversalDeductionsRev } from "@agency_hub_core/db";
import { createKeepAliveFetch, microUsdFromDbInt, microUsdToMills, millsToNumber } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { BadRequestError, NotFoundError, ServiceUnavailableError } from "./errors.ts";
import { payoutSaleBlockers } from "./payout-sale-blockers.ts";
import {
  listPendingChargebacksForPerson,
  toReversalDeductionEventWire,
  type EvaluatedReversalEvent,
} from "./reversal-deductions-read.ts";

/**
 * Workboard «Выплаты» from the agency ledger (ledger release 2, H2): Hub's
 * server reads the ledger's GET /v1/payouts with its `payouts` key and passes
 * the answer on in mills, each person joined to the Hub user they are. Our own
 * service on the same host, not a platform: no egress proxy, no retry (the
 * owner presses «Обновить»). The ledger's answer is checked field by field: a
 * changed shape is a 503, never a wrong sum on the screen.
 */

const LEDGER_TIMEOUT_MS = 20_000;
/** What the deadlines of the reports (workboard/deadlines.ts) give the ledger: one hung answer never holds the rest up. */
export const LEDGER_DEADLINE_TIMEOUT_MS = 5_000;
/** Below the 75 s after which nginx before the ledger closes an idle connection: Hub closes first. */
const LEDGER_KEEP_ALIVE_MS = 55_000;
const LEDGER_CONNECTIONS = 8;
const DAY_MS = 86_400_000;
/** The ledger's own limits (payroll/payouts.go): the debts are rebuilt every hour, the sheets collected every hour. */
const DEBTS_STALE_MS = 2 * 60 * 60_000;
const SHEETS_STALE_MS = 3 * 60 * 60_000;

/** Whether a ledger moment is older than `limit` at `now`; never (null) or unreadable — old. */
export function olderThan(at: string | null, limit: number, now: Date): boolean {
  if (at === null) return true;
  const time = Date.parse(at);
  return Number.isNaN(time) || now.getTime() - time > limit;
}

export const micros = z.number().int();
/** Go writes an empty slice as null. */
export const list = <T extends z.ZodTypeAny>(item: T) => z.array(item).nullable().transform((value): Array<z.output<T>> => value ?? []);

const BUSINESS_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A paid day whose report changed since: the ledger's `date`/`reasonText` camelCase or legacy `day`/snake_case. */
const pendingChange = z.preprocess((value) => {
  // Only an absent day can be supplied by date. A malformed explicit day must fail the entire read.
  if (value && typeof value === "object" && !Array.isArray(value) && !("day" in value) && "date" in value) {
    return { ...value, day: value.date };
  }
  return value;
}, z.object({
  id: z.number().int().positive(),
  day: z.string().regex(BUSINESS_DAY),
  model: z.string().nullish(),
  postedMicros: micros.optional(),
  posted_micros: micros.optional(),
  newMicros: micros.optional(),
  new_micros: micros.optional(),
  reason: z.string().nullish(),
  reasonText: z.string().nullish(),
})).transform((change, context) => {
  const posted = change.postedMicros ?? change.posted_micros;
  const fresh = change.newMicros ?? change.new_micros;
  if (posted === undefined || fresh === undefined) {
    context.addIssue({ code: "custom", message: "a pending change without its amounts" });
    return z.NEVER;
  }
  const reason = (change.reasonText?.trim() || change.reason?.trim() || "");
  return { id: change.id, day: change.day, model: change.model ?? "", postedMicros: posted, newMicros: fresh, reason };
});

const ledgerPayoutsSchema = z.object({
  from: z.string(),
  to: z.string(),
  accrualFrom: z.string(),
  generatedAt: z.string(),
  people: list(z.object({
    slug: z.string(),
    name: z.string(),
    aliases: list(z.string()),
    status: z.string(),
    days: list(z.object({
      date: z.string(),
      model: z.string(),
      amountMicros: micros,
      worked: z.boolean(),
      source: z.string(),
    })),
    accruedMicros: micros,
    paidMicros: micros,
    balanceMicros: micros,
    openDeductionsMicros: micros.optional(),
    toPayMicros: micros.nullable(),
    oldestUnpaidDate: z.string().nullable(),
    unpaidDays: list(z.object({
      date: z.string(),
      kind: z.string(),
      model: z.string().nullable().optional(),
      unpaidMicros: micros,
    })),
    // A ledger before «не занесено» in /v1/payouts answers without it: none known.
    unentered: z.object({ days: z.number().int().nonnegative(), shareMicros: micros, unknown: z.number().int().nonnegative() })
      .default({ days: 0, shareMicros: 0, unknown: 0 }),
    // The Hub user the ledger knows the person as, when it says (it beats the name match below).
    hubUserId: z.number().int().positive().nullish(),
    hub_user_id: z.number().int().positive().nullish(),
    // A ledger before the reports' pay base answers without them: none known. Present, they are read in full.
    pendingChanges: list(pendingChange).optional(),
    pending_changes: list(pendingChange).optional(),
  })),
  // The switches of the accruals (`sheet` before both), in either spelling; absent — not switched or not said.
  factsFrom: z.string().nullish(),
  facts_from: z.string().nullish(),
  reportsFrom: z.string().nullish(),
  reports_from: z.string().nullish(),
  // Which switches price the days (ledger: payroll_terms_hub_from, payroll_basis_hub_from); null or absent — off.
  termsHubFrom: z.string().nullish(),
  basisHubFrom: z.string().nullish(),
  checks: z.object({
    stale: z.boolean(),
    lastSheetsCollectAt: z.string().nullable(),
    lastRebuildAt: z.string().nullable(),
  }),
});

/**
 * The ledger's micro-dollars of SALES (a report's pages and lines, a post's sums, a sale's net) as Hub's mills, the
 * thousandths kept as a sale has them. Never pay: a debt, an accrual or a payout is `payMillsOf`, the one conversion
 * of people's pay.
 */
export function millsOf(value: number): number {
  return millsToNumber(microUsdToMills(microUsdFromDbInt(value)));
}

/**
 * The ledger's micro-dollars of PAY as mills of the ledger's own whole cents (its money.RoundCents: half to even):
 * a debt, an accrual or a payout reads on the screen exactly as `ledger payables` and `ledger payout prepare` print
 * it, never a cent off by Hub's truncation of the thousandths. Pay only: the reports' drafts keep their thousandths.
 */
export function payMillsOf(value: number): number {
  let cents = Math.trunc(value / 10_000);
  let rest = value % 10_000;
  if (rest < 0) {
    cents -= 1;
    rest += 10_000;
  }
  if (rest > 5_000 || (rest === 5_000 && cents % 2 !== 0)) cents += 1;
  return cents * 10;
}

/** A window of Moscow days the ledger takes: `from` not after `to`, at most `maxDays` of them; else a 400. */
export function checkWindow(from: string, to: string, maxDays: number = TEAM_LEDGER_PAYOUTS_MAX_DAYS) {
  if (to < from) throw new BadRequestError("from is after to");
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
  if (days > maxDays) throw new BadRequestError(`At most ${maxDays} days`);
}

type LedgerApp = Pick<AppContext, "db" | "config" | "logger">;

/**
 * Which Hub user a ledger person is: the Hub user id the ledger gives, when that user exists; else the user whose
 * username is one of their names (code, name, an alias; case aside). Built once per answer from the live users.
 */
export function hubUsersOf(users: ReadonlyArray<{ id: number; username: string }>) {
  const byId = new Map<number, { userId: number; username: string }>();
  const byName = new Map<string, { userId: number; username: string }>();
  for (const user of users) {
    const hub = { userId: user.id, username: user.username };
    byId.set(user.id, hub);
    byName.set(user.username.toLowerCase(), hub);
  }
  return (hubUserId: number | null, names: readonly string[]): { userId: number; username: string } | null => {
    if (hubUserId !== null) {
      const user = byId.get(hubUserId);
      if (user) return user;
    }
    for (const name of names) {
      const user = byName.get(name.trim().toLowerCase());
      if (user) return user;
    }
    return null;
  };
}

/** What the ledger's GET helper needs from the app: where the ledger is, its key, a logger. */
export type LedgerReadApp = Pick<AppContext, "config" | "logger">;

/** The payout routes' 404: the ledger knows no payout tab of the person. */
const NO_PAYOUT_TAB = "The ledger has no payout tab of this person";

let ledgerFetchShared: typeof fetch | undefined;
/** The reads' one fetch, built at the first: a screen's several reads and the next screen's share its connections. */
const ledgerFetch = () => ledgerFetchShared ??= createKeepAliveFetch({ connections: LEDGER_CONNECTIONS, keepAliveTimeoutMs: LEDGER_KEEP_ALIVE_MS });

/**
 * One GET of the ledger with Hub's payouts key: the answer's JSON, or a 503 when the ledger is not connected, does
 * not answer or refuses. Its 404 is a 404 here only for a caller that names what was not found (`notFound`: an
 * unknown person); for anyone else it is a 503 like every other refusal — except the statuses a caller lists in
 * `absentOn`, which answer `undefined` (a read the ledger does not open to Hub yet). `client` names the caller in
 * the user agent, `timeoutMs` — for a caller that waits less than the 20 s, or holds the request longer; `signal` — for one
 * that stops before the answer. A parameter given a list is repeated.
 */
export async function ledgerGet(
  app: LedgerReadApp,
  path: string,
  params: Record<string, string | readonly string[]>,
  options: { fetchImpl?: typeof fetch; notFound?: string; client?: string; absentOn?: readonly number[]; timeoutMs?: number; signal?: AbortSignal },
): Promise<unknown> {
  const key = app.config.ledgerPayoutsKey ?? null;
  if (key === null) throw new ServiceUnavailableError("The ledger is not connected: LEDGER_PAYOUTS_KEY is not set");
  const fetchImpl = options.fetchImpl ?? ledgerFetch();
  const url = new URL(path, app.config.ledgerUrl ?? "https://ledger.gosling-agency.ru");
  // A list is the parameter repeated (`name=a&name=b`).
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === "string") url.searchParams.set(name, value);
    else for (const item of value) url.searchParams.append(name, item);
  }
  const limit = AbortSignal.timeout(options.timeoutMs ?? LEDGER_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": `agency-hub/${options.client ?? "workboard-payouts"}` },
      signal: options.signal === undefined ? limit : AbortSignal.any([options.signal, limit]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && options.notFound !== undefined) throw new NotFoundError(options.notFound);
      // A read the ledger does not open to Hub's key yet (`absentOn`): no answer, for the caller to say so.
      if (options.absentOn?.includes(response.status)) return undefined;
      throw new ServiceUnavailableError(`The ledger answered GET ${path} with ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof ServiceUnavailableError || error instanceof NotFoundError) throw error;
    throw new ServiceUnavailableError(`The ledger did not answer GET ${path} (${error instanceof Error ? error.name : "error"})`);
  }
}

/** What changed in a ledger answer Hub does not know, for the log: its first five issues, `path: message` each. */
export function ledgerShapeIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/**
 * A ledger read's answer (`ledgerGet` of `path`), checked: a changed shape is a 503, never a wrong number, and the log
 * (`logMessage`, a warning) says what changed.
 */
export function ledgerChecked<T extends z.ZodTypeAny>(
  logger: Pick<AppContext["logger"], "warn"> | undefined,
  schema: T,
  body: unknown,
  path: string,
  logMessage: string,
): z.output<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    logger?.warn({ issues: ledgerShapeIssues(parsed.error) }, logMessage);
    throw new ServiceUnavailableError(`The ledger's GET ${path} answered in a shape Hub does not know`);
  }
  return parsed.data as z.output<T>;
}

export async function readLedgerPayouts(
  app: LedgerApp,
  query: { from: string; to: string },
  options: { fetchImpl?: typeof fetch; now?: Date; timeoutMs?: number } = {},
): Promise<TeamLedgerPayoutsResponse> {
  checkWindow(query.from, query.to);
  const body = await ledgerGet(app, "/v1/payouts", { from: query.from, to: query.to }, { ...options, notFound: NO_PAYOUT_TAB });
  const ledger = ledgerChecked(app.logger, ledgerPayoutsSchema, body, "/v1/payouts", "ledger payouts: unexpected answer");
  const now = options.now ?? new Date();

  const hubUserOf = hubUsersOf(await listUsers(app.db));
  const dayOrNull = (value: string | null | undefined) => (value !== null && value !== undefined && BUSINESS_DAY.test(value) ? value : null);

  return {
    from: ledger.from,
    to: ledger.to,
    accrualFrom: ledger.accrualFrom,
    factsFrom: dayOrNull(ledger.factsFrom ?? ledger.facts_from),
    reportsFrom: dayOrNull(ledger.reportsFrom ?? ledger.reports_from),
    termsHubFrom: dayOrNull(ledger.termsHubFrom),
    basisHubFrom: dayOrNull(ledger.basisHubFrom),
    generatedAt: ledger.generatedAt,
    people: ledger.people.map((person) => ({
      slug: person.slug,
      name: person.name,
      aliases: person.aliases,
      status: person.status,
      hubUser: hubUserOf(person.hubUserId ?? person.hub_user_id ?? null, [person.slug, person.name, ...person.aliases]),
      days: person.days.map((day) => ({ date: day.date, model: day.model, amountMills: payMillsOf(day.amountMicros), worked: day.worked, source: day.source })),
      accruedMills: payMillsOf(person.accruedMicros),
      paidMills: payMillsOf(person.paidMicros),
      balanceMills: payMillsOf(person.balanceMicros),
      openDeductionsMills: payMillsOf(person.openDeductionsMicros ?? 0),
      toPayMills: person.toPayMicros === null ? null : payMillsOf(person.toPayMicros),
      oldestUnpaidDate: person.oldestUnpaidDate,
      unpaidDays: person.unpaidDays.map((day) => ({ date: day.date, kind: day.kind, model: day.model ?? null, unpaidMills: payMillsOf(day.unpaidMicros) })),
      unentered: { days: person.unentered.days, shareMills: payMillsOf(person.unentered.shareMicros), unknown: person.unentered.unknown },
      pendingChanges: (person.pendingChanges ?? person.pending_changes ?? []).map((change) => ({ id: change.id, day: change.day, model: change.model, postedMills: payMillsOf(change.postedMicros), newMills: payMillsOf(change.newMicros), reason: change.reason })),
    })),
    checks: {
      ...ledger.checks,
      // Each number names its own source: the debts are the ledger's rebuild, «в таблице» alone is the sheets'.
      debtsStale: olderThan(ledger.checks.lastRebuildAt, DEBTS_STALE_MS, now),
      sheetsStale: olderThan(ledger.checks.lastSheetsCollectAt, SHEETS_STALE_MS, now),
    },
    serverNow: now.toISOString(),
  };
}

const ledgerPrepareSchema = z.object({
  slug: z.string(),
  name: z.string(),
  generatedAt: z.string(),
  amountMicros: micros,
  nothing: z.string().optional(),
  toPayMicros: micros.nullable(),
  period: z.object({ from: z.string(), to: z.string() }).nullable(),
  lines: list(z.object({ kind: z.string(), model: z.string().optional(), text: z.string(), shownMicros: micros, from: z.string().optional(), to: z.string().optional() })),
  flags: list(z.object({ kind: z.string(), blocker: z.boolean(), text: z.string() })),
  blockers: z.number().int().nonnegative(),
  suggestion: z.object({ transferMicros: micros, aboveTableMicros: micros, note: z.string() }).nullable(),
  message: z.string().optional(),
  placeholder: z.string().optional(),
  chargebacks: z.object({ rev: z.number().int().nonnegative() }).nullish(),
});

const ledgerClawbackQuoteSchema = z.object({
  items: list(z.object({
    transactionId: z.number().int().positive(),
    person: z.string(),
    reportDate: z.string().regex(BUSINESS_DAY),
    modelSlug: z.string(),
    baseMills: z.number().int().nonnegative(),
    bookedBaseMicros: micros,
    rate: z.number(),
    tabModel: z.string(),
    wantMicros: micros,
    dayPaid: z.boolean(),
    paidByDocs: list(z.number().int()),
    departed: z.boolean(),
    balanceMicros: micros,
    capMicros: micros.nullable(),
  })),
});

export interface ClawbackQuoteQueryItem {
  transactionId: number;
  person: string;
  reportDate: string;
  modelSlug: string;
  baseMills: number;
}

/**
 * Best-effort read-only preview of candidate person chargeback deductions from Ledger (`GET /v1/payouts/clawback-quote`).
 * Returns `{ available: false, items: [] }` whenever Ledger is unconfigured, offline, or does not serve the route yet.
 */
export async function readLedgerClawbackQuote(
  app: LedgerReadApp,
  items: readonly ClawbackQuoteQueryItem[],
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  available: boolean;
  items: Array<ClawbackQuoteQueryItem & { quote: ReversalDeductionQuote }>;
}> {
  if (items.length === 0) return { available: true, items: [] };
  if (app.config.ledgerPayoutsKey == null && options.fetchImpl === undefined) {
    return { available: false, items: [] };
  }
  const out: Array<ClawbackQuoteQueryItem & { quote: ReversalDeductionQuote }> = [];
  try {
    for (let offset = 0; offset < items.length; offset += 50) {
      const chunk = items.slice(offset, offset + 50);
      const rawItems = chunk.map((one) => `${one.transactionId}|${one.person}|${one.reportDate}|${one.modelSlug}|${one.baseMills}`);
      const body = await ledgerGet(app, "/v1/payouts/clawback-quote", { item: rawItems }, {
        client: "workboard-clawbacks",
        absentOn: [404],
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });
      if (body === undefined) return { available: false, items: [] };
      const parsed = ledgerChecked(
        app.logger,
        ledgerClawbackQuoteSchema,
        body,
        "/v1/payouts/clawback-quote",
        "ledger clawback quote: unexpected answer",
      );
      for (const item of parsed.items) {
        out.push({
          transactionId: item.transactionId,
          person: item.person,
          reportDate: item.reportDate,
          modelSlug: item.modelSlug,
          baseMills: item.baseMills,
          quote: {
            bookedBaseMills: millsOf(item.bookedBaseMicros),
            rate: item.rate,
            tabModel: item.tabModel,
            wantMills: payMillsOf(item.wantMicros),
            dayPaid: item.dayPaid,
            paidByDocs: item.paidByDocs,
            departed: item.departed,
            balanceMills: payMillsOf(item.balanceMicros),
            capMills: item.capMicros === null ? null : payMillsOf(item.capMicros),
          },
        });
      }
    }
    return { available: true, items: out };
  } catch (error) {
    app.logger?.warn({ err: error }, "ledger clawback quote: unavailable");
    return { available: false, items: [] };
  }
}

/**
 * Best-effort trigger for Ledger to pull Hub's clawback snapshot immediately after an owner decision commits
 * (`POST /v1/hub/clawbacks/sync`, ~20 ms locally). Never throws; the 1-min Ledger job covers failures.
 */
export async function pingLedgerClawbacksSync(
  app: LedgerReadApp,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const key = app.config.ledgerPayoutsKey ?? null;
  if (key === null && options.fetchImpl === undefined) return false;
  // eslint-disable-next-line no-restricted-properties -- the ledger is our own service: no platform or vendor is called
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const url = new URL("/v1/hub/clawbacks/sync", app.config.ledgerUrl ?? "https://ledger.gosling-agency.ru");
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key ?? ""}`,
        accept: "application/json",
        "user-agent": "agency-hub/workboard-clawbacks",
      },
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch (error) {
    app.logger?.warn({ err: error }, "ledger clawbacks sync ping failed; minutely job will sync");
    return false;
  }
}

/** The feeds of Hub's the ledger reads, by its own names. */
export type LedgerFeed = "team" | "decisions" | "saleHomes" | "reports" | "pots" | "clawbacks";

/**
 * Asks the ledger to read these feeds of Hub's now and accrue them (`POST /v1/hub/sync`), and not at its next job, up to
 * five minutes later. Call it after the commit, through the one gatherer (workboard/ledger-nudge.ts). Never throws and
 * says nothing itself: the job covers every failure. `late` — the ledger works longer than Hub waits, and goes on;
 * `absent` — it has no such door yet.
 */
export async function nudgeLedger(
  app: Pick<AppContext, "config">,
  feeds: readonly LedgerFeed[],
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<"done" | "late" | "absent" | "failed"> {
  const key = app.config.ledgerPayoutsKey ?? null;
  if (key === null || feeds.length === 0) return "absent";
  const limit = AbortSignal.timeout(5_000);
  try {
    const response = await (options.fetchImpl ?? ledgerFetch())(new URL("/v1/hub/sync", app.config.ledgerUrl ?? "https://ledger.gosling-agency.ru"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`, accept: "application/json", "content-type": "application/json", "user-agent": "agency-hub/workboard-nudge",
      },
      body: JSON.stringify({ feeds }),
      signal: options.signal === undefined ? limit : AbortSignal.any([options.signal, limit]),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok ? "done" : response.status === 404 ? "absent" : "failed";
  } catch {
    return limit.aborted ? "late" : "failed";
  }
}

/**
 * One person's payout brief from the ledger (L5 `payout prepare`), joined with Hub's canonical selector of open sale
 * questions and disputes (`payoutSaleBlockers`): what to transfer, the lines, what blocks it (even at zero balance),
 * and the chatter's message with the transfer left as a placeholder. Read-only: nothing is recorded or sent.
 */
export async function readLedgerPayoutPrepare(
  app: LedgerApp,
  query: { person: string },
  options: {
    fetchImpl?: typeof fetch;
    now?: Date;
    readSaleBlockers?: typeof payoutSaleBlockers;
    readChargebackBlockers?: (personRef: string) => Promise<EvaluatedReversalEvent[]>;
    readChargebackRev?: () => Promise<number>;
  } = {},
): Promise<TeamLedgerPayoutPrepareResponse> {
  const body = await ledgerGet(app, "/v1/payouts/prepare", { person: query.person }, { ...options, notFound: NO_PAYOUT_TAB });
  const brief = ledgerChecked(app.logger, ledgerPrepareSchema, body, "/v1/payouts/prepare", "ledger payout prepare: unexpected answer");
  const now = options.now ?? new Date();
  const readSaleBlockers = options.readSaleBlockers ?? payoutSaleBlockers;
  const readChargebackBlockers = options.readChargebackBlockers ?? ((personRef: string) =>
    listPendingChargebacksForPerson(app.db, { personRef, pageScope: "owner" }));
  const readChargebackRev = options.readChargebackRev ?? (() => readLiveReversalDeductionsRev(app.db));
  const [saleBlockers, pendingChargebacks, hubRev] = await Promise.all([
    readSaleBlockers(app, {
      person: query.person,
      fallbackName: brief.name,
      from: null,
      to: null,
      pageScope: "owner",
    }, now),
    readChargebackBlockers(query.person),
    readChargebackRev(),
  ]);

  const quoteRequests: ClawbackQuoteQueryItem[] = [];
  for (const evaluated of pendingChargebacks) {
    for (const target of evaluated.targets) {
      if (target.target !== "person") continue;
      quoteRequests.push({
        transactionId: evaluated.event.transactionId,
        person: target.personCode,
        reportDate: target.reportDate,
        modelSlug: evaluated.event.modelSlug,
        baseMills: target.maxBaseMills,
      });
    }
  }
  const quoted = quoteRequests.length > 0
    ? await readLedgerClawbackQuote(app, quoteRequests, options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl })
    : { available: true, items: [] };
  const quoteByKey = new Map(quoted.items.map((item) => [`${item.transactionId}|${item.person}|${item.reportDate}`, item.quote]));
  const chargebackBlockers = pendingChargebacks.map((evaluated) => toReversalDeductionEventWire(
    evaluated,
    (key) => quoteByKey.get(`${key.transactionId}|${key.personCode}|${key.reportDate}`) ?? null,
  ));

  return {
    slug: brief.slug,
    name: brief.name,
    generatedAt: brief.generatedAt,
    amountMills: payMillsOf(brief.amountMicros),
    nothing: brief.nothing ?? null,
    toPayMills: brief.toPayMicros === null ? null : payMillsOf(brief.toPayMicros),
    period: brief.period,
    lines: brief.lines.map((line) => ({
      kind: line.kind,
      model: line.model ?? null,
      text: line.text,
      shownMills: payMillsOf(line.shownMicros),
      from: line.from !== undefined && BUSINESS_DAY.test(line.from) ? line.from : null,
      to: line.to !== undefined && BUSINESS_DAY.test(line.to) ? line.to : null,
    })),
    flags: brief.flags,
    blockers: brief.blockers,
    saleQuestions: saleBlockers.items.map((item) => ({
      id: item.id,
      kind: item.kind,
      transactionId: item.transactionId,
      pageLabel: item.pageLabel,
      netMills: item.netMills,
      occurredAt: item.occurredAt,
      askedAt: item.askedAt,
      askedOf: item.askedOf,
      who: item.who,
      text: item.text,
      match: item.match,
      link: item.link,
      sourceLink: item.sourceLink,
    })),
    saleQuestionsCoverage: saleBlockers.coverage,
    chargebackBlockers,
    chargebacks: {
      ledgerRev: brief.chargebacks?.rev ?? 0,
      hubRev,
    },
    suggestion: brief.suggestion === null ? null : {
      transferMills: payMillsOf(brief.suggestion.transferMicros),
      aboveTableMills: payMillsOf(brief.suggestion.aboveTableMicros),
      note: brief.suggestion.note,
    },
    message: brief.message ?? null,
    placeholder: brief.placeholder ?? null,
  };
}
