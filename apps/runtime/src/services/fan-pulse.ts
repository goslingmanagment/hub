import { z } from "zod";
import type { FanPulseDateBody, FanPulseHistory, FanPulseList, FanPulsePage, FanPulsePreview, FanPulseRow } from "@agency_hub_core/contracts";
import {
  listPulsePages, pulseBursts, pulseConversation, pulseLatestMessages, pulseMembers, pulseOperations, pulseOwnLogins,
  pulseTasks, pulseThreads, PULSE_TALK_DAYS, readDmLiveAhead, savePulseDate,
  type Database, type PulseAccount, type PulseBurst, type PulseChat, type PulseMember, type PulsePage, type PulsePageBurst, type PulseRead, type PulseTalk,
} from "@agency_hub_core/db";
import {
  FAN_PULSE_QUEUES, millsToNumber, pulseQueueCounts, pulseSlice, pulsePreviewText, PULSE_PAGE_SIZE, SPENDER_TIERS, spenderTierOf,
  type WbPulsePosition, type WbPulseQueue,
} from "@agency_hub_core/shared";
import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { calibratePulse, peerWeekBounds } from "./fan-pulse-calibration.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";
import { readTalks } from "./fan-pulse-read.ts";
import { isPulseFan, pulseRow } from "./fan-pulse-rules.ts";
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

/** Every burst the tails can touch. */
function readBursts(db: Read, page: number, now: number) {
  return pulseBursts(db, page, [{ from: new Date(Math.floor(now / HOUR) * HOUR - PULSE_TALK_DAYS * DAY - HOUR), to: new Date(now + HOUR) }], { asOf: new Date(now) });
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

async function withTasks(db: Read, page: number, accounts: readonly PulseAccount[], read: PulseRead, since?: Date): Promise<PulseAccount[]> {
  const tasks = new Map((await pulseTasks(db, page, accounts, since, read)).map(({ member, ...task }) => [member, task]));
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

/**
 * What the rows of Workboard have and these reads do not, for the check of one against the other (workboard-compare/rows):
 * a message as the socket gave it, the mailings counted with those (of the page and of the reader's others), the moment the
 * page was calibrated at, and when each fan was last seen. Without it a difference of the ground would hide one of the rule.
 */
export interface PulseGround { calibrateAt: number; seen: Readonly<Record<string, string>>; bursts: readonly PulsePageBurst[] }

/** The page's mailings of the tails, with the messages the archive has not got yet. */
export async function pulseBurstsWithLive(db: Read, page: number, now: number): Promise<PulsePageBurst[]> {
  const spans = [{ from: new Date(Math.floor(now / HOUR) * HOUR - PULSE_TALK_DAYS * DAY - HOUR), to: new Date(now + HOUR) }];
  const bursts = await pulseBursts(db, page, spans, { asOf: new Date(now), live: await readDmLiveAhead(db, page, { sentWithin: spans }) });
  return bursts.map((burst) => ({ ...burst, page }));
}

/** The page at `now` for one viewer, in the caller's snapshot. */
async function readBoard(db: Read, input: {
  page: number; user: number; related: readonly number[]; now: number;
  /** `shown` — every fan's last task; `deciding` — only the tasks a queue depends on. */
  tasks: "shown" | "deciding";
  ground?: PulseGround | undefined;
}): Promise<Board> {
  const { page, user, now, ground } = input;
  const read: PulseRead = { asOf: new Date(now) };
  const members = await pulseMembers(db, page, read);
  const eligible = members.filter(isPulseFan);
  if (ground) read.live = await readDmLiveAhead(db, page, { conversations: (await pulseThreads(db, page, eligible.map((m) => m.member))).map((t) => t.conversation) });
  const live = new Map((await pulseOperations(db, page, {
    user, related: input.related, weeks: peerWeekBounds(ground?.calibrateAt ?? now), members: eligible.map((m) => m.member), bursts: ground?.bursts,
  }, read)).map((one) => [one.member, ground ? { ...one, seen: new Date(ground.seen[one.member] ?? 0) } : one]));
  const asked = eligible.flatMap((m) => m.legacy ? [] : live.get(m.member)?.conversation ?? []);
  const { talks, ...tails } = asked.length
    ? await readTalks(db, page, asked, ground?.bursts.filter((one) => one.page === page) ?? await readBursts(db, page, now), read)
    : { talks: [], older: [], olderOut: [] };
  const own = new Set(await pulseOwnLogins(db, user));
  const older = new Map(tails.older.map((one) => [one.conversation, new Date(one.at)]));
  const olderOut = new Map(tails.olderOut.map((one) => [one.conversation, one]));
  const accounts = eligible.flatMap((m): PulseAccount[] => {
    const one = live.get(m.member);
    if (!one) return [];
    const key = !m.legacy && one.conversation;
    return [{ ...m, ...one, ...noTask, olderIn: key ? older.get(key) ?? null : null, olderOut: key ? olderOut.get(key) ?? null : null }];
  });
  return {
    now, members, talks: new Map(talks.map((one) => [one.conversation, talkFor(one, own)])),
    accounts: await withTasks(db, page, accounts, read, input.tasks === "deciding" ? decidingTasksSince(accounts, now) : undefined),
  };
}

const rowOf = (board: Board, a: PulseAccount) => pulseRow(a, a.conversation ? board.talks.get(a.conversation) : undefined, board.now);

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

/** How the rules would have done on the page's own past. */
const studyOf = (board: Board, at: number) => calibratePulse(board.accounts, board.talks, at);

/** The whole page at once (`fanPulseList`). */
export async function pulseList(app: AppContext, page: PulsePage, user: number, related: number[],
  options: { ground?: PulseGround | undefined } = {}): Promise<FanPulseList> {
  // A reply, payment or task completion arriving mid-read must not appear on just one side of the decision.
  const board = await app.db.transaction((tx) => readBoard(tx, {
    page: page.id, user, related, now: Date.now(), tasks: "shown", ground: options.ground,
  }), SNAPSHOT);
  const rows = board.accounts.map((a) => rowOf(board, a));
  return { ...standings(page, board, rows), rows, calibration: studyOf(board, options.ground?.calibrateAt ?? board.now) };
}

// ── Queues ──

/** A page's counters without a single fan. */
export type FanPulseCounts = Omit<FanPulseList, "rows" | "calibration"> & {
  /** Fans in «Пульс» and, of them, with a chat; `visible…` — of those the page sees. */
  fans: number; chats: number; visibleChats: number;
  counts: Record<WbPulseQueue, number>;
};

function countsOf(page: PulsePage, board: Board, rows: readonly FanPulseRow[]): FanPulseCounts {
  return {
    ...standings(page, board, rows), fans: rows.length, chats: rows.filter((r) => r.hasChat).length,
    visibleChats: rows.filter((r) => r.account === "seen" && r.hasChat).length, counts: pulseQueueCounts(rows, board.now),
  };
}

/** A page of the directory with its figures. */
export function pulsePageWithFigures(page: FanPulsePage, { page: _, counts, ...standing }: FanPulseCounts) {
  return { ...page, counts, standing };
}

/** The counters of these of the viewer's pages (`pulseScopeFor`), one page after another: the same rows as the list's,
 * counted here instead of in the browser. */
export async function readFanPulseCounts(app: AppContext, input: { user: number; pages: readonly PulsePage[]; related: readonly number[] },
  options: { ground?: PulseGround | undefined } = {}): Promise<{ pages: FanPulseCounts[] }> {
  const pages: FanPulseCounts[] = [];
  for (const page of input.pages) {
    const board = await app.db.transaction((tx) => readBoard(tx, {
      page: page.id, user: input.user, related: input.related, now: Date.now(), tasks: "deciding", ground: options.ground,
    }), SNAPSHOT);
    pages.push(countsOf(page, board, board.accounts.map((a) => rowOf(board, a))));
  }
  return { pages };
}

// ── A queue in parts ──

const PULSE_PAGE_MAX = 200;

const position = z.object({
  /** The walk's clock, unix ms: every part is worked out for the moment the first one was. */
  asOf: z.number().int().positive(),
  /** The last row served. */
  after: z.object({ priority: z.number().int(), gross: z.number().int(), member: z.number().int().positive() }).strict(),
}).strict() satisfies z.ZodType<WbPulsePosition>;
const CURSOR: SignedCursorSpec<WbPulsePosition> = { domain: "agency-hub:fan-pulse-cursor:v1", state: position, ttlMs: 10 * 60_000 };

export type FanPulsePart = FanPulseCounts & Pick<FanPulseList, "rows" | "calibration"> & {
  queue: WbPulseQueue;
  /** The rows of the whole queue. */
  matched: number;
  /** The next part's cursor; null — this is the last one. */
  next: string | null;
};

export interface PulsePartQuery { queue?: string | undefined; limit?: number | undefined; cursor?: string | undefined }

/**
 * What part of a queue is asked for: `from` — the opened cursor. The cursor is the viewer's own: it is good for this login,
 * page, set of accessible pages, queue and size, and for ten minutes.
 */
export function pulseWalk(app: Pick<AppContext, "config">, page: Pick<PulsePage, "id">, viewer: { user: number; related: readonly number[] }, query: PulsePartQuery) {
  const { limit = PULSE_PAGE_SIZE } = query;
  const queue = FAN_PULSE_QUEUES.find((name) => name === (query.queue ?? "all"));
  if (!queue) throw new BadRequestError("No such queue");
  if (!Number.isInteger(limit) || limit < 1 || limit > PULSE_PAGE_MAX) throw new BadRequestError(`limit is 1 to ${PULSE_PAGE_MAX}`);
  const scope = { user: viewer.user, page: page.id, related: [...viewer.related].sort((a, b) => a - b).join(","), queue, limit };
  const ring = signedCursorKeyRing(app.config);
  const open = (cursor: string): WbPulsePosition => {
    try {
      return decodeSignedCursor(CURSOR, cursor, { scope, now: new Date() }, ring);
    } catch (error) {
      if (error instanceof SignedCursorInvalidError) throw new BadRequestError("Start the list again", { reason: "cursor_invalid" });
      throw error;
    }
  };
  return {
    queue, limit, from: query.cursor === undefined ? undefined : open(query.cursor), open,
    sign: (position: WbPulsePosition) => encodeSignedCursor(CURSOR, { scope, now: new Date(), state: position }, ring),
  };
}

/**
 * One queue of the page, `limit` rows at a time, in the order of priority (`pulseWalk`). A later part is worked out for the first
 * one's moment with what the database holds now, so a fan whose priority changed in between may repeat or be missed:
 * a client keeps rows by `member`. The calibration comes with the first part alone.
 */
export async function readFanPulsePaged(app: AppContext, page: PulsePage, viewer: { user: number; related: readonly number[] },
  query: PulsePartQuery, options: { ground?: PulseGround | undefined } = {}): Promise<FanPulsePart> {
  const { user, related } = viewer;
  const { queue, limit, from, sign } = pulseWalk(app, page, viewer, query);
  return app.db.transaction(async (tx) => {
    const now = from?.asOf ?? Date.now();
    const board = await readBoard(tx, { page: page.id, user, related, now, tasks: "deciding", ground: options.ground });
    const ranked = board.accounts.map((a) => rowOf(board, a));
    const part = pulseSlice(ranked, { queue, now, limit, after: from?.after });
    const shown = new Set(part.rows.map((r) => r.member));
    // The rows shown carry the fan's last task whenever it was.
    const whole = new Map((await withTasks(tx, page.id, board.accounts.filter((a) => shown.has(a.member)), { asOf: new Date(now) })).map((a) => [a.member, rowOf(board, a)]));
    const last = part.rows.at(-1);
    return {
      ...countsOf(page, board, ranked), queue, matched: part.matched, rows: part.rows.map((r) => whole.get(r.member)!),
      calibration: from ? null : studyOf(board, options.ground?.calibrateAt ?? now),
      next: part.more && last ? sign({ asOf: now, after: { priority: last.priority, gross: last.grossMills, member: last.member } }) : null,
    };
  }, SNAPSHOT);
}

/** Only this read gets excerpts. The directory, searches of the whole roster and the shared counts stay text-free. */
export async function pulsePreviews(app: AppContext, page: PulsePage, members: readonly number[],
  options: { ground?: PulseGround | undefined } = {}): Promise<{ messages: FanPulsePreview[] }> {
  const now = Date.now();
  const read: PulseRead = { asOf: new Date(now) };
  let bursts: PulseBurst[] | undefined;
  if (options.ground) {
    bursts = options.ground.bursts.filter((one) => one.page === page.id);
    read.live = await readDmLiveAhead(app.db, page.id, { conversations: (await pulseThreads(app.db, page.id, members)).map((t) => t.conversation) });
  }
  const rows = await pulseLatestMessages(app.db, page.id, members, read, bursts);
  return {
    messages: rows.map(({ member, conversation, kind, sender, at, media, text }) =>
      ({ member, conversation, kind, sender, at: new Date(at).toISOString(), media, text: pulsePreviewText(text) })),
  };
}

export async function pulseHistory(app: AppContext, page: PulsePage, member: number, before?: string): Promise<FanPulseHistory> {
  const now = new Date();
  const result = await pulseConversation(app.db, page.id, member, { asOf: now }, before);
  if (!result) throw new NotFoundError("No such conversation");
  return {
    member, before: result.before, asOf: now.toISOString(),
    messages: result.rows.map(({ id, at, kind, sender, text, media, price }) => ({
      id, kind, sender, text, media, at: new Date(at).toISOString(), priceMills: price === null ? null : millsToNumber(price),
    })),
  };
}
