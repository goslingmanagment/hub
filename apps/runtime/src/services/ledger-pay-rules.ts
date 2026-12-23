import { payMillsOf, type WbLedgerMonth, type WbLedgerNow, type WbLedgerPersonNow, type WbOwnDeduction, type WbOwnPayMonth } from "@agency_hub_core/shared";
import { z } from "zod";

import { BUSINESS_DAY, list, micros, type HubUserOf } from "./ledger-answers.ts";

/**
 * People's pay in the ledger's answers (its GET /v1/payouts and /v1/payouts/person): what a body must look like, and what
 * Hub keeps of it. The reads are ledger-payouts.ts and ledger-person-pay.ts, the rows of Workboard kinds/ledgerPay.ts.
 */

const day = z.string().regex(BUSINESS_DAY);

/** A paid day whose report changed since: the ledger's `date`/`reasonText` camelCase or legacy `day`/snake_case. */
const pendingChange = z.preprocess((value) => {
  // Only an absent day can be supplied by date. A malformed explicit day must fail the entire read.
  if (value && typeof value === "object" && !Array.isArray(value) && !("day" in value) && "date" in value) {
    return { ...value, day: value.date };
  }
  return value;
}, z.object({
  id: z.number().int().positive(),
  day,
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

const payoutsPerson = z.object({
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
});

export const ledgerPayoutsSchema = z.object({
  from: z.string(),
  to: z.string(),
  accrualFrom: z.string(),
  generatedAt: z.string(),
  people: list(payoutsPerson),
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

const payout = z.object({ date: day, document: z.number().int().nonnegative(), amountMicros: micros });

export const ledgerPersonPaySchema = z.object({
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

const switchOf = (value: string | null | undefined) => (value !== null && value !== undefined && BUSINESS_DAY.test(value) ? value : null);

type LedgerPayouts = z.output<typeof ledgerPayoutsSchema>;

/** Since when the days are accrued, and by what. */
export function ledgerSwitchesOf(ledger: Omit<LedgerPayouts, "generatedAt" | "checks" | "people">) {
  return {
    accrualFrom: ledger.accrualFrom,
    factsFrom: switchOf(ledger.factsFrom ?? ledger.facts_from),
    reportsFrom: switchOf(ledger.reportsFrom ?? ledger.reports_from),
    termsHubFrom: switchOf(ledger.termsHubFrom),
    basisHubFrom: switchOf(ledger.basisHubFrom),
  };
}

/** What is true of a person now, whatever period was asked for. */
export function ledgerPersonNowOf(person: LedgerPayouts["people"][number], hubUserOf: HubUserOf): WbLedgerPersonNow {
  return {
    slug: person.slug,
    name: person.name,
    aliases: person.aliases,
    status: person.status,
    hubUser: hubUserOf(person.hubUserId ?? person.hub_user_id ?? null, [person.slug, person.name, ...person.aliases]),
    balanceMills: payMillsOf(person.balanceMicros),
    openDeductionsMills: payMillsOf(person.openDeductionsMicros ?? 0),
    toPayMills: person.toPayMicros === null ? null : payMillsOf(person.toPayMicros),
    oldestUnpaidDate: person.oldestUnpaidDate,
    unpaidDays: person.unpaidDays.map((one) => ({ date: one.date, kind: one.kind, model: one.model ?? null, unpaidMills: payMillsOf(one.unpaidMicros) })),
    unentered: { days: person.unentered.days, shareMills: payMillsOf(person.unentered.shareMicros), unknown: person.unentered.unknown },
    pendingChanges: (person.pendingChanges ?? person.pending_changes ?? []).map((change) => ({
      id: change.id, day: change.day, model: change.model, postedMills: payMillsOf(change.postedMicros), newMills: payMillsOf(change.newMicros), reason: change.reason,
    })),
  };
}

// ─────────────────────────────────── The bodies of the mirror (workboard/ledger-doors.ts)

/** How fresh the ledger's own inputs were: no body says it. */
export interface LedgerInputsAt {
  sheetsCollectedAt: string | null;
  debtsRebuiltAt: string | null;
}

const monthBody = z.object({ people: list(payoutsPerson.pick({ slug: true, days: true, accruedMicros: true, paidMicros: true })) });
const currentBody = ledgerPayoutsSchema.omit({ generatedAt: true, checks: true });
const paidBody = ledgerPersonPaySchema.pick({ payouts: true });
const ownBody = ledgerPersonPaySchema.pick({ days: true, potPay: true, payouts: true, deductions: true });
const ownNowBody = ledgerPersonPaySchema.pick({ balanceMicros: true, oldestUnpaidDate: true, lastPayout: true, reportsFrom: true });

const sumOf = (amounts: readonly { amountMicros: number }[]) => amounts.reduce((sum, one) => sum + one.amountMicros, 0);

/**
 * Everybody's month, put together from the list of people and each one's page, where the payouts stand by their dates.
 * `current` — the body is the current month's and tells what is true now. Null — Hub does not know the shape, or the days
 * and the payouts do not add up to the ledger's own sums of the month: then a part of a month would be a wrong sum.
 */
export function ledgerMonthOf(
  body: unknown, pages: ReadonlyMap<string, unknown>, current: { at: LedgerInputsAt; hubUserOf: HubUserOf } | null,
): WbLedgerMonth | null {
  const month = monthBody.safeParse(body);
  if (!month.success) return null;
  const people: WbLedgerMonth["people"] = [];
  for (const { slug, days, accruedMicros, paidMicros } of month.data.people) {
    const page = pages.has(slug) ? paidBody.safeParse(pages.get(slug)) : null;
    if (page?.success === false) return null;
    const payouts = (page?.data.payouts ?? []).map(({ date, amountMicros }) => ({ date, amountMicros }));
    if (sumOf(days) !== accruedMicros || sumOf(payouts) !== paidMicros) return null;
    if (days.length > 0 || payouts.length > 0) people.push({ slug, days, payouts });
  }
  if (current === null) return { people, now: null };
  const today = currentBody.safeParse(body);
  if (!today.success) return null;
  const now: WbLedgerNow = {
    ...ledgerSwitchesOf(today.data), ...current.at,
    people: today.data.people.map((person) => ledgerPersonNowOf(person, current.hubUserOf)),
  };
  return { people, now };
}

/**
 * A person's own months out of every page of theirs the mirror has, by month; `null` in place of one Hub does not know the
 * shape of. The pages hold more than a person sees of themselves: models, documents, memos and posts stay behind.
 */
export function ownPayMonthsOf(pages: ReadonlyMap<string, unknown>, current: string, debtsRebuiltAt: string | null): Map<string, WbOwnPayMonth | null> {
  const read = new Map([...pages].map(([month, page]) => [month, ownBody.safeParse(page)]));
  const known = new Map([...read].flatMap(([month, page]) => (page.success ? [[month, page.data] as const] : [])));
  return new Map([...read.keys()].map((month) => {
    const page = known.get(month);
    if (page === undefined) return [month, null];
    const own: WbOwnPayMonth = {
      days: byDate(page.days),
      potPay: page.potPay ?? null,
      payouts: page.payouts.map(({ date, amountMicros }) => ({ date, amountMicros })),
      now: null,
    };
    if (month !== current) return [month, own];
    const now = ownNowBody.safeParse(pages.get(month));
    // A deduction still open is on every page: one that cannot be read may hold another.
    if (!now.success || known.size < read.size) return [month, null];
    const { lastPayout, ...rest } = now.data;
    return [month, {
      ...own,
      now: {
        ...rest, lastPayout: lastPayout === null ? null : { date: lastPayout.date, amountMicros: lastPayout.amountMicros },
        debtsRebuiltAt, deductions: deductionsOf(known),
      },
    }];
  }));
}

function byDate(days: z.output<typeof ownBody>["days"]): WbOwnPayMonth["days"] {
  const dates = new Map<string, WbOwnPayMonth["days"][number]>();
  for (const { date, amountMicros, paidMicros, unpaidMicros } of days) {
    const sum = dates.get(date) ?? { date, amountMicros: 0, paidMicros: 0, unpaidMicros: 0 };
    dates.set(date, { date, amountMicros: sum.amountMicros + amountMicros, paidMicros: sum.paidMicros + paidMicros, unpaidMicros: sum.unpaidMicros + unpaidMicros });
  }
  return [...dates.values()];
}

/**
 * Every deduction of the pages once, in the ledger's order: by the report's day, the newest first, those of one day as they
 * stand on its month's page. A page has what is dated in its month, and what is open whenever it was: one met on the page of
 * a month it has nothing to do with is open, whatever its state says.
 */
function deductionsOf(pages: ReadonlyMap<string, z.output<typeof ownBody>>): WbOwnDeduction[] {
  const found = new Map<string, { deduction: WbOwnDeduction; place: number }>();
  for (const [month, page] of pages) {
    page.deductions.forEach(({ pageLabel: _page, settledBy: _documents, ...one }, place) => {
      const key = `${one.kind}:${one.eventId}`;
      const home = one.reportDate.startsWith(month);
      const known = found.get(key);
      const open = known?.deduction.open === true || one.state === "open" || !(home || one.date.startsWith(month));
      found.set(key, { deduction: { ...one, open }, place: known === undefined || home ? place : known.place });
    });
  }
  return [...found.values()]
    .sort((left, right) => (left.deduction.reportDate === right.deduction.reportDate ? left.place - right.place : left.deduction.reportDate < right.deduction.reportDate ? 1 : -1))
    .map((one) => one.deduction);
}
