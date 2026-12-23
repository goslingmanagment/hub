import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { WORKBOARD_LIVE_TOPICS, type WorkboardLiveQuery, type WorkboardLiveResponse, type WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { readLiveFingerprint, type LiveRow, type LiveSource } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { customLeads } from "./custom-orders/index.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { NotFoundError, ServiceUnavailableError } from "./errors.ts";
import type { MemoDrop, ReadMemo } from "./read-memo.ts";
import { realmOf } from "./sandbox/realm.ts";
import { ledPagesFor, pagesOfModels, personOfLogin, teamFactsFor, teamPagesFor, teamsOfPerson } from "./teams.ts";

/**
 * Workboard's live door (contracts, routes-workboard-live.ts): what changed for THIS reader since their cursor. One
 * fingerprint of the database (packages/db, workboard-live.ts) every two seconds, for everybody, and only while
 * somebody waits here or the api's memory (read-memo.ts) keeps an answer the fingerprint watches. Each tick does two
 * things: drops from the memory what is made of a changed topic, and answers the waiters whose own view changed.
 *
 * The cursor is what the READER sees, hashed topic by topic with this process's secret: the rows are cut to their realm,
 * the pages of their teams, their own reports and matters first (`visibleTo`). A change on a page they do not see
 * neither wakes them nor alters their cursor, and there is no counter in it that would tell them something happened.
 */

export const LIVE_TICK_MS = 2_000;
/** A write of the api itself is looked at sooner; never two fingerprints closer than this. */
export const LIVE_NUDGE_MS = 500;
/** The team writes all day: «a message was sent» moves at most this often. */
export const LIVE_SENT_EVERY_MS = 15_000;
export const LIVE_MAX_WAITERS_PER_SESSION = 4;
export const LIVE_MAX_WAITERS = 200;
/** This many failed fingerprints in a row: nobody knows what changed, and the door says so (503). */
export const LIVE_MAX_FAILURES = 3;

/** The tab's topic each part of the fingerprint belongs to; `due` and `erasure` are the memory's alone. */
const TOPIC_OF: Partial<Record<LiveSource, WorkboardLiveTopic>> = {
  sales: "sales", claims: "sales", decisions: "sales", reversals: "sales", homes: "sales",
  online: "shifts", sent: "sent", queue: "pulse", leases: "pulse", holds: "pulse", pulseDates: "pulse",
  customs: "customs", findings: "customs", report: "report", matters: "matters", people: "people",
};

/** What the reader sees of the fingerprint. */
export interface LiveViewer {
  test: boolean;
  userId: number;
  /** The owner in a full session of theirs: every page of the realm, every report, the matters about money. */
  owner: boolean;
  /** The pages of their team reads; null — every page of the realm. */
  pages: ReadonlySet<number> | null;
  /** The pages whose customs they see; null — every one, the orders of no page too. */
  customsPages: ReadonlySet<number> | null;
  /** The logins whose shift reports they read. */
  reportUsers: ReadonlySet<number>;
  /** The pages of the teams they lead: a team lead's matters there. */
  ledPages: ReadonlySet<number>;
}

export async function liveViewerOf(app: Pick<AppContext, "db">, principal: HumanAuthPrincipal): Promise<LiveViewer> {
  const owner = principal.user.role === "owner" && !isNarrowPrincipal(principal);
  const [pages, facts, led, leads] = await Promise.all([
    teamPagesFor(app, principal), teamFactsFor(app, principal), ledPagesFor(app, principal), customLeads(app.db),
  ]);
  const personId = personOfLogin(facts, principal.user.id);
  const ledPages = new Set(led);
  const people = new Set(facts.working.filter((row) => ledPages.has(row.pageId)).map((row) => row.personId));
  if (personId !== null) people.add(personId);
  const customs = pagesOfModels(facts, teamsOfPerson(facts, personId).customs);
  const everyCustom = owner || (!isNarrowPrincipal(principal) && leads.some((lead) => lead.userId === principal.user.id));
  return {
    test: realmOf(principal) === "test",
    userId: principal.user.id,
    owner,
    pages: pages === undefined ? null : new Set(pages),
    customsPages: everyCustom ? null : new Set([...pages ?? [], ...customs]),
    reportUsers: new Set([principal.user.id, ...facts.logins.filter((login) => people.has(login.personId)).map((login) => login.userId)]),
    ledPages,
  };
}

/** Whether the reader may learn that this row changed. `pageTest` — the realm of each page. Pure. */
export function visibleTo(viewer: LiveViewer, row: LiveRow, pageTest: ReadonlyMap<number, boolean>): boolean {
  if (row.source === "report") return row.test === viewer.test && row.userId !== null && (viewer.owner || viewer.reportUsers.has(row.userId));
  if (row.source === "people") return row.test === viewer.test;
  if (row.source === "matters") {
    if (row.test !== viewer.test) return false;
    if (viewer.owner) return true;
    const [role, money] = (row.tag ?? "").split("|");
    if (role === "money" || money === "money") return false;
    if (row.userId !== null) return row.userId === viewer.userId;
    return role === "team_lead" && (row.pages ?? "").split(",").some((page) => page !== "" && viewer.ledPages.has(Number(page)));
  }
  const customs = row.source === "customs" || row.source === "findings";
  const pages = customs ? viewer.customsPages : viewer.pages;
  // A row of no page is the live realm's: a decision not tied to a sale yet is the owner's, an order of no page is of
  // whoever leads every page's customs. (The owner's own pages are a list, not null, while the test team has pages.)
  if (row.pageId === null) return !viewer.test && (customs ? pages === null : viewer.owner);
  return pageTest.get(row.pageId) === viewer.test && (pages === null || pages.has(row.pageId));
}

interface Snapshot {
  at: number;
  rows: readonly LiveRow[];
  pageTest: ReadonlyMap<number, boolean>;
  /** The rows of the tab's topics with their text, in one order: hashed for every waiter at every tick. */
  lines: ReadonlyArray<{ topic: WorkboardLiveTopic; row: LiveRow; text: string }>;
}

function snapshotOf(at: number, rows: readonly LiveRow[]): Snapshot {
  return {
    at, rows,
    pageTest: new Map(rows.flatMap((row): Array<[number, boolean]> => (row.source === "page" && row.pageId !== null ? [[row.pageId, row.test === true]] : []))),
    lines: rows.flatMap((row) => {
      const topic = TOPIC_OF[row.source];
      return topic === undefined ? [] : [{ topic, row, text: rowText(row) }];
    }).sort((left, right) => (left.text < right.text ? -1 : left.text > right.text ? 1 : 0)),
  };
}

/** What the memory drops when a part of the fingerprint changed. */
const DROPS_OF: Record<LiveSource, readonly MemoDrop[]> = {
  page: ["sales", "shifts", "sent", "pulse", "customs", "report", "matters", "people"],
  sales: ["sales"], claims: ["sales"], decisions: ["sales"], reversals: ["sales"], homes: ["sales"], due: ["sales"],
  online: ["shifts"], sent: ["sent"], queue: ["pulse"], leases: ["pulse"], holds: ["pulse"], pulseDates: ["pulse"],
  customs: ["customs"], findings: ["customs"], report: ["report"], matters: ["matters"], people: ["people"], erasure: [],
};

const rowText = (row: LiveRow) => JSON.stringify([row.source, row.pageId, row.userId, row.test, row.tag, row.pages, row.stamp]);

function textsBySource(rows: readonly LiveRow[]): Map<LiveSource, string> {
  const texts = new Map<LiveSource, string[]>();
  for (const row of rows) {
    const known = texts.get(row.source);
    if (known === undefined) texts.set(row.source, [rowText(row)]);
    else known.push(rowText(row));
  }
  return new Map([...texts].map(([source, lines]) => [source, lines.sort().join("\n")]));
}

const onlineUsers = (rows: readonly LiveRow[]) =>
  new Set(rows.flatMap((row) => (row.source === "online" && row.tag !== null ? row.tag.split(",") : [])));

/** What the memory drops between two fingerprints; `everything` — an erasure moved. Pure. */
export function dropsBetween(before: readonly LiveRow[], after: readonly LiveRow[]): { drops: Set<MemoDrop>; everything: boolean } {
  const [old, now] = [textsBySource(before), textsBySource(after)];
  const drops = new Set<MemoDrop>();
  for (const source of Object.keys(DROPS_OF) as LiveSource[]) {
    if (old.get(source) !== now.get(source)) for (const drop of DROPS_OF[source]) drops.add(drop);
  }
  const known = onlineUsers(before);
  if ([...onlineUsers(after)].some((user) => !known.has(user))) drops.add("arrivals");
  return { drops, everything: old.get("erasure") !== now.get("erasure") };
}

interface Waiter {
  session: string;
  viewer: LiveViewer;
  since: string;
  settle: (snapshot: Snapshot | null) => void;
  fail: (error: Error) => void;
}

export interface WorkboardLiveOptions {
  read: () => Promise<LiveRow[]>;
  memo?: ReadMemo | undefined;
  build: string;
  onFailing?: ((error: Error) => void) | undefined;
  now?: () => number;
}

export interface LiveQuestion {
  viewer: LiveViewer;
  /** Whose waits are counted together: the web session or the device token. */
  session: string;
  since: string | undefined;
  waitMs: number;
  /** The request's: a caller who left waits no more. */
  signal?: AbortSignal | undefined;
}

const unknownNow = () => new ServiceUnavailableError("What changed is not known right now", { reason: "live_unavailable" });

export class WorkboardLive {
  private readonly salt = randomBytes(32);
  private readonly waiters = new Set<Waiter>();
  private readonly now: () => number;
  private snapshot: Snapshot | null = null;
  private sentAt = 0;
  private startedAt = Number.NEGATIVE_INFINITY;
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = 0;
  private failures = 0;
  private drained = false;

  constructor(private readonly options: WorkboardLiveOptions) {
    this.now = options.now ?? Date.now;
    if (options.memo !== undefined) options.memo.onStore = () => this.schedule(LIVE_TICK_MS);
  }

  get waiting(): number {
    return this.waiters.size;
  }

  async ask(question: LiveQuestion): Promise<WorkboardLiveResponse> {
    const { viewer, since } = question;
    // Counted from the first moment: requests that arrive together do not all pass the limit.
    const mayWait = since !== undefined && question.waitMs > 0 && !this.drained && question.signal?.aborted !== true
      && this.waiters.size < LIVE_MAX_WAITERS
      && [...this.waiters].filter((waiter) => waiter.session === question.session).length < LIVE_MAX_WAITERS_PER_SESSION;
    if (!mayWait) return this.answer(await this.current(), viewer, since);

    const waited = new Promise<Snapshot | null>((resolve, reject) => {
      const done = () => {
        this.waiters.delete(waiter);
        clearTimeout(limit);
        question.signal?.removeEventListener("abort", left);
      };
      const waiter: Waiter = {
        session: question.session, viewer, since,
        settle: (snapshot) => { done(); resolve(snapshot); },
        fail: (error) => { done(); reject(error); },
      };
      const left = () => waiter.settle(this.snapshot);
      const limit = setTimeout(left, question.waitMs);
      question.signal?.addEventListener("abort", left, { once: true });
      this.waiters.add(waiter);
    });
    // The snapshot as it is now may already differ from the cursor: `current` answers every waiter it finds changed.
    this.current().then((snapshot) => this.answerChanged(snapshot), (error: unknown) => this.failAll(error instanceof Error ? error : new Error(String(error))));
    const snapshot = await waited ?? await this.current();
    return this.answer(snapshot, viewer, since);
  }

  /** The api wrote something: look now, not in two seconds — when somebody waits. */
  nudge(): void {
    if (this.waiters.size > 0) this.schedule(LIVE_NUDGE_MS - (this.now() - this.startedAt));
  }

  /** The process is leaving: every waiter is answered with what it has, nobody waits any more. */
  drain(): void {
    this.drained = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const waiter of [...this.waiters]) {
      if (this.snapshot === null) waiter.fail(unknownNow());
      else waiter.settle(this.snapshot);
    }
  }

  /** A fingerprint no older than one tick. */
  private async current(): Promise<Snapshot> {
    if (this.snapshot === null || this.now() - this.snapshot.at >= LIVE_TICK_MS) {
      // Asked again and again while the database does not answer: one try per tick, the others hear it at once.
      if (this.failures === 0 || this.running !== null || this.now() - this.startedAt >= LIVE_TICK_MS) await this.tick();
    }
    if (this.snapshot === null || this.failures >= LIVE_MAX_FAILURES) throw unknownNow();
    this.schedule(LIVE_TICK_MS);
    return this.snapshot;
  }

  private schedule(inMs: number): void {
    if (this.drained) return;
    const at = this.now() + Math.max(0, inMs);
    if (this.timer !== null) {
      if (this.timerAt <= at) return;
      clearTimeout(this.timer);
    }
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.waiters.size === 0 && this.options.memo?.needsTicks() !== true) return;
      // One already running may have begun before the write that asked for this one: read again after it.
      const before = this.running;
      void (before === null ? this.tick() : before.then(() => this.tick())).then(() => this.schedule(LIVE_TICK_MS));
    }, Math.max(0, inMs));
    this.timer.unref();
  }

  /** One fingerprint: never throws, never two at once. */
  private tick(): Promise<void> {
    this.running ??= this.look().finally(() => { this.running = null; });
    return this.running;
  }

  private async look(): Promise<void> {
    const memo = this.options.memo;
    const at = this.now();
    this.startedAt = at;
    let rows: LiveRow[];
    try {
      rows = await this.options.read();
    } catch (error) {
      this.failures += 1;
      if (this.failures === LIVE_MAX_FAILURES) this.options.onFailing?.(error instanceof Error ? error : new Error(String(error)));
      if (this.failures >= LIVE_MAX_FAILURES) {
        // What changed since is unknown: nothing kept is given any more.
        memo?.bumpAll();
        this.failAll(unknownNow());
      }
      return;
    }
    this.failures = 0;
    const before = this.snapshot;
    if (before !== null && at - this.sentAt < LIVE_SENT_EVERY_MS) {
      rows = [...rows.filter((row) => row.source !== "sent"), ...before.rows.filter((row) => row.source === "sent")];
    } else {
      this.sentAt = at;
    }
    this.snapshot = snapshotOf(at, rows);
    if (memo !== undefined) {
      if (before === null) memo.bumpAll();
      else {
        const change = dropsBetween(before.rows, rows);
        if (change.everything) memo.clearAll();
        memo.bump(change.drops);
      }
    }
    this.answerChanged(this.snapshot);
  }

  private answerChanged(snapshot: Snapshot): void {
    for (const waiter of [...this.waiters]) {
      if (this.changed(this.cursor(snapshot, waiter.viewer), waiter.since).length > 0) waiter.settle(snapshot);
    }
  }

  private failAll(error: Error): void {
    for (const waiter of [...this.waiters]) waiter.fail(error);
  }

  private answer(snapshot: Snapshot, viewer: LiveViewer, since: string | undefined): WorkboardLiveResponse {
    const cursor = this.cursor(snapshot, viewer);
    return { cursor: cursor.join("."), changed: since === undefined ? [] : this.changed(cursor, since), build: this.options.build };
  }

  private changed(cursor: readonly string[], since: string): WorkboardLiveTopic[] {
    const known = since.split(".");
    return WORKBOARD_LIVE_TOPICS.filter((_, index) => known.length !== cursor.length || known[index] !== cursor[index]);
  }

  /** One keyed hash per topic, in `WORKBOARD_LIVE_TOPICS`' order, of the rows the reader sees. */
  private cursor(snapshot: Snapshot, viewer: LiveViewer): string[] {
    const hashes = new Map(WORKBOARD_LIVE_TOPICS.map((topic) => [topic, createHmac("sha256", this.salt).update(topic)]));
    for (const { topic, row, text } of snapshot.lines) {
      if (visibleTo(viewer, row, snapshot.pageTest)) hashes.get(topic)!.update(`\n${text}`);
    }
    return WORKBOARD_LIVE_TOPICS.map((topic) => hashes.get(topic)!.digest("base64url").slice(0, 16));
  }
}

/** The build of Workboard this Hub serves: another than the tab's own — the tab loads the page anew. */
export function workboardBuildOf(dist: string | null): string {
  if (dist === null) return "dev";
  try {
    return createHash("sha256").update(readFileSync(join(dist, "index.html"))).digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
}

export function createWorkboardLive(app: AppContext, build: string): WorkboardLive {
  return new WorkboardLive({
    read: () => readLiveFingerprint(app.db),
    memo: app.memo,
    build,
    onFailing: (error) => app.logger.warn({ err: error }, "Workboard live: the fingerprint fails"),
  });
}

/** The two doors' one handler; 404 while the switch is off, as if the route were not there. */
export async function readWorkboardLive(
  app: AppContext,
  live: WorkboardLive,
  principal: HumanAuthPrincipal,
  query: WorkboardLiveQuery,
  signal: AbortSignal,
): Promise<WorkboardLiveResponse> {
  if (!await loadEffectiveConfigField(app.db, app.config, "workboardLive")) throw new NotFoundError("Not found");
  // The browser's own figure of its first numbers: one line of the log, nobody named.
  if (query.open !== undefined) app.logger.info({ openMs: query.open }, "Workboard opened");
  // The first number may be a side read. Keep time to the actual shift rows separate, only for live chatters.
  if (query.journal !== undefined && query.journalMs !== undefined && principal.authMethod === "session"
    && principal.user.role === "chatter" && principal.previewOwnerId === undefined && realmOf(principal) === "live") {
    app.logger.info({ journal: query.journal, journalMs: query.journalMs }, "Workboard chatter journal painted");
  }
  return live.ask({
    viewer: await liveViewerOf(app, principal),
    session: principal.deviceTokenId !== undefined ? `token:${principal.deviceTokenId}` : `session:${principal.authSessionId ?? `user:${principal.user.id}`}`,
    since: query.since,
    waitMs: query.wait * 1000,
    signal,
  });
}
