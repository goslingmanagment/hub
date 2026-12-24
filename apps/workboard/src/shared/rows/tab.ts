import { WbRowSet, type WbCursor, type WbEvent, type WbNeed, type WbRowsState, type WbSnapshotRest, type WireChange } from "@agency_hub_core/shared";
import { RowAnswers, type RowClock } from "./answers.js";
import { startFeed, statusOf, type Feed, type FeedAt, type FeedOptions, type FeedPage, type FeedPort, type LinkState } from "./feed.js";
import { RowLoader, type AskRows } from "./load.js";
import { RowStatus } from "./status.js";
import { baseOf, RowStore } from "./store.js";

/**
 * Workboard's rows in this tab: the memory, its one stream, what is loaded beside it and what is said of its age. Without
 * Hub's client here (`start.ts` has it), so a test drives the whole of it by frames.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const AGAIN_MS = [SECOND, 2 * SECOND, 5 * SECOND, 15 * SECOND] as const;
/** A write's answer waits this long for its rows: Hub has computed them by the time it answers, and they are on their way. */
const OWN_WRITE_MS = SECOND;
const pauseOf = (attempt: number) => AGAIN_MS[Math.min(attempt, AGAIN_MS.length - 1)]!;

/** The stream is somebody else's, and its words are handed here (framed.ts). */
export type HeldFeed = (options: Omit<FeedOptions, "port" | "page">) => Feed;

export interface RowsHost {
  ask: AskRows;
  port: FeedPort | HeldFeed;
  page: FeedPage;
  /** What changed, for the reads that are not made of rows. None — a word of Hub with nothing in it; «all» — nobody knows what. */
  onChanges: (changes: readonly WireChange[] | "all") => void;
  onLink?: ((state: LinkState) => void) | undefined;
  /** Hub's rows are of a build this code does not read: what is here stays as it is, and nothing more comes. */
  onOtherBuild: (build: string) => void;
  /** There is nothing to begin with. The tab goes on asking; whoever has another way to Hub (the extension's frame) may leave it. */
  onNothing?: () => void;
  onSignedOut: () => void;
  /** Calls back once the first screen is drawn and its code has had the network to itself. */
  onceDrawn: (then: () => void) => void;
}

export class RowsTab {
  readonly store = new RowStore((kind) => this.answers.inUseFrom(kind));
  readonly status = new RowStatus();
  readonly loader: RowLoader;
  readonly answers: RowAnswers;
  private readonly clock: RowClock & { tick: number };
  /** Hub's clock less this machine's. */
  private ahead = 0;
  private feed: Feed | null = null;
  private stopped = false;
  private renewing = false;
  /** Cuts the pauses short. */
  private readonly pauses = new Set<() => void>();
  /** Settled while the memory is something a stream can go on from. */
  private ready: Promise<void>;
  private setReady: () => void = () => undefined;
  private schema: number | null = null;
  private minute: ReturnType<typeof setTimeout> | undefined;
  private readonly stops: (() => void)[] = [];

  constructor(private readonly host: RowsHost) {
    this.clock = { now: () => new Date(Date.now() + this.ahead), tick: 0 };
    this.loader = new RowLoader({ ask: this.ask, store: this.store, onEpoch: () => void this.renew() });
    this.answers = new RowAnswers(this.store, this.loader, this.clock, () => this.status.tell());
    this.ready = new Promise((resolve) => { this.setReady = resolve; });
  }

  /**
   * `first` — the rows the page came with, null — it came without: everything is asked for now. `rest` — those of its parts
   * that come behind them (`first.rest`).
   */
  start(first: (WbRowsState & { rest?: readonly WbNeed[] }) | null, rest: Promise<WbSnapshotRest | null> = Promise.resolve(null)): void {
    const { page, port } = this.host;
    let brought = Promise.resolve();
    if (first !== null) {
      const rows = new WbRowSet();
      rows.load(first.sets, first.rows);
      this.schema = first.schema;
      this.hear(first);
      this.store.replace(baseOf(first), rows);
      this.status.setReached(first.cursor);
      this.setReady();
      if (first.rest !== undefined) brought = this.loader.expect([...first.sets, ...first.rest], rest);
    }
    let state: LinkState | null = null;
    const options: Parameters<HeldFeed>[0] = {
      at: () => this.where(),
      onEvent: (event) => this.take(event),
      onLink: (link) => {
        this.status.setLink({ ...link, heardAt: link.heardAt + this.ahead });
        if (link.state === state) return;
        state = link.state;
        this.host.onLink?.(state);
        if (state === "up") this.loader.retry();
      },
      // Hub's client is on its way to the sign-in.
      onSignedOut: () => this.stop(),
    };
    this.feed = typeof port === "function" ? port(options) : startFeed({ port, page, ...options });
    this.stops.push(page.onReturn(() => {
      if (Date.now() - this.minuteAt >= MINUTE) this.passMinute();
    }));
    this.nextMinute();
    if (first === null) void this.fill();
    else this.host.onceDrawn(() => void brought.then(() => this.fill()));
  }

  stop(): void {
    this.stopped = true;
    this.feed?.stop();
    this.loader.stop();
    this.endPauses();
    clearTimeout(this.minute);
    for (const stop of this.stops) stop();
  }

  /** «Повторить», «Обновить»: no waiting out a pause. */
  retry(): void {
    this.feed?.again();
    this.loader.retry();
    this.endPauses();
  }

  /**
   * The person has written something, and the rows have it from `cursor` on. Settles once they are here: whoever pressed
   * the button gets their answer then, so what the screen does after a press is drawn on rows that know of it. They are late,
   * or there is no connection — the answer goes on without them, and the screen says «обновляется».
   */
  wrote(cursor: WbCursor, pending: boolean): Promise<void> {
    this.status.setWritten(cursor, pending);
    const caughtUp = this.status.caughtUp(OWN_WRITE_MS);
    this.feed?.again();
    return caughtUp;
  }

  // ─────────────────────────────────────────────────────────── The stream

  private async where(): Promise<FeedAt> {
    await this.ready;
    // A stopped tab's feed asks nothing more of it.
    const { cursor, epoch, rights, schema, build } = this.store.base!;
    return { cursor, epoch, rights, schema, build };
  }

  private take(event: WbEvent): void {
    switch (event.t) {
      case "hello":
        this.hear(event);
        // That these rows are not to be gone on from is Hub's next word.
        return event.schema === this.schema ? undefined : this.outdate(event.build);
      case "rows":
        if (this.store.apply(event) === "gap") return void this.renew();
        this.status.setReached(event.cursor);
        return this.host.onChanges(event.changes);
      case "state":
        return this.status.setHealth(event.health);
      case "beat":
        this.ahead = Date.parse(event.now) - Date.now();
        this.status.setBehind(event.dirtyMs);
        return this.host.onChanges([]);
      case "revoke":
        if (event.what !== "all") return this.forget();
        this.store.drop();
        this.stop();
        return this.host.onSignedOut();
      case "resync":
        return void this.renew();
      case "upgrade":
        return event.compatible ? undefined : this.outdate(event.build);
      case "bye":
    }
  }

  private hear({ now, health }: Pick<WbRowsState, "now" | "health">): void {
    this.ahead = Date.parse(now) - Date.now();
    this.status.setHealth(health);
  }

  // ─────────────────────────────────────────────────────────── What is loaded beside it

  private readonly ask: AskRows = async (query) => {
    try {
      const answer = await this.host.ask(query);
      if (this.stopped) throw new Error("Workboard's rows are not read any more");
      this.schema ??= answer.schema;
      if (answer.schema !== this.schema) {
        this.outdate(answer.build);
        throw new Error("Workboard's rows are of another build");
      }
      this.hear(answer);
      return answer;
    } catch (error) {
      const status = statusOf(error);
      if (status === 401) this.stop();
      // Of the rows as such, not of what is asked for: to a screen «404» says there is no such order.
      if (status !== null && status < 500) throw new Error("Hub gives no rows", { cause: error });
      throw error;
    }
  };

  /** Everything the moves between the screens need. */
  private async fill(): Promise<void> {
    if (this.store.base === null) this.stops.push(this.onceBased());
    // Everything is being asked for anew: this is a part of it.
    for (let attempt = 0; !this.stopped && !this.renewing; attempt += 1) {
      try {
        return await this.loader.tier();
      } catch {
        const nothing = this.store.base === null;
        if (nothing) this.host.onNothing?.();
        await this.pause(pauseOf(attempt) + (nothing ? 0 : 5 * SECOND));
      }
    }
  }

  /** The first portion is here: the stream goes on from its cursor. */
  private onceBased(): () => void {
    const stop = this.store.watch({
      kinds: () => new Set(),
      wake: () => {
        if (this.store.base === null) return;
        stop();
        this.status.setReached(this.store.base.cursor);
        this.setReady();
      },
    });
    return stop;
  }

  /**
   * Every row anew. What is on the screen stays until the new ones take its place, and is said to be «обновляется»: what a
   * person types there is not lost to a page or a colleague more. What they may no longer see goes with the first answer
   * (`RowLoader.anew`): a tab that was away is told only that its rights are others.
   */
  private async renew(): Promise<void> {
    if (this.renewing || this.stopped) return;
    this.renewing = true;
    this.status.setAnew(true);
    this.ready = new Promise((resolve) => { this.setReady = resolve; });
    this.feed?.restart();
    for (let attempt = 0; !this.stopped; attempt += 1) {
      try {
        await this.loader.anew((rows, viewer) => this.answers.missing(rows, viewer));
        break;
      } catch {
        await this.pause(pauseOf(attempt));
      }
    }
    this.renewing = false;
    if (this.stopped) return;
    this.status.setReached(this.store.base!.cursor);
    this.status.setAnew(false);
    this.setReady();
    this.host.onChanges("all");
  }

  /**
   * Something is taken from the reader. A row of several pages or people (whose each login is, a shift, a pot) says more than
   * they may know now, and nobody can tell which of the rows here do: all of them go within this very call, and the tab begins
   * as one that came with nothing.
   */
  private forget(): void {
    this.loader.stop();
    this.ready = new Promise((resolve) => { this.setReady = resolve; });
    this.feed?.restart();
    this.store.drop();
    this.host.onChanges("all");
    // Once more when the rows are here: what changed before their cursor nobody has told the other reads.
    void this.fill().then(() => { if (!this.stopped) this.host.onChanges("all"); });
  }

  private outdate(build: string): void {
    if (this.stopped) return;
    this.stop();
    this.status.setOutdated();
    this.host.onOtherBuild(build);
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.pauses.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.pauses.add(end);
    });
  }

  private endPauses(): void {
    for (const end of [...this.pauses]) end();
  }

  // ─────────────────────────────────────────────────────────── The minute

  private minuteAt = Date.now();

  private nextMinute(): void {
    clearTimeout(this.minute);
    if (this.stopped) return;
    const now = this.clock.now().getTime();
    this.minute = setTimeout(() => {
      if (this.host.page.hidden()) this.nextMinute();
      else this.passMinute();
    }, MINUTE - (now % MINUTE));
  }

  /** On the minute by Hub's clock, for every answer at once: the end of a shift and midnight are where they should be. */
  private passMinute(): void {
    this.minuteAt = Date.now();
    this.clock.tick += 1;
    this.store.wakeAll();
    this.nextMinute();
  }
}
