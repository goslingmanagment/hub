import {
  CHATTER_SHIFTS_MAX_WINDOW_DAYS,
  type ClientActivityBody,
  type ClientActivityResponse,
  type TeamShiftsQuery,
} from "@agency_hub_core/contracts";
import {
  findPageSummaryByLabel,
  isTransactionHandle,
  listReportedShiftWindows,
  recordChatterActivityBeat,
  type Database,
  type ReportedShiftWindow,
  type ShiftSale,
} from "@agency_hub_core/db";
import {
  dayOfShift, dayOfWork, middleOfWork, moscowDayOfMs as moscowDayOf, netOf, teamShiftOf, teamShiftsWindowOf, workHoldsSale, workHoldsShiftSale, workOnPages,
  type ComputedWork, type PersonPiece,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, requireApiKeyUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { activityByLogin, breakEndsStretch, readWorkAround, workOfMinutes, type LoginActivity, type PageMinutes, type SentMinute, type WorkAround } from "./chatter-work.ts";
import { lastWriterQuery, plainReads, type Activity, type AnswerReads } from "./one-answer.ts";
import { registryScheduleSpans, type ScheduleSpan } from "./schedule-slots.ts";
import { runReads } from "./together.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";

/**
 * A chatter's shifts, for the whole of Hub: the console's «Смены» and «Числа»,
 * the cabinet's statistics and shift report, the morning block, the AI spend.
 * From the chat extension's activity and the messages the person sent.
 *
 * THE BEAT (`clientActivity`). A device token's: the extension's background
 * names the pages it has open and how long ago the person was last active on
 * each. A page that is not the caller's is skipped, never an error: an
 * assignment taken away must not wedge the beat. The hub's clock dates the
 * beat; the client only says how long ago, so its clock never matters.
 *
 * THE WORK. What a stretch, a shift and a look-in are is chatter-work.ts (`workOfMinutes`), what a piece is at a moment
 * and on some pages @agency_hub_core/shared wb/work.ts. Here everyone's work is read, whole or cut to pages, with the
 * sales it holds.
 *
 * Database only: nothing here asks a platform or queues work.
 */

export { breakEndsStretch, middleOfWork, readWorkAround, teamShiftOf, workOfMinutes, workOnPages };
export type { ComputedWork, PageMinutes, SentMinute, WorkAround };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// Older clients may report up to a day of idle time. Only recent input can mark a past minute active.
export const CLIENT_ACTIVITY_INPUT_MAX_IDLE_MS = 5 * 60_000;

export function activityInputAt(idleMs: number | null, now: Date): Date | null {
  if (idleMs === null || idleMs < 0 || idleMs > CLIENT_ACTIVITY_INPUT_MAX_IDLE_MS) return null;
  return new Date(now.getTime() - idleMs);
}

export async function recordClientActivity(
  app: AppContext,
  principal: HumanAuthPrincipal,
  body: ClientActivityBody,
): Promise<ClientActivityResponse> {
  // A cookie session → 403: the beat is a client's.
  requireApiKeyUser(principal);
  const now = new Date();
  const pages: Array<{ pageId: number; inputAt: Date | null }> = [];
  for (const entry of body.pages) {
    const page = await findPageSummaryByLabel(app.db, entry.pageLabel);
    if (!page || !canAccessPage(principal, page.id) || pages.some((known) => known.pageId === page.id)) continue;
    pages.push({ pageId: page.id, inputAt: activityInputAt(entry.idleMs, now) });
  }
  await recordChatterActivityBeat(app.db, {
    userId: principal.user.id,
    instanceId: body.instanceId,
    at: now,
    pages,
    closed: body.closed ?? false,
  });
  return { recorded: pages.length, serverNow: now.toISOString() };
}

/** The Moscow `YYYY-MM-DD` of an instant (Moscow has no DST: UTC+3): shared's `moscowDayOfMs`, under the name its importers use. Pure. */
export { moscowDayOf };

export { dayOfShift, dayOfWork, netOf, workHoldsSale, workHoldsShiftSale };

/** How far back a message to a fan says who sold to them: as the facts of a sale in the shift report. */
export const SALE_LAST_WRITER_HOURS = 48;

/**
 * The sales a piece of work of `userId` holds, oldest first: a shift's by
 * `workHoldsSale`; a visit's, of those, only the ones to a fan the person was
 * the last to write to. `pageIds` — the page ids by label.
 */
export async function salesHeldBy(
  reads: Pick<AnswerReads, "shiftSales" | "lastWriters">,
  input: { userId: number; work: ComputedWork; pageIds: ReadonlyMap<string, number> },
): Promise<ShiftSale[]> {
  const { work } = input;
  const pageIds = [...work.salesSince.keys()].flatMap((label) => input.pageIds.get(label) ?? []);
  if (pageIds.length === 0) return [];
  const from = new Date(Math.min(...work.salesSince.values()));
  const held = (await reads.shiftSales({ pageIds, from, to: new Date(work.endedAt) }))
    .filter((sale) => workHoldsShiftSale(work, sale));
  if (work.kind === "shift" || held.length === 0) return held;
  const writers = await reads.lastWriters(held);
  return held.filter((sale) => writers.get(sale.transactionId) === input.userId);
}

export { lastWriterQuery };
export type { PersonPiece };

export interface PersonWork {
  username: string;
  /** The ids of the pages of their minutes, by label. */
  pageIds: Map<string, number>;
  /** Oldest first, on the pages in scope only. */
  work: ComputedWork[];
  /** Authored send minutes across all of the person's pages (reused by shift pause policy with zero extra SQL). */
  sent?: readonly SentMinute[];
  /** Their open minutes on every page (`PageMinutes`), for the shift pause policy. */
  open?: ReadonlyArray<Pick<PageMinutes, "minutes">>;
}

interface PeopleWorkQuery {
  from: Date; to: Date; now: Date; pages: "all" | readonly number[]; userId?: number;
}

/** `inTurn` — no two reads at once; `reads` — an answer's own (one-answer.ts), of the same `db`. */
interface PeopleWorkOptions {
  inTurn?: boolean;
  reads?: AnswerReads | undefined;
}

/**
 * Everyone's work in [from, to) (or one person's): computed from all their
 * minutes and messages whatever the pages asked, then cut to `pages`: a lead's
 * view of a page does not make a shift of the page's share of one. The owner's
 * logins' work holds no sale (`listOwnerLoginIds`).
 */
export async function readPeopleWork(
  db: Database,
  input: PeopleWorkQuery,
  options?: PeopleWorkOptions,
): Promise<Map<number, PersonWork>> {
  const { userIds, workWith, reads } = await loadPeopleWork(db, input, options);
  return workWith(await reads.reportedShifts({ userIds, from: input.from, to: input.to }));
}

/**
 * The shift sync loads the expensive activity and schedule reads ahead of its transaction. The reports are read
 * in the settlements' turn, so a hand-in just committed while loading the minutes cannot lose its shift.
 */
export async function preparePeopleWork(
  db: Database,
  input: PeopleWorkQuery,
  options?: Pick<PeopleWorkOptions, "inTurn">,
): Promise<(reader: Database) => Promise<Map<number, PersonWork>>> {
  const { userIds, workWith } = await loadPeopleWork(db, input, options);
  return async (reader) => workWith(await listReportedShiftWindows(reader, { userIds, from: input.from, to: input.to }));
}

/** Everything of everyone's work but the handed-in shifts of `userIds`, which `workWith` takes. */
async function loadPeopleWork(db: Database, input: PeopleWorkQuery, options: PeopleWorkOptions = {}) {
  const inTurn = options.inTurn === true || isTransactionHandle(db);
  const reads = options.reads ?? plainReads(db, inTurn);
  const loaded = await loadPeopleActivity(db, input, reads, inTurn);
  const scope = input.pages === "all" ? null : new Set(input.pages);
  const { people } = loaded;
  const labels = scope === null ? new Set<string>() : labelsIn(people.values(), scope);
  const workWith = (reports: ReadonlyMap<number, ReportedShiftWindow[]>) => {
    const out = new Map<number, PersonWork>();
    for (const [userId, known] of people) {
      const all = workOfMinutes(known.pages, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId));
      const entry = personWorkOf(known, scope === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), loaded.owners.has(userId));
      if (entry !== null) out.set(userId, entry);
    }
    return out;
  };
  return { userIds: [...people.keys()], workWith, reads };
}

/**
 * Everyone's whole work of a read — every page, not cut to any pages, the owner's sales not taken out — and what its
 * views are cut with (`cutWholeWork`).
 */
interface WholeWork {
  /** By login, in ascending order (the order of the minutes' read). */
  people: Map<number, KnownPerson>;
  /** Each login's pieces, oldest first. */
  whole: Map<number, ComputedWork[]>;
  owners: ReadonlySet<number>;
  /** The labels of the pages of `scope` the read's minutes name; with `userId`, that login's minutes alone. */
  labelsOf(scope: ReadonlySet<number>, userId?: number): Set<string>;
}

/**
 * Everyone's whole work in [from, to) (of `userIds` only, when given) from the minutes and messages: each login's
 * `workOfMinutes` over everything they did.
 */
async function readWholeWork(
  db: Database,
  input: { from: Date; to: Date; now: Date; userIds?: readonly number[] | undefined },
): Promise<WholeWork> {
  const inTurn = isTransactionHandle(db);
  const loaded = await loadPeopleActivity(db, input, plainReads(db, inTurn), inTurn);
  const { people } = loaded;
  const reports = await listReportedShiftWindows(db, { userIds: [...people.keys()], from: input.from, to: input.to });
  const whole = new Map<number, ComputedWork[]>();
  for (const [userId, known] of people) {
    whole.set(userId, workOfMinutes(known.pages, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId)));
  }
  return {
    people,
    whole,
    owners: loaded.owners,
    labelsOf: (scope, userId) => labelsIn(userId === undefined ? people.values() : [people.get(userId) ?? { pages: [] }], scope),
  };
}

/**
 * A view of the whole work: each login's pieces cut to `labels` (`workOnPages`; null — uncut), then the owner's logins'
 * sales taken out (`personWorkOf`, as `preparePeopleWork` does). Pure.
 */
function cutWholeWork(whole: WholeWork, labels: ReadonlySet<string> | null): Map<number, PersonWork> {
  const out = new Map<number, PersonWork>();
  for (const [userId, person] of whole.people) {
    const all = whole.whole.get(userId) ?? [];
    const entry = personWorkOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWork`'s view of a whole read: its pages. */
function peopleWorkOfWhole(whole: WholeWork, pages: "all" | readonly number[]): Map<number, PersonWork> {
  return cutWholeWork(whole, pages === "all" ? null : whole.labelsOf(new Set(pages)));
}

/**
 * `readPeopleWork`'s view of some logins of a whole read, each asked alone (`userId`), in the order of `userIds`: named
 * pages are the ones that login's own minutes name.
 */
function loginsWorkOfWhole(whole: WholeWork, input: { userIds: readonly number[]; pages: "all" | readonly number[] }): Map<number, PersonWork> {
  const out = new Map<number, PersonWork>();
  for (const userId of input.userIds) {
    const person = whole.people.get(userId);
    if (person === undefined) continue;
    const labels = input.pages === "all" ? null : whole.labelsOf(new Set(input.pages), userId);
    const all = whole.whole.get(userId) ?? [];
    const entry = personWorkOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWork` of each of `userIds` alone, from one read of them all, in their order. */
export async function readPeopleWorkOfLogins(
  db: Database,
  input: { from: Date; to: Date; now: Date; pages: "all" | readonly number[]; userIds: readonly number[] },
): Promise<Map<number, PersonWork>> {
  return input.userIds.length === 0 ? new Map() : loginsWorkOfWhole(await readWholeWork(db, input), input);
}

/**
 * Several cuts of everyone's work in [from, to) from ONE read of the minutes and ONE computation of each person's work:
 * `scoped[i]` — cut to `scopes[i]` exactly as `readPeopleWork` with those pages cuts it, and `everyone` — every page (the
 * colleagues of the shifts' numbers). The team window of Workboard «Команда» (team-shift-sales.ts `loadTeamWindow`): the
 * money's pages, the viewer's pages and the colleagues, read once.
 */
export async function readPeopleWorkScopes(
  db: Database,
  input: { from: Date; to: Date; now: Date; scopes: ReadonlyArray<"all" | readonly number[]> },
): Promise<{ scoped: Array<Map<number, PersonWork>>; everyone: Map<number, PersonWork> }> {
  const whole = await readWholeWork(db, input);
  return { scoped: input.scopes.map((pages) => peopleWorkOfWhole(whole, pages)), everyone: cutWholeWork(whole, null) };
}

type KnownPerson = LoginActivity & { username: string };

/** The labels of the pages of `scope` these people's minutes name. Pure. */
function labelsIn(people: Iterable<Pick<LoginActivity, "pages">>, scope: ReadonlySet<number>): Set<string> {
  const labels = new Set<string>();
  for (const { pages } of people) for (const page of pages) if (scope.has(page.pageId)) labels.add(page.pageLabel);
  return labels;
}

/** Everyone's minutes and messages of the window (or one person's, or some logins'), every page, and what decides on them. */
async function loadPeopleActivity(
  db: Database,
  input: { from: Date; to: Date; userId?: number | undefined; userIds?: readonly number[] | undefined },
  reads: AnswerReads,
  inTurn: boolean,
) {
  const [activity, { around, schedule }] = await runReads<[Activity, { around: WorkAround; schedule: Map<number, ScheduleSpan[]> }]>(inTurn, [
    () => reads.activity(input),
    async () => {
      const around = await reads.workAround();
      // The people's schedule around the window: a break inside a person's own slot is a pause of the shift.
      return { around, schedule: await registryScheduleSpans(db, { from: new Date(input.from.getTime() - DAY_MS), to: new Date(input.to.getTime() + DAY_MS) }, around.schedule) };
    },
  ]);
  // Whoever has no minute in the window is not in it.
  const people = new Map([...activityByLogin(activity, around.labels)].flatMap(([userId, known]): Array<[number, KnownPerson]> =>
    (known.pages.length === 0 ? [] : [[userId, { ...known, username: around.usernames.get(userId) ?? "" }]])));
  return { people, owners: around.owners, schedule };
}

/** A login's entry of a read, its pieces already cut to the read's pages; null — none left. Pure. */
function personWorkOf(known: KnownPerson, cut: ComputedWork[], owner: boolean): PersonWork | null {
  // The owner is not a chatter: their work stays work, but holds no sale (owner, 2026-11-12).
  const work = owner ? cut.map((one) => ({ ...one, salesSince: new Map<string, number>() })) : cut;
  if (work.length === 0) return null;
  return {
    username: known.username,
    pageIds: new Map(known.pages.map((page) => [page.pageLabel, page.pageId])),
    work,
    sent: known.sent,
    open: known.pages,
  };
}

/** The window of a read: [from, to), at most CHATTER_SHIFTS_MAX_WINDOW_DAYS. Pure. */
export function teamShiftsWindow(query: Pick<TeamShiftsQuery, "from" | "to">, now: Date): { from: Date; to: Date } {
  const { from, to } = teamShiftsWindowOf(query, now);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    throw new BadRequestError("`from` must be before `to`");
  }
  if (to.getTime() - from.getTime() > CHATTER_SHIFTS_MAX_WINDOW_DAYS * 24 * 60 * MINUTE_MS) {
    throw new BadRequestError(`The window is at most ${CHATTER_SHIFTS_MAX_WINDOW_DAYS} days`);
  }
  return { from, to };
}

/** The pages a read is about: the viewer's, or the one asked (404 / 403 as every team read). */
export async function teamReadPages(
  app: AppContext,
  principal: AuthPrincipal,
  input: { pageLabel: string | undefined; pageScope: readonly number[] | undefined },
): Promise<"all" | readonly number[]> {
  if (input.pageLabel === undefined) return input.pageScope ?? "all";
  const page = await findPageSummaryByLabel(app.db, input.pageLabel);
  if (!page) throw new NotFoundError(`Page "${input.pageLabel}" was not found`);
  // A team read names a page of the viewer's cut (`teamPagesFor`: their teams' pages and their own); the owner's cut is
  // «every page», decided as before.
  const allowed = input.pageScope === undefined ? canAccessPage(principal, page.id) : input.pageScope.includes(page.id);
  if (!allowed) throw new ForbiddenError("Page access denied");
  return [page.id];
}
