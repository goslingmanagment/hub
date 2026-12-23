import { createHash } from "node:crypto";

import type { WbLedgerBody, WbLedgerFeed, WbLedgerPlace } from "@agency_hub_core/db";
import { moscowDayOfMs, sanitizePostgresTextDeep, wbCanonicalJson } from "@agency_hub_core/shared";
import { z } from "zod";

import type { AppContext } from "../bootstrap.ts";
import { ServiceUnavailableError } from "../services/errors.ts";
import { monthDays } from "../services/ledger-month.ts";
import { ledgerChecked, list } from "../services/ledger-payouts.ts";

/**
 * What the mirror keeps of the ledger, and by which doors it is read. The scopes of a feed never overlap, so the answer
 * for any period a screen shows is put together from them, and a change is written (and marked) where it happened:
 *
 *   payouts       `2026-11`   the month's days and payouts of everybody; the current month's also holds what is true
 *                             now: names, balances, «к выплате», the unpaid days, the pending changes
 *   person        `<code>/2026-11`  the same of one person's page, with how each day is paid
 *   reports, report_days, report_posts   `2026-11-28`   what the door answers for that day; a day without rows has no body
 *   questions     ``   the open questions
 *   pots          ``   the ledger's old pots
 *
 * A past month keeps the fields of the month alone: a balance moves with every sale and would rewrite them all, and what
 * is true now is in the current month's body. No body holds when it was read (`generatedAt`, `checks`): that is the
 * mirror's own state (`wb_ledger_state`), one for all. A sum of a period is the sum of its days (accrued) and of its
 * payouts by their date (paid), as the ledger counts it. One overlap: an open deduction is on the person's page of every
 * month (`eventId` and `kind` name it).
 */

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const payoutsShape = z.looseObject({
  from: DAY, to: DAY, accrualFrom: DAY, checks: z.looseObject({}), people: list(z.looseObject({ slug: z.string().min(1) })),
});
const personShape = z.looseObject({ person: z.string(), from: DAY, to: DAY });
const questionsShape = z.looseObject({ questions: list(z.looseObject({})) });
const potsShape = z.looseObject({ pots: list(z.looseObject({})) });

const MONTH_OF_PAYOUTS = ["slug", "days", "accruedMicros", "paidMicros"];
const MONTH_OF_PERSON = ["ok", "person", "from", "to", "days", "potPay", "adjustments", "deductions", "payouts", "accruedMicros", "paidMicros"];

/** The three doors of the shift reports: each answers a list, and a row is of one day. */
const REPORT_DOORS: readonly { feed: WbLedgerFeed; path: string; params: Record<string, string>; key: string; dayOf(row: ReportRow): string | undefined }[] = [
  { feed: "reports", path: "/v1/reports", params: {}, key: "reports", dayOf: (row) => row.report_date ?? undefined },
  { feed: "report_days", path: "/v1/report-days", params: {}, key: "days", dayOf: (row) => row.report_date ?? undefined },
  // The unparsed posts alone, as «Выплаты» shows them; one without a day of its own is of the day it was posted.
  { feed: "report_posts", path: "/v1/report-posts", params: { flagged: "1" }, key: "posts", dayOf: (row) => row.report_date ?? row.posted_at?.slice(0, 10) },
];
const reportRow = z.looseObject({ report_date: DAY.nullish(), posted_at: z.string().nullish() });
type ReportRow = z.output<typeof reportRow>;

/** The door takes at most 62 days: two months of the calendar always fit. */
const REPORT_MONTHS = 2;
/** However far back the ledger accrues by days: a mistaken setting there does not send the mirror through the centuries. */
const MONTHS_MAX = 36;

/** One GET of the ledger: its JSON, or undefined for a status in `absentOn`; throws when it does not answer. */
export type LedgerRead = (path: string, params: Record<string, string>, absentOn?: readonly number[]) => Promise<unknown>;

export interface LedgerCollectAsk {
  now: Date;
  /** Everything, or only what a commit in the ledger moves: the last two months, and the older ones of the people it moved. */
  whole: boolean;
  /** `people` of the last collect that was kept. */
  people: ReadonlyMap<string, string>;
}

export interface LedgerCollected {
  /** By `placeKey`. */
  bodies: Map<string, WbLedgerBody>;
  /** Whether this collect would have brought the body: what is kept under such a place and was not brought is gone. */
  covers(place: WbLedgerPlace): boolean;
  /** Each person's rows in the list of the last two months, as one hash. */
  people: Map<string, string>;
  /** The current month it was read in. */
  month: string;
  filledFrom: string;
  recentFrom: string;
  checks: unknown;
}

export const placeKey = (place: WbLedgerPlace) => `${place.feed}:${place.scope}`;

const hashOf = (value: unknown) => createHash("sha256").update(wbCanonicalJson(value)).digest().subarray(0, 16);

export async function collectLedger(logger: AppContext["logger"] | undefined, read: LedgerRead, ask: LedgerCollectAsk): Promise<LedgerCollected> {
  const current = moscowDayOfMs(ask.now.getTime()).slice(0, 7);
  const previous = monthBefore(current);
  const recentFrom = monthDays(previous).from;
  const bodies = new Map<string, WbLedgerBody>();
  const keep = (feed: WbLedgerFeed, scope: string, answer: unknown) => {
    const body = sanitizePostgresTextDeep(answer);
    bodies.set(placeKey({ feed, scope }), { feed, scope, body, hash: hashOf(body) });
  };
  const checked = <T extends z.ZodTypeAny>(shape: T, body: unknown, path: string) =>
    ledgerChecked(logger, shape, body, path, "The mirror of the ledger: unexpected answer");
  const payoutsOf = async (month: string) => {
    const answer = checked(payoutsShape, await read("/v1/payouts", monthDays(month)), "/v1/payouts");
    const { generatedAt: _read, checks: _checks, ...rest } = answer;
    keep("payouts", month, month === current ? rest : { from: rest.from, to: rest.to, people: rest.people.map((person) => pick(person, MONTH_OF_PAYOUTS)) });
    return answer;
  };
  const personOf = async (slug: string, month: string) => {
    const body = await read("/v1/payouts/person", { person: slug, ...monthDays(month) }, [404]);
    if (body === undefined) return;
    const answer = checked(personShape, body, "/v1/payouts/person");
    if (answer.person !== slug) throw new ServiceUnavailableError("The ledger's GET /v1/payouts/person answered of another person");
    const { generatedAt: _read, checks: _checks, ...rest } = answer;
    keep("person", `${slug}/${month}`, month === current ? rest : pick(rest, MONTH_OF_PERSON));
  };
  const reportsOf = async (door: (typeof REPORT_DOORS)[number], from: string, to: string) => {
    const shape = z.looseObject({ [door.key]: list(reportRow) });
    const answer = checked(shape, await read(door.path, { ...door.params, from, to }), door.path);
    const days = new Map<string, ReportRow[]>();
    for (const row of answer[door.key] as ReportRow[]) {
      const day = door.dayOf(row) ?? "";
      if (day < from || day > to) throw new ServiceUnavailableError(`The ledger's GET ${door.path} answered of a day outside the window`);
      days.set(day, [...(days.get(day) ?? []), row]);
    }
    for (const [day, rows] of days) keep(door.feed, day, { ...answer, from: day, to: day, [door.key]: rows });
  };

  const [now, before] = await Promise.all([payoutsOf(current), payoutsOf(previous)]);
  const people = peopleOf(before.people, now.people);
  const accrued = now.accrualFrom.slice(0, 7);
  const months = monthsBetween(accrued < previous ? accrued : previous, current);
  const moved = [...people].flatMap(([slug, rows]) => (ask.whole || ask.people.get(slug) !== rows ? [slug] : []));
  const older = ask.whole || moved.length > 0 ? months.slice(0, -2) : [];
  const windows = ask.whole ? chunks(months, REPORT_MONTHS) : [[previous, current]];
  await Promise.all([
    ...older.map(payoutsOf),
    ...moved.flatMap((slug) => months.map((month) => personOf(slug, month))),
    ...REPORT_DOORS.flatMap((door) => windows.map((part) => reportsOf(door, monthDays(part[0]!).from, monthDays(part.at(-1)!).to))),
    read("/v1/questions", { open: "1" }).then((body) => keep("questions", "", checked(questionsShape, body, "/v1/questions"))),
    ...(ask.whole ? [read("/v1/pots", {}).then((body) => keep("pots", "", checked(potsShape, body, "/v1/pots")))] : []),
  ]);

  const movedNow = new Set(moved);
  const covers = ({ feed, scope }: WbLedgerPlace): boolean => {
    if (ask.whole) return true;
    switch (feed) {
      case "payouts": return scope >= previous || older.length > 0;
      case "person": {
        const slug = scope.slice(0, scope.lastIndexOf("/"));
        return !people.has(slug) || movedNow.has(slug);
      }
      case "questions": return true;
      case "pots": return false;
      default: return scope >= recentFrom;
    }
  };
  return { bodies, covers, people, month: current, filledFrom: monthDays(months[0]!).from, recentFrom, checks: now.checks };
}

/** Two collects that brought the same: between them the ledger was exactly this. */
export function sameCollected(left: LedgerCollected, right: LedgerCollected): boolean {
  if (left.bodies.size !== right.bodies.size) return false;
  for (const [key, body] of left.bodies) if (!right.bodies.get(key)?.hash.equals(body.hash)) return false;
  return true;
}

type PayoutsPerson = z.output<typeof payoutsShape>["people"][number];

function peopleOf(before: readonly PayoutsPerson[], now: readonly PayoutsPerson[]): Map<string, string> {
  const past = new Map(before.map((person) => [person.slug, pick(person, MONTH_OF_PAYOUTS)]));
  return new Map(now.map((person) => [person.slug, hashOf(sanitizePostgresTextDeep([past.get(person.slug) ?? null, person])).toString("hex")]));
}

const pick = (from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.flatMap((key) => (from[key] === undefined ? [] : [[key, from[key]]])));

function monthBefore(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number - 2, 1)).toISOString().slice(0, 7);
}

/** Both included, in order. */
function monthsBetween(first: string, last: string): string[] {
  const months: string[] = [];
  for (let month = last; month >= first && months.length < MONTHS_MAX; month = monthBefore(month)) months.unshift(month);
  return months;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let from = 0; from < items.length; from += size) parts.push(items.slice(from, from + size));
  return parts;
}
