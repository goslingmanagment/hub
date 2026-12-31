import type { WbEvent } from "@agency_hub_core/shared";
import type { RowsBase } from "./store.js";

/**
 * The tab's one stream of changes, kept alive: a stream while it speaks, the same frames as answers of a long poll where
 * something on the way holds a stream back, and another connection after every break. It knows nothing of rows: `at` says
 * where to go on from, `onEvent` takes each frame.
 */

const SECOND = 1_000;
/** Hub speaks every five seconds; this long without a byte is a break, and the screen says so. */
export const SILENCE_MS = 10 * SECOND;
/** Its first word comes at once. A connection that never spoke is held back by something on the way. */
const FIRST_WORD_MS = 5 * SECOND;
/** Nothing for longer than a word takes: the connection is worth another look. */
const DOUBTFUL_MS = 6 * SECOND;
/** Long poll: short of the silence that means a break. */
const WAIT_SECONDS = 7;
const POLL_LIMIT_MS = SILENCE_MS - 500;
/** Between the starts of two polls that had nothing to say: Hub answers at once when too many wait. */
const POLL_GAP_MS = 3 * SECOND;
/** A stream that did not work is tried again this rarely. */
export const POLL_FOR_MS = 10 * 60 * SECOND;
const BREAKS_WITHIN_MS = 60 * SECOND;
/** A hidden tab lets its stream go: Hub keeps four of them a person. */
export const HIDDEN_MS = 60 * SECOND;
const PAUSES_MS = [SECOND, 2 * SECOND, 5 * SECOND, 15 * SECOND] as const;
/** So late a timer slept with the machine or the tab: nobody was silent. */
const SLEPT_MS = 5 * SECOND;

/** What the reader holds, as the stream asks. */
export type FeedAt = Pick<RowsBase, "cursor" | "epoch" | "rights" | "schema" | "build" | "cut">;

export interface FeedPort {
  /** Settles when Hub has ended the stream or `signal` cut it; throws when it did not open or broke. */
  stream(at: FeedAt, onEvent: (event: WbEvent) => void, signal: AbortSignal): Promise<void>;
  /** The same frames: at once when there are any, else after `wait` seconds. */
  poll(at: FeedAt, wait: number, signal: AbortSignal): Promise<readonly WbEvent[]>;
}

/** The page as the stream needs it. */
export interface FeedPage {
  hidden(): boolean;
  /** The tab is seen, comes back from the browser's cache, or the network is here again. Returns the way to stop. */
  onReturn(back: () => void): () => void;
  onHidden(gone: () => void): () => void;
}

/** `up` — Hub speaks. `catching` — a connection is being made. `down` — ten seconds without a byte. */
export type LinkState = "up" | "catching" | "down";

export interface Link {
  state: LinkState;
  /** When Hub was last heard. */
  heardAt: number;
}

export interface FeedOptions {
  port: FeedPort;
  page: FeedPage;
  /** Where to go on from, once it is known: a stream waits while the rows are being asked for anew. */
  at: () => Promise<FeedAt>;
  onEvent: (event: WbEvent) => void;
  onLink: (link: Link) => void;
  /** Nobody is signed in any more. The feed has stopped. */
  onSignedOut: () => void;
  /** This reader is refused. Their session may still be valid, e.g. for the owner outside a preview. */
  onRefused: () => void;
  random?: () => number;
}

export interface Feed {
  stop(): void;
  /** Lets go of this connection and makes another at once, from where `at` says. */
  restart(): void;
  /** The person asks, or came back: no waiting out a pause. */
  again(): void;
}

/** The HTTP status of the SDK's error; null — no answer at all. */
export function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : null;
}

/** Hub is there, and gives this reader no stream. */
const REFUSALS: readonly (number | null)[] = [400, 403, 404];

export function startFeed({ port, page, at, onEvent, onLink, onSignedOut, onRefused, random = Math.random }: FeedOptions): Feed {
  let stopped = false;
  let heardAt = Date.now();
  /** The silence is counted from here: a tab that slept has not been silent to. */
  let countedFrom = heardAt;
  let link: LinkState = "catching";
  let cut: (() => void) | null = null;
  let endPause: (() => void) | null = null;
  let breaks: number[] = [];
  let pollUntil = 0;
  let failures = 0;
  /** Which connection it is: one let go of has no say any more. */
  let round = 0;

  const say = (state: LinkState) => {
    if (stopped || (state === link && state !== "up")) return;
    link = state;
    onLink({ state, heardAt });
  };

  /** Whether the silence has lasted: asked by a timer of its own, whatever the connections are doing. */
  let silence: ReturnType<typeof setTimeout> | undefined;
  const watchSilence = () => {
    clearTimeout(silence);
    const due = countedFrom + SILENCE_MS;
    silence = setTimeout(() => {
      if (Date.now() - due > SLEPT_MS) return returned();
      if (!page.hidden()) say("down");
    }, Math.max(0, due - Date.now()));
  };
  const heard = () => {
    heardAt = Date.now();
    countedFrom = heardAt;
    failures = 0;
    say("up");
    watchSilence();
  };
  /** After a sleep the old connection may be dead without a word, and what is on the screen is as old as the sleep. */
  const returned = () => {
    if (stopped || page.hidden()) return;
    if (Date.now() - heardAt > DOUBTFUL_MS) {
      countedFrom = Date.now();
      if (link !== "down") say("catching");
      watchSilence();
      restart();
    }
    endPause?.();
  };

  const pause = (ms: number) => new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      endPause = null;
      resolve();
    };
    const timer = setTimeout(end, ms);
    endPause = end;
  });
  /** A hidden tab waits here: what changed meanwhile comes when it is seen, in one go. */
  const seen = async () => {
    while (page.hidden() && !stopped) {
      await new Promise<void>((resolve) => {
        endPause = () => {
          endPause = null;
          resolve();
        };
      });
    }
  };

  /** One connection, until it ends. The pause before the next one. */
  async function listen(from: FeedAt): Promise<number> {
    const mine = round;
    const controller = new AbortController();
    const met = { word: false, silent: false, bye: null as number | null, failure: null as unknown };
    cut = () => controller.abort();
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const listenOn = (ms: number) => {
      clearTimeout(quiet);
      const due = Date.now() + ms;
      quiet = setTimeout(() => {
        met.silent = Date.now() - due <= SLEPT_MS;
        controller.abort();
      }, ms);
    };
    listenOn(FIRST_WORD_MS);
    try {
      await port.stream(from, (event) => {
        if (controller.signal.aborted) return;
        met.word = true;
        listenOn(SILENCE_MS);
        heard();
        if (event.t === "bye") met.bye = event.retryMs;
        else onEvent(event);
      }, controller.signal);
    } catch (error) {
      met.failure = error;
    }
    clearTimeout(quiet);
    cut = null;
    if (stopped || round !== mine) return 0;
    if (met.bye !== null) return afterBye(met.bye);
    if (signedOut(met.failure)) return 0;
    const now = Date.now();
    if (met.word) {
      breaks = [...breaks.filter((one) => now - one < BREAKS_WITHIN_MS), now];
      if (breaks.length >= 2) pollUntil = now + POLL_FOR_MS;
    } else if (met.silent) pollUntil = now + POLL_FOR_MS;
    return nextPause(met.failure);
  }

  /** One question of the long poll. The pause before the next one. */
  async function ask(from: FeedAt): Promise<number> {
    const mine = round;
    const controller = new AbortController();
    const startedAt = Date.now();
    cut = () => controller.abort();
    const limit = setTimeout(() => controller.abort(), POLL_LIMIT_MS);
    let events: readonly WbEvent[] = [];
    let failure: unknown = null;
    try {
      events = await port.poll(from, WAIT_SECONDS, controller.signal);
      heard();
    } catch (error) {
      failure = error;
    }
    clearTimeout(limit);
    cut = null;
    if (failure !== null) return stopped || round !== mine || signedOut(failure) ? 0 : nextPause(failure);
    for (const event of events) {
      // The frame before said to begin anew: the rest is of a place that is no more.
      if (stopped || round !== mine) return 0;
      if (event.t === "bye") return afterBye(event.retryMs);
      onEvent(event);
    }
    return events.some((event) => event.t === "rows") ? SECOND : Math.max(0, startedAt + POLL_GAP_MS - Date.now());
  }

  function signedOut(failure: unknown): boolean {
    if (statusOf(failure) !== 401) return false;
    stop();
    onSignedOut();
    return true;
  }

  /** Everybody was told at once, and must not come back at once. */
  const afterBye = (ms: number) => ms + 200 + random() * 1_300;

  function nextPause(failure: unknown): number {
    failures += 1;
    if (statusOf(failure) === 403) onRefused();
    // It will not be otherwise in a second, and nobody has to count ten of silence to know that nothing comes.
    if (REFUSALS.includes(statusOf(failure))) {
      failures = PAUSES_MS.length;
      say("down");
    }
    return PAUSES_MS[Math.min(failures, PAUSES_MS.length) - 1]! + random() * SECOND;
  }

  async function run() {
    watchSilence();
    while (!stopped) {
      await seen();
      if (stopped) return;
      const from = await at();
      if (stopped) return;
      const ms = await (Date.now() < pollUntil ? ask(from) : listen(from));
      if (ms > 0 && !stopped) await pause(ms);
    }
  }

  /** This connection is over, whatever comes of it; the next one is made at once. */
  function restart() {
    round += 1;
    cut?.();
    endPause?.();
  }

  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  const offHidden = page.onHidden(() => {
    clearTimeout(hiddenTimer);
    hiddenTimer = setTimeout(() => {
      if (page.hidden()) restart();
    }, HIDDEN_MS);
  });
  const offReturn = page.onReturn(() => {
    clearTimeout(hiddenTimer);
    returned();
  });

  function stop() {
    stopped = true;
    offHidden();
    offReturn();
    clearTimeout(hiddenTimer);
    clearTimeout(silence);
    cut?.();
    endPause?.();
  }

  void run();
  return { stop, restart, again: returned };
}
