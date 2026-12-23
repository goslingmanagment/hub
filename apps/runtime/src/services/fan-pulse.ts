import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import { z } from "zod";
import type { FanPulseDateBody, FanPulseHistory, FanPulseList, FanPulsePage, FanPulsePreview, FanPulseRow } from "@agency_hub_core/contracts";
import {
  listPulsePages, pulseBursts, pulseConversation, pulseLatestMessages, pulseMembers, pulseOlderIncoming, pulseOlderOutgoing, pulseOperations, pulseOwnLogins,
  pulseTalks, pulseTasks, pulseThreads, PULSE_TALK_DAYS, savePulseDate,
  type Database, type PulseAccount, type PulseBurst, type PulseChat, type PulseMember, type PulseOperation, type PulsePage, type PulseTalk,
} from "@agency_hub_core/db";
import { millsToNumber, SPENDER_TIERS, spenderTierOf } from "@agency_hub_core/shared";
import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { contactReport } from "./fan-pulse-report.ts";
import { calibratePulse, peerWeekBounds } from "./fan-pulse-calibration.ts";
import { DAY, HOUR, ms } from "./fan-pulse-metrics.ts";
import { pulseRow } from "./fan-pulse-rules.ts";
import { reactivationAccess } from "./fan-sources.ts";
import { decodeSignedCursor, encodeSignedCursor, SignedCursorInvalidError, signedCursorKeyRing, type SignedCursorSpec } from "./signed-cursor.ts";

type Read = Pick<Database, "execute">;

function describe({ model, pageLabel, platform, account }: PulsePage): FanPulsePage {
  return { model, pageLabel, platform, account };
}

/** The working pages of the viewer: what every read below may touch, decided before an analytics slot is taken. */
export async function pulseScopeFor(app: AppContext, principal: AuthPrincipal) {
  const { scope, user } = await reactivationAccess(app, principal);
  const pages = await listPulsePages(app.db, scope);
  return { user, pages, related: pages.map((p) => p.id) };
}

/** The pages of a scope as a client names them. */
export const pulseDirectory = ({ pages }: { pages: readonly PulsePage[] }) => pages.map(describe);

export async function pulsePages(app: AppContext, principal: AuthPrincipal) {
  return { pages: pulseDirectory(await pulseScopeFor(app, principal)) };
}

/** No binding-only grants and no browser-supplied scope. Do this before taking an analytics slot. */
export async function pulsePageFor(app: AppContext, principal: AuthPrincipal, label: string) {
  const { user, pages, related } = await pulseScopeFor(app, principal);
  const page = pages.find((candidate) => candidate.pageLabel === label);
  if (!page) throw new NotFoundError("No such page");
  return { page, user, related };
}

export async function setPulseDate(app: AppContext, principal: AuthPrincipal, label: string, member: number, input: FanPulseDateBody) {
  const { page, user } = await pulsePageFor(app, principal, label);
  if (input.schedule && Date.parse(input.schedule.day + "T00:00:00+03:00") <= Date.now()) {
    throw new BadRequestError("Choose a future Moscow day");
  }
  const updated = await savePulseDate(app.db, page.id, member, user, input);
  if (!updated) throw new ConflictError("Refresh the chat and check its current review date");
  return updated;
}

// ── What may be kept between reads ──

/** The value under `key` as `load` gave it, now or a while ago: a memory plugged in by whoever serves the read. */
export type Keep = <T>(key: string, load: () => Promise<T>) => Promise<T>;

const pack = promisify(gzip);
const unpack = promisify(gunzip);

/**
 * A large plain value (JSON holds all of it) kept as compressed bytes: several times smaller in the memory, and everybody
 * gets a copy of their own, theirs to change.
 */
export async function keptPacked<T>(keep: Keep, key: string, load: () => Promise<T>): Promise<T> {
  const own: { value?: T } = {};
  const bytes = await keep(key, async () => {
    const value = await load();
    own.value = value;
    return pack(JSON.stringify(value), { level: 1 });
  });
  return own.value ?? JSON.parse((await unpack(bytes)).toString("utf8")) as T;
}

/**
 * Where a memory plugs in (absent — every read loads everything). Two values are kept, each the same for every viewer of
 * the page:
 * - `core` (`pulse:core:<page id>`) — the page's standings, money and personal tails (`PulseCore`, packed), a quarter of an
 *   hour;
 * - `recurring` (`pulse:recurring:<page id>`) — its bursts of the past (`pulseClosedBursts`), about an hour.
 * What is the viewer's (`mine`, the other pages, `peerMask`, `elsewhere`) and what the team is doing now (turns, holds,
 * sends, tasks, the queue) is in neither: it is read live every time. Both are asked for before the viewer's snapshot opens
 * (`keptFor`), never inside it: a memory answers from outside a transaction and would load past its snapshot.
 */
export interface PulseKeep { core: Keep; recurring: Keep }

export interface PulseCore {
  /** When the reading began, unix ms. */
  asOf: number;
  members: PulseMember[];
  /** The chats read and when each had last moved then. */
  threads: { conversation: string; head: Date | string | null }[];
  talks: PulseChat[];
  older: { conversation: string; at: Date | string }[];
  olderOut: { conversation: string; at: Date | string; author: string | null }[];
}

const spent = (m: PulseMember) => !m.service && !m.award && millsToNumber(m.gross) > 0;

// Messages reach the archive with a delay: a burst of the last hours may still grow, so those hours are never kept.
const BURST_SETTLE_HOURS = 6;

/** The page's bursts of the hours before `until` (unix ms, on the hour), long over. */
export interface ClosedBursts { until: number; bursts: readonly PulseBurst[] }

export async function pulseClosedBursts(db: Read, page: number, now: number): Promise<ClosedBursts> {
  const hour = Math.floor(now / HOUR) * HOUR;
  const until = hour - BURST_SETTLE_HOURS * HOUR;
  return { until, bursts: await pulseBursts(db, page, new Date(hour - PULSE_TALK_DAYS * DAY - HOUR), new Date(until)) };
}

/**
 * Every burst the tails can touch: the closed hours, given (`closed`) or read here, and the hours since, always read here.
 * The two parts meet on the hour and a burst is one clock hour's, so none is in both.
 */
async function readBursts(db: Read, page: number, now: number, closed: ClosedBursts | null) {
  const { until, bursts } = closed ?? await pulseClosedBursts(db, page, now);
  return [...bursts, ...await pulseBursts(db, page, new Date(until))];
}

async function readTalks(db: Read, page: number, conversations: readonly string[], bursts: readonly PulseBurst[]) {
  const talks = await pulseTalks(db, page, conversations, bursts);
  const missing = (kind: "in" | "out") => {
    const found = new Set(talks.filter((talk) => talk.partial || talk.events.some((e) => e[1] === kind)).map((talk) => talk.conversation));
    return conversations.filter((one) => !found.has(one));
  };
  return {
    talks, older: await pulseOlderIncoming(db, page, missing("in")),
    olderOut: await pulseOlderOutgoing(db, page, missing("out")),
  };
}

/** A page as any of its viewers finds it: standings, money and personal tails, with nobody's `mine` and no other page. */
export async function readPulseCore(db: Read, page: number, closed: ClosedBursts | null): Promise<PulseCore> {
  const asOf = Date.now();
  const members = await pulseMembers(db, page);
  const threads = await pulseThreads(db, page, members.filter((m) => spent(m) && !m.legacy).map((m) => m.member));
  const bursts = await readBursts(db, page, asOf, closed);
  return { asOf, members, threads, ...await readTalks(db, page, threads.map((t) => t.conversation), bursts) };
}

/**
 * The chats a kept core no longer tells the truth of: a new chat, one that moved since, one whose head the archive had
 * not caught up with, and one the team reported a send to (its author may be newer than the reading). They are read
 * again, so a kept page never invites a word into a chat a colleague has just answered. Pure.
 */
export function movedChats(core: Pick<PulseCore, "asOf" | "threads" | "talks">,
  live: readonly Pick<PulseOperation, "conversation" | "head" | "lastSend">[]): string[] {
  const heads = new Map(core.threads.map((t) => [t.conversation, ms(t.head)]));
  const lasts = new Map(core.talks.map((t) => [t.conversation, ms(t.last)]));
  return live.flatMap(({ conversation, head, lastSend }) => {
    if (conversation === null) return [];
    const at = ms(head);
    const behind = at > (lasts.get(conversation) ?? 0) && at > core.asOf - 2 * DAY;
    return heads.get(conversation) !== at || behind || ms(lastSend) > core.asOf - 5 * 60_000 ? [conversation] : [];
  });
}

/** The chat as one viewer reads it: whose login sent a message stays here, only whether it was theirs goes on. Pure. */
export function talkFor(chat: PulseChat, own: ReadonlySet<number>): PulseTalk {
  return {
    ...chat, events: chat.events.map(([at, kind, author, question, priced, pending, empty, linked, media, sender, text]) =>
      [at, kind, author, question, priced, pending, empty, linked, media, sender !== null && own.has(sender), text]),
  };
}

// ── One page for one viewer ──

interface Board { now: number; members: PulseMember[]; accounts: PulseAccount[]; talks: Map<string, PulseTalk> }

const SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const noTask = { lastTask: null, confirmation: null, similarPostAt: null };

async function withTasks(db: Read, page: number, accounts: readonly PulseAccount[], since?: Date): Promise<PulseAccount[]> {
  const tasks = new Map((await pulseTasks(db, page, accounts, since)).map(({ member, ...task }) => [member, task]));
  return accounts.map((a) => ({ ...a, ...tasks.get(a.member) ?? noTask }));
}

/**
 * The oldest task that can still sway a decision about any of these fans: a dispatch is weighed for two days, a goal's
 * link for PULSE_TALK_DAYS, and a manual review is overtaken by any task after it. An older task is only a date on the row
 * (`lastTaskAt`), so a queue is worked out without it and the rows shown get the whole truth (`withTasks`). Pure.
 */
export function decidingTasksSince(accounts: readonly Pick<PulseAccount, "assessment">[], now: number): Date {
  const reviews = accounts.flatMap(({ assessment }) => {
    const at = (assessment as { at?: unknown } | null | undefined)?.at;
    return typeof at === "number" ? [at * 1000] : [];
  });
  return new Date(reviews.reduce((least, at) => Math.min(least, at), now - (PULSE_TALK_DAYS + 1) * DAY));
}

/** What a memory gave of the page before the snapshot (`keptFor`); with none — nulls, and the snapshot reads it all. */
interface Kept { core: PulseCore | null; closedBursts: ClosedBursts | null }

/** The page at `now` for one viewer, in the caller's snapshot: what is kept as it was given, the rest from the database. */
async function readBoard(db: Read, input: Kept & {
  page: number; user: number; related: readonly number[]; now: number;
  /** `shown` — every fan's last task; `deciding` — only the tasks a queue depends on. */
  tasks: "shown" | "deciding";
}): Promise<Board> {
  const { page, user, now, core } = input;
  const members = core?.members ?? await pulseMembers(db, page);
  const eligible = members.filter(spent);
  const live = new Map((await pulseOperations(db, page, {
    user, related: input.related, weeks: peerWeekBounds(now), members: eligible.map((m) => m.member),
  })).map((one) => [one.member, one]));
  const current = eligible.flatMap((m) => m.legacy ? [] : live.get(m.member) ?? []);
  const asked = core ? movedChats(core, current) : current.flatMap((one) => one.conversation ?? []);
  const fresh = asked.length ? await readTalks(db, page, asked, await readBursts(db, page, now, input.closedBursts)) : { talks: [], older: [], olderOut: [] };
  const own = new Set(await pulseOwnLogins(db, user));
  const again = new Set(asked);
  const chats = [...(core?.talks ?? []).filter((one) => !again.has(one.conversation)), ...fresh.talks];
  const older = new Map([...(core?.older ?? []).filter((one) => !again.has(one.conversation)), ...fresh.older]
    .map((one) => [one.conversation, new Date(one.at)]));
  const olderOut = new Map([...(core?.olderOut ?? []).filter((one) => !again.has(one.conversation)), ...fresh.olderOut]
    .map((one) => [one.conversation, one]));
  const accounts = eligible.flatMap((m): PulseAccount[] => {
    const one = live.get(m.member);
    if (!one) return [];
    const key = !m.legacy && one.conversation;
    return [{ ...m, ...one, ...noTask, olderIn: key ? older.get(key) ?? null : null, olderOut: key ? olderOut.get(key) ?? null : null }];
  });
  return {
    now, members, talks: new Map(chats.map((one) => [one.conversation, talkFor(one, own)])),
    accounts: await withTasks(db, page, accounts, input.tasks === "deciding" ? decidingTasksSince(accounts, now) : undefined),
  };
}

const rowOf = (board: Board, a: PulseAccount) => pulseRow(a, a.conversation ? board.talks.get(a.conversation) : undefined, board.now);

/** What is kept of the page, read outside the snapshot by whoever needs it first; a core not there yet takes the same bursts. */
async function keptFor(app: AppContext, page: number, now: number, keep: PulseKeep | undefined): Promise<Kept> {
  if (!keep) return { core: null, closedBursts: null };
  const closedBursts = await keep.recurring(`pulse:recurring:${page}`, () => pulseClosedBursts(app.db, page, now));
  return { closedBursts, core: await keptPacked(keep.core, `pulse:core:${page}`, () => readPulseCore(app.db, page, closedBursts)) };
}

/** The page's standings in figures: what the list and the counters both open with. Pure. */
function standings(page: PulsePage, { now, members, accounts }: Board, rows: readonly FanPulseRow[]) {
  const live = members.filter((a) => !a.legacy);
  const tiers = SPENDER_TIERS.map(({ name }) => {
    const total = live.filter((a) => spenderTierOf(millsToNumber(a.gross)) === name).length;
    const available = rows.filter((r) => r.account === "seen" && spenderTierOf(r.grossMills) === name).length;
    return { total, unavailable: total - available };
  });
  return {
    page: describe(page), asOf: new Date(now).toISOString(),
    total: live[0]?.total ?? 0, loaded: live.length, legacy: accounts.filter((a) => a.legacy).length,
    service: live.filter((a) => a.service).length, awards: live.filter((a) => !a.service && a.award).length,
    zero: live.filter((a) => !a.service && !a.award && millsToNumber(a.gross) <= 0).length,
    legacyTotal: members.find((a) => a.legacy)?.total ?? 0, tiers,
  };
}

function studyOf(board: Board, rows: FanPulseRow[], report: boolean | undefined) {
  const study = calibratePulse(board.accounts, board.talks, board.now);
  if (report) study.reach = contactReport(board.accounts, board.talks, rows, board.now);
  return study;
}

/** The whole page at once (`fanPulseList`). */
export async function pulseList(app: AppContext, page: PulsePage, user: number, related: number[],
  options: { keep?: PulseKeep | undefined; report?: boolean } = {}): Promise<FanPulseList> {
  const kept = await keptFor(app, page.id, Date.now(), options.keep);
  // A reply, payment or task completion arriving mid-read must not appear on just one side of the decision.
  const board = await app.db.transaction((tx) => readBoard(tx, {
    page: page.id, user, related, now: Date.now(), ...kept, tasks: "shown",
  }), SNAPSHOT);
  const rows = board.accounts.map((a) => rowOf(board, a));
  return { ...standings(page, board, rows), rows, calibration: studyOf(board, rows, options.report) };
}

// ── Queues ──

const visible = (r: FanPulseRow) => r.account === "seen";
const whale = (r: FanPulseRow) => spenderTierOf(r.grossMills) === "Whale";
const inRadar = (r: FanPulseRow) => r.hasChat && ["fade", "lost", "pay", "quiet", "start", "soon"].includes(r.signal);
type InQueue = (row: FanPulseRow, now: number) => boolean;
const seen = (test: InQueue): InQueue => (row, now) => visible(row) && test(row, now);

/** The queues of Workboard's «Пульс» (screens/fans/pulse/model.ts `collections`) as filters of a finished row: they group
 * what `pulseRow` decided and decide nothing. «Отложены» and «Просмотрено» are marks of a browser and are not here. */
export const PULSE_QUEUES = {
  shift: seen((r) => r.shift),
  reconnect: seen((r) => r.reconnect),
  risk: seen(inRadar),
  answer: seen((r) => r.lane === "answer"),
  return: seen((r) => r.lane === "return"),
  personal: seen((r) => r.lane === "personal"),
  check: seen((r) => r.lane === "check" || !r.reconnect && (r.lane === "return" || r.lane === "personal")),
  all: visible,
  soon: seen((r) => r.signal === "soon"),
  whales: seen(whale),
  whaleRisk: seen((r) => whale(r) && inRadar(r)),
  afterGoal: seen((r) => whale(r) && r.hasChat && r.signal !== "missing" && !!r.fundraiser?.afterDialogue),
  cohort: (r) => !!r.review?.checkpoint,
  reviewed: (r) => !!r.review?.checkpoint?.outcome,
  important: seen((r) => r.important),
  written: seen((r) => !!r.lastByMe),
  planned: seen((r) => !!r.teamDate?.schedule),
  upcoming: seen((r, now) => ms(r.nextCheck) > now && ms(r.nextCheck) <= now + 2 * DAY),
  returns: seen((r) => r.recentReturn),
  guard: seen((r) => !!r.caution || r.reason === "boundary" || r.reason === "chargeback"),
  sent: seen((r) => r.dispatch !== "none"),
  tips: seen((r, now) => !!r.lastTip && ms(r.lastTip) >= now - 7 * DAY),
  tasks: seen((r) => !!r.queue),
  mine: seen((r) => !!r.queue?.mine),
  pause: seen((r) => r.lane === "hold" || r.lane === "wait"),
  other: (r) => !visible(r) && r.account !== "legacy",
  archive: (r) => r.account === "legacy",
} satisfies Record<string, InQueue>;
export type PulseQueue = keyof typeof PULSE_QUEUES;
const queueNames = Object.keys(PULSE_QUEUES) as PulseQueue[];

export function pulseQueueCounts(rows: readonly FanPulseRow[], now: number): Record<PulseQueue, number> {
  return Object.fromEntries(queueNames.map((name) => [name, rows.filter((r) => PULSE_QUEUES[name](r, now)).length])) as Record<PulseQueue, number>;
}

/** A page's counters without a single fan. */
export type FanPulseCounts = Omit<FanPulseList, "rows" | "calibration"> & {
  /** Fans in «Пульс» and, of them, with a chat; `visible…` — of those the page sees. */
  fans: number; chats: number; visibleChats: number;
  counts: Record<PulseQueue, number>;
};

function countsOf(page: PulsePage, board: Board, rows: readonly FanPulseRow[]): FanPulseCounts {
  return {
    ...standings(page, board, rows), fans: rows.length, chats: rows.filter((r) => r.hasChat).length,
    visibleChats: rows.filter((r) => visible(r) && r.hasChat).length, counts: pulseQueueCounts(rows, board.now),
  };
}

/** The counters of these of the viewer's pages (`pulseScopeFor`), one page after another: the same rows as the list's,
 * counted here instead of in the browser. */
export async function readFanPulseCounts(app: AppContext, input: { user: number; pages: readonly PulsePage[]; related: readonly number[] },
  options: { keep?: PulseKeep | undefined } = {}): Promise<{ pages: FanPulseCounts[] }> {
  const pages: FanPulseCounts[] = [];
  for (const page of input.pages) {
    const kept = await keptFor(app, page.id, Date.now(), options.keep);
    const board = await app.db.transaction((tx) => readBoard(tx, {
      page: page.id, user: input.user, related: input.related, now: Date.now(), ...kept, tasks: "deciding",
    }), SNAPSHOT);
    pages.push(countsOf(page, board, board.accounts.map((a) => rowOf(board, a))));
  }
  return { pages };
}

// ── A queue in parts ──

export const PULSE_PAGE_SIZE = 50;
const PULSE_PAGE_MAX = 200;

const position = z.object({
  /** The walk's clock, unix ms: every part is worked out for the moment the first one was. */
  asOf: z.number().int().positive(),
  /** The last row served. */
  after: z.object({ priority: z.number().int(), gross: z.number().int(), member: z.number().int().positive() }).strict(),
}).strict();
type Position = z.infer<typeof position>;
const CURSOR: SignedCursorSpec<Position> = { domain: "agency-hub:fan-pulse-cursor:v1", state: position, ttlMs: 10 * 60_000 };

type Place = Pick<FanPulseRow, "priority" | "grossMills" | "member">;
/** Workboard's order «По приоритету». */
const byPriority = (a: Place, b: Place) => b.priority - a.priority || b.grossMills - a.grossMills || a.member - b.member;

/** The part of a queue after `after`: its rows, how many the queue holds and whether more follow. Pure. */
export function pulseSlice(rows: readonly FanPulseRow[], input: { queue: PulseQueue; now: number; limit: number; after?: Position["after"] | undefined }) {
  const { queue, now, limit, after } = input;
  const all = rows.filter((r) => PULSE_QUEUES[queue](r, now)).sort(byPriority);
  const rest = after ? all.filter((r) => byPriority(r, { priority: after.priority, grossMills: after.gross, member: after.member }) > 0) : all;
  return { rows: rest.slice(0, limit), matched: all.length, more: rest.length > limit };
}

export type FanPulsePart = FanPulseCounts & Pick<FanPulseList, "rows" | "calibration"> & {
  queue: PulseQueue;
  /** The rows of the whole queue. */
  matched: number;
  /** The next part's cursor; null — this is the last one. */
  next: string | null;
};

/**
 * One queue of the page, `limit` rows at a time, in the order of priority. The cursor is the viewer's own: it is good for
 * this login, page, set of accessible pages, queue and size, and for ten minutes. A later part is worked out for the first
 * one's moment with what the database holds now, so a fan whose priority changed in between may repeat or be missed:
 * a client keeps rows by `member`. The calibration comes with the first part alone.
 */
export async function readFanPulsePaged(app: AppContext, page: PulsePage, viewer: { user: number; related: readonly number[] },
  query: { queue?: string | undefined; limit?: number | undefined; cursor?: string | undefined }, options: { keep?: PulseKeep | undefined; report?: boolean } = {}): Promise<FanPulsePart> {
  const { user, related } = viewer;
  const { limit = PULSE_PAGE_SIZE } = query;
  const queue = queueNames.find((name) => name === (query.queue ?? "all"));
  if (!queue) throw new BadRequestError("No such queue");
  if (!Number.isInteger(limit) || limit < 1 || limit > PULSE_PAGE_MAX) throw new BadRequestError(`limit is 1 to ${PULSE_PAGE_MAX}`);
  const scope = { user, page: page.id, related: [...related].sort((a, b) => a - b).join(","), queue, limit };
  const ring = signedCursorKeyRing(app.config);
  let from: Position | null = null;
  if (query.cursor !== undefined) {
    try {
      from = decodeSignedCursor(CURSOR, query.cursor, { scope, now: new Date() }, ring);
    } catch (error) {
      if (error instanceof SignedCursorInvalidError) throw new BadRequestError("Start the list again", { reason: "cursor_invalid" });
      throw error;
    }
  }
  const kept = await keptFor(app, page.id, from?.asOf ?? Date.now(), options.keep);
  return app.db.transaction(async (tx) => {
    const now = from?.asOf ?? Date.now();
    const board = await readBoard(tx, { page: page.id, user, related, now, ...kept, tasks: "deciding" });
    const ranked = board.accounts.map((a) => rowOf(board, a));
    const part = pulseSlice(ranked, { queue, now, limit, after: from?.after });
    const shown = new Set(part.rows.map((r) => r.member));
    // The rows shown carry the fan's last task whenever it was.
    const whole = new Map((await withTasks(tx, page.id, board.accounts.filter((a) => shown.has(a.member)))).map((a) => [a.member, rowOf(board, a)]));
    const last = part.rows.at(-1);
    return {
      ...countsOf(page, board, ranked), queue, matched: part.matched, rows: part.rows.map((r) => whole.get(r.member)!),
      calibration: from ? null : studyOf(board, ranked, options.report),
      next: part.more && last ? encodeSignedCursor(CURSOR, {
        scope, now: new Date(), state: { asOf: now, after: { priority: last.priority, gross: last.grossMills, member: last.member } },
      }, ring) : null,
    };
  }, SNAPSHOT);
}

/** Only this read gets excerpts. The directory, searches of the whole roster and the shared counts stay text-free. */
export async function pulsePreviews(app: AppContext, page: PulsePage, members: readonly number[]): Promise<{ messages: FanPulsePreview[] }> {
  const rows = await pulseLatestMessages(app.db, page.id, members);
  return {
    messages: rows.map(({ member, conversation, kind, sender, at, media, text }) => {
      const line = text.trim().replace(/\s+/gu, " ");
      const chars = Array.from(line);
      return { member, conversation, kind, sender, at: new Date(at).toISOString(), media,
        text: chars.length > 180 ? chars.slice(0, 179).join("") + "…" : line };
    }),
  };
}

export async function pulseHistory(app: AppContext, page: PulsePage, member: number, before?: string): Promise<FanPulseHistory> {
  const result = await pulseConversation(app.db, page.id, member, before);
  if (!result) throw new NotFoundError("No such conversation");
  return {
    member, before: result.before, asOf: new Date().toISOString(),
    messages: result.rows.map(({ id, at, kind, sender, text, media, price }) => ({
      id, kind, sender, text, media, at: new Date(at).toISOString(), priceMills: price === null ? null : millsToNumber(price),
    })),
  };
}
