import { WbRowSet, type WbCursor, type WbEvent, type WbRowsState, type WireChange } from "@agency_hub_core/shared";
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
  onLink: (state: LinkState) => void;
  /** Hub does not answer from the rows any more, or answers with ones this code does not read (`build`): the old reads go on. */
  onOff: (build?: string) => void;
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

  /** `first` — the rows the page came with; null — it came without: everything is asked for now. */
  start(first: WbRowsState | null): void {
    const { page, port } = this.host;
    if (first !== null) {
      const rows = new WbRowSet();
      rows.load(first.sets, first.rows);
      this.schema = first.schema;
      this.hear(first);
      this.store.replace(baseOf(first), rows);
      this.status.setReached(first.cursor);
      this.setReady();
    }
    let state: LinkState | null = null;
    const options: Parameters<HeldFeed>[0] = {
      at: () => this.where(),
      onEvent: (event) => this.take(event),
      onLink: (link) => {
        this.status.setLink({ ...link, heardAt: link.heardAt + this.ahead });
        if (link.state === state) return;
        state = link.state;
        this.host.onLink(state);
        if (state === "up") this.loader.retry();
      },
      // 401: Hub's client is on its way to the sign-in.
      onRefused: (status) => (status === 401 ? this.stop() : this.off()),
    };
    this.feed = typeof port === "function" ? port(options) : startFeed({ port, page, ...options });
    this.stops.push(page.onReturn(() => {
      if (Date.now() - this.minuteAt >= MINUTE) this.passMinute();
    }));
    this.nextMinute();
    if (first === null) void this.fill();
    else this.host.onceDrawn(() => void this.fill());
  }

  stop(): void {
    this.stopped = true;
    this.feed?.stop();
    this.loader.stop();
    clearTimeout(this.minute);
    for (const stop of this.stops) stop();
  }

  /** «Повторить», «Обновить»: no waiting out a pause. */
  retry(): void {
    this.feed?.again();
    this.loader.retry();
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
        if (event.schema !== this.schema) return this.off(event.build);
        if (event.epoch !== this.store.base?.epoch || event.cursor !== this.store.base.cursor) return void this.renew();
        return;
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
        this.store.drop(event.what);
        if (event.what !== "all") return this.host.onChanges("all");
        this.stop();
        return this.host.onSignedOut();
      case "resync":
        return void this.renew();
      case "upgrade":
        return event.compatible ? undefined : this.off(event.build);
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
        this.off(answer.build);
        throw new Error("Workboard's rows are of another build");
      }
      this.hear(answer);
      return answer;
    } catch (error) {
      const status = statusOf(error);
      if (status === 400 || status === 403 || status === 404) this.off();
      else if (status === 401) this.stop();
      throw error;
    }
  };

  /** Everything the moves between the screens need. */
  private async fill(): Promise<void> {
    for (let attempt = 0; !this.stopped; attempt += 1) {
      try {
        const walk = this.loader.tier();
        if (this.store.base === null) this.stops.push(this.onceBased());
        return await walk;
      } catch {
        // Nothing to show yet, and Hub does not give it: the old reads say so in their own way.
        if (this.store.base === null) return this.off();
        await later(pauseOf(attempt) + 5 * SECOND);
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

  /** Every row anew. What is on the screen stays until the new ones take its place, and is said to be «обновляется». */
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
        await later(pauseOf(attempt));
      }
    }
    this.renewing = false;
    if (this.stopped) return;
    this.status.setReached(this.store.base!.cursor);
    this.status.setAnew(false);
    this.setReady();
    this.host.onChanges("all");
  }

  /** The old reads from here on. */
  private off(build?: string): void {
    if (this.stopped) return;
    this.stop();
    this.host.onOff(build);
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

const later = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
