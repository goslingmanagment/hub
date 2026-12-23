import {
  CHATTER_SHIFTS_MAX_WINDOW_DAYS,
  type ClientActivityBody,
  type ClientActivityResponse,
  type TeamShift,
  type TeamShiftsQuery,
  type TeamShiftsResponse,
} from "@agency_hub_core/contracts";
import {
  countAuthoredSendsByMinute,
  findPageSummaryByLabel,
  isTransactionHandle,
  listChatterActivityMinutes,
  listReportedShiftWindows,
  listSaleLastWriters,
  listShiftSales,
  recordChatterActivityBeat,
  type ChatterActivityMinuteRow,
  type Database,
  type ShiftSale,
} from "@agency_hub_core/db";
import { middleOfWork, moscowDayOfMs as moscowDayOf, teamShiftOf, teamShiftsWindowOf, workOnPages, type ComputedWork } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, requireApiKeyUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { breakEndsStretch, readWorkAround, workOfMinutes, type ActivityMinute, type SentMinute, type WorkAround } from "./chatter-work.ts";
import { registryScheduleSpans, type ScheduleSpan } from "./schedule-slots.ts";
import { requireTeamReader } from "./teams.ts";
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
export type { ActivityMinute, ComputedWork, SentMinute, WorkAround };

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

/** The Moscow day a piece of work belongs to. Pure. */
export function dayOfWork(work: { startedAt: number; endedAt: number }): string {
  return moscowDayOf(middleOfWork(work));
}

const HOUR_MS = 3_600_000;

/**
 * The Moscow day a person's shift is counted on, on every screen: the day holding most of it (`dayOfWork`); the
 * person's first shift Hub has, begun within an hour of the first minute Hub heard of them (`firstActivityAt`), by its
 * start — it began before Hub heard of them, so most of what Hub saw says nothing of its day. Pure.
 */
export function dayOfShift(work: { startedAt: number; endedAt: number }, firstActivityAt: number | null | undefined): string {
  return firstActivityAt !== null && firstActivityAt !== undefined && work.startedAt - firstActivityAt < HOUR_MS
    ? moscowDayOf(work.startedAt)
    : dayOfWork(work);
}

/** Whether a sale is in this piece of work's money. Pure. */
export function workHoldsSale(work: Pick<ComputedWork, "salesSince" | "endedAt">, sale: { pageLabel: string; at: number }): boolean {
  const since = work.salesSince.get(sale.pageLabel);
  return since !== undefined && sale.at >= since && sale.at < work.endedAt;
}

/** Whether a sale is in this piece of work's money: `workHoldsSale` on the sale's page and time. Pure. */
export const workHoldsShiftSale = (work: ComputedWork, sale: ShiftSale) => workHoldsSale(work, { pageLabel: sale.pageLabel, at: sale.occurredAt.getTime() });

/** The sales' net, mills. Pure. */
export const netOf = (sales: readonly ShiftSale[]) => sales.reduce((sum, sale) => sum + sale.netMills, 0);

/** How far back a message to a fan says who sold to them: as the facts of a sale in the shift report. */
export const SALE_LAST_WRITER_HOURS = 48;

/**
 * The sales a piece of work of `userId` holds, oldest first: a shift's by
 * `workHoldsSale`; a visit's, of those, only the ones to a fan the person was
 * the last to write to. `pageIds` — the page ids by label.
 */
export async function salesHeldBy(
  db: Database,
  input: { userId: number; work: ComputedWork; pageIds: ReadonlyMap<string, number> },
): Promise<ShiftSale[]> {
  const { work } = input;
  const pageIds = [...work.salesSince.keys()].flatMap((label) => input.pageIds.get(label) ?? []);
  if (pageIds.length === 0) return [];
  const from = new Date(Math.min(...work.salesSince.values()));
  const held = (await listShiftSales(db, { pageIds, from, to: new Date(work.endedAt) }))
    .filter((sale) => workHoldsShiftSale(work, sale));
  if (work.kind === "shift" || held.length === 0) return held;
  const writers = await listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(held) });
  return held.filter((sale) => writers.get(sale.transactionId) === input.userId);
}

/** The sales with a fan, as `listSaleLastWriters` asks for them. Pure. */
export function lastWriterQuery(sales: readonly ShiftSale[]): Array<{ transactionId: number; pageId: number; fanRef: string; at: Date }> {
  return sales.flatMap((sale) => (sale.fanRef === null ? [] : [{ transactionId: sale.transactionId, pageId: sale.pageId, fanRef: sale.fanRef, at: sale.occurredAt }]));
}

/** One person's piece of work, with whose it is. */
export interface PersonPiece {
  userId: number;
  username: string;
  work: ComputedWork;
}

export interface PersonWork {
  username: string;
  /** The ids of the pages of their minutes, by label. */
  pageIds: Map<string, number>;
  /** Oldest first, on the pages in scope only. */
  work: ComputedWork[];
  /** Authored send minutes across all of the person's pages (reused by shift pause policy with zero extra SQL). */
  sent?: readonly SentMinute[];
  /** Minutes with a click (input) across all of the person's pages, for the shift pause policy. */
  inputMinutes?: readonly number[];
}

export interface PeopleWorkQuery {
  from: Date; to: Date; now: Date; pages: "all" | readonly number[]; userId?: number;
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
  options?: { inTurn?: boolean },
): Promise<Map<number, PersonWork>> {
  const compute = await preparePeopleWork(db, input, options);
  return compute(db);
}

/**
 * The shift sync loads the expensive activity and schedule reads ahead of its transaction. The reports are read
 * in the settlements' turn, so a hand-in just committed while loading the minutes cannot lose its shift.
 */
export async function preparePeopleWork(
  db: Database,
  input: PeopleWorkQuery,
  options?: { inTurn?: boolean },
): Promise<(reader: Database) => Promise<Map<number, PersonWork>>> {
  const loaded = await loadPeopleActivity(db, input, options?.inTurn === true || isTransactionHandle(db));
  const scope = input.pages === "all" ? null : new Set(input.pages);
  const { people, labels } = peopleOfMinutes(loaded.minutes, loaded.sends, scope);

  return async (reader) => {
    const reports = await listReportedShiftWindows(reader, { userIds: [...people.keys()], from: input.from, to: input.to });
    const out = new Map<number, PersonWork>();
    for (const [userId, known] of people) {
      const all = workOfMinutes(known.minutes, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId));
      const entry = personWorkOf(known, scope === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), loaded.owners.has(userId));
      if (entry !== null) out.set(userId, entry);
    }
    return out;
  };
}

/**
 * Everyone's whole work of a read — every page, not cut to any pages, the owner's sales not taken out — and what its
 * views are cut with. Read live from the minutes (`readWholeWork`) or, for the team's long reads, from the shift
 * book with the live count where the book is not sure (shift-book.ts): the views (`cutWholeWork`) are the same.
 */
export interface WholeWork {
  /** By login, in ascending order (the order of the minutes' read). */
  people: Map<number, WorkPerson>;
  /** Each login's pieces, oldest first. */
  whole: Map<number, ComputedWork[]>;
  owners: ReadonlySet<number>;
  /** The labels of the pages of `scope` the read's minutes name (`peopleOfMinutes`); with `userId`, that login's minutes alone. */
  labelsOf(scope: ReadonlySet<number>, userId?: number): Promise<Set<string>>;
}

/** A login of a read: its name, the pages of its minutes, and (read live) its sends and active minutes. */
export interface WorkPerson {
  username: string;
  pageIds: Map<string, number>;
  sent?: readonly SentMinute[] | undefined;
  inputMinutes?: readonly number[] | undefined;
}

/**
 * Everyone's whole work in [from, to) (of `userIds` only, when given) from the minutes and messages: each login's
 * `workOfMinutes` over everything they did.
 */
export async function readWholeWork(
  db: Database,
  input: { from: Date; to: Date; now: Date; userIds?: readonly number[] | undefined },
  /** Read already, for several windows (the shift book's live reads). */
  around?: WorkAround,
): Promise<WholeWork> {
  const loaded = await loadPeopleActivity(db, input, isTransactionHandle(db), around);
  const { people } = peopleOfMinutes(loaded.minutes, loaded.sends, null);
  const reports = await listReportedShiftWindows(db, { userIds: [...people.keys()], from: input.from, to: input.to });
  const whole = new Map<number, ComputedWork[]>();
  const persons = new Map<number, WorkPerson>();
  for (const [userId, known] of people) {
    whole.set(userId, workOfMinutes(known.minutes, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId)));
    persons.set(userId, workPersonOf(known));
  }
  return {
    people: persons,
    whole,
    owners: loaded.owners,
    labelsOf: async (scope, userId) => {
      const labels = new Set<string>();
      for (const minute of loaded.minutes) {
        if (scope.has(minute.pageId) && (userId === undefined || minute.userId === userId)) labels.add(minute.pageLabel);
      }
      return labels;
    },
  };
}

/**
 * A view of the whole work: each login's pieces cut to `labels` (`workOnPages`; null — uncut), then the owner's logins'
 * sales taken out (`personWorkOf`, as `preparePeopleWork` does). Pure.
 */
export function cutWholeWork(whole: WholeWork, labels: ReadonlySet<string> | null): Map<number, PersonWork> {
  const out = new Map<number, PersonWork>();
  for (const [userId, person] of whole.people) {
    const all = whole.whole.get(userId) ?? [];
    const entry = entryOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWork`'s view of a whole read: its pages. */
export async function peopleWorkOfWhole(whole: WholeWork, pages: "all" | readonly number[]): Promise<Map<number, PersonWork>> {
  return cutWholeWork(whole, pages === "all" ? null : await whole.labelsOf(new Set(pages)));
}

/**
 * `readPeopleWork`'s view of some logins of a whole read, each asked alone (`userId`), in the order of `userIds`: named
 * pages are the ones that login's own minutes name.
 */
export async function loginsWorkOfWhole(whole: WholeWork, input: { userIds: readonly number[]; pages: "all" | readonly number[] }): Promise<Map<number, PersonWork>> {
  const out = new Map<number, PersonWork>();
  for (const userId of input.userIds) {
    const person = whole.people.get(userId);
    if (person === undefined) continue;
    const labels = input.pages === "all" ? null : await whole.labelsOf(new Set(input.pages), userId);
    const all = whole.whole.get(userId) ?? [];
    const entry = entryOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWorkViews`' views of a whole read. */
export async function viewsOfWhole(
  whole: WholeWork,
  scope: "all" | readonly number[],
): Promise<{ everyone: Map<number, PersonWork>; scoped: Map<number, PersonWork> }> {
  return { everyone: cutWholeWork(whole, null), scoped: await peopleWorkOfWhole(whole, scope) };
}

/** `readPeopleWorkScopes`' views of a whole read. */
export async function scopesOfWhole(
  whole: WholeWork,
  scopes: ReadonlyArray<"all" | readonly number[]>,
): Promise<{ scoped: Array<Map<number, PersonWork>>; everyone: Map<number, PersonWork> }> {
  return { scoped: await Promise.all(scopes.map((pages) => peopleWorkOfWhole(whole, pages))), everyone: cutWholeWork(whole, null) };
}

/**
 * Two views of everyone's work in [from, to) from ONE read of the minutes and ONE computation of each person's work:
 * `scoped` — cut to `scope` as `readPeopleWork` with those pages cuts it, and `everyone` — every page (their colleagues:
 * `teamShiftJobs`). A piece is cut to the pages (`workOnPages`) before the owner's logins' sales are taken from it, as
 * `preparePeopleWork` does.
 */
export async function readPeopleWorkViews(
  db: Database,
  input: { from: Date; to: Date; now: Date; scope: "all" | readonly number[] },
): Promise<{ everyone: Map<number, PersonWork>; scoped: Map<number, PersonWork> }> {
  return viewsOfWhole(await readWholeWork(db, input), input.scope);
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
  return scopesOfWhole(await readWholeWork(db, input), input.scopes);
}

interface KnownPerson {
  username: string;
  pageIds: Map<string, number>;
  minutes: ActivityMinute[];
  sent: SentMinute[];
}

/** Everyone's minutes and messages of the window (or one person's, or some logins'), every page, and what decides on them. */
async function loadPeopleActivity(
  db: Database,
  input: { from: Date; to: Date; userId?: number | undefined; userIds?: readonly number[] | undefined },
  inTurn: boolean,
  known?: WorkAround,
) {
  const around = known ?? await readWorkAround(db, inTurn);
  const read = {
    from: input.from, to: input.to, pages: "all" as const,
    ...(input.userId === undefined ? {} : { userId: input.userId }), ...(input.userIds === undefined ? {} : { userIds: input.userIds }),
  };
  const [minutes, sends, schedule] = await runReads<[
    ChatterActivityMinuteRow[], Awaited<ReturnType<typeof countAuthoredSendsByMinute>>, Map<number, ScheduleSpan[]>,
  ]>(inTurn, [
    () => listChatterActivityMinutes(db, read, around),
    () => countAuthoredSendsByMinute(db, read, around),
    // The people's schedule around the window: a break inside a person's own slot is a pause of the shift.
    () => registryScheduleSpans(db, { from: new Date(input.from.getTime() - DAY_MS), to: new Date(input.to.getTime() + DAY_MS) }, around.schedule),
  ]);
  return { minutes, sends, owners: around.owners, schedule };
}

/** The minutes and messages by person; `labels` — the labels of the pages of `scope` they name. Pure. */
function peopleOfMinutes(
  minutes: readonly ChatterActivityMinuteRow[],
  sends: ReadonlyArray<{ userId: number; pageLabel: string; minute: Date; sends: number }>,
  scope: ReadonlySet<number> | null,
): { people: Map<number, KnownPerson>; labels: Set<string> } {
  const labels = new Set<string>();
  const people = new Map<number, KnownPerson>();
  for (const minute of minutes) {
    const known = people.get(minute.userId) ?? { username: minute.username, pageIds: new Map<string, number>(), minutes: [], sent: [] };
    known.pageIds.set(minute.pageLabel, minute.pageId);
    known.minutes.push({ at: minute.minute.getTime(), pageLabel: minute.pageLabel, input: minute.input });
    people.set(minute.userId, known);
    if (scope?.has(minute.pageId)) labels.add(minute.pageLabel);
  }
  for (const send of sends) people.get(send.userId)?.sent.push({ at: send.minute.getTime(), pageLabel: send.pageLabel, messages: send.sends });
  return { people, labels };
}

/** A live read's login as its views name it: its sends and active minutes beside its name and pages. Pure. */
function workPersonOf(known: KnownPerson): WorkPerson {
  return {
    username: known.username,
    pageIds: known.pageIds,
    sent: known.sent,
    inputMinutes: known.minutes.flatMap((minute) => (minute.input ? [minute.at] : [])),
  };
}

/** A person's entry of a read, its pieces already cut to the read's pages; null — none left. Pure. */
function personWorkOf(known: KnownPerson, cut: ComputedWork[], owner: boolean): PersonWork | null {
  return entryOf(workPersonOf(known), cut, owner);
}

/** A login's entry of a view, its pieces already cut to the view's pages; null — none left. Pure. */
function entryOf(person: WorkPerson, cut: ComputedWork[], owner: boolean): PersonWork | null {
  // The owner is not a chatter: their work stays work, but holds no sale (owner, 2026-11-12).
  const work = owner ? cut.map((one) => ({ ...one, salesSince: new Map<string, number>() })) : cut;
  if (work.length === 0) return null;
  return {
    username: person.username,
    pageIds: person.pageIds,
    work,
    ...(person.sent === undefined ? {} : { sent: person.sent }),
    ...(person.inputMinutes === undefined ? {} : { inputMinutes: person.inputMinutes }),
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

export async function listTeamShifts(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamShiftsQuery; pageScope: readonly number[] | undefined },
  now: Date = new Date(),
): Promise<TeamShiftsResponse> {
  // A cookie session of the owner or a team lead; a chatter and every device token are refused.
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const { from, to } = teamShiftsWindow(input.query, now);

  const pages = await teamReadPages(app, principal, { pageLabel: input.query.pageLabel, pageScope: input.pageScope });

  // A day more on each side, so a shift the window only touches is whole.
  const people = await readPeopleWork(app.db, {
    from: new Date(from.getTime() - DAY_MS), to: new Date(Math.min(to.getTime() + DAY_MS, now.getTime())), now, pages,
  });

  const shifts: TeamShift[] = [];
  for (const [userId, person] of people) {
    for (const shift of person.work) {
      if (shift.kind !== "shift" || shift.startedAt >= to.getTime() || shift.endedAt <= from.getTime()) continue;
      shifts.push(teamShiftOf(userId, person.username, shift));
    }
  }
  shifts.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { from: from.toISOString(), to: to.toISOString(), shifts, serverNow: now.toISOString() };
}
