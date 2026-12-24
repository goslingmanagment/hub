import { parseWbNeed, type WbEvent, type WbHealth, type WbNeed, type WbRowsAnswer } from "@agency_hub_core/shared";
import type { FeedPage, Link } from "./feed.js";
import type { RowsQuery } from "./load.js";
import { RowsTab, type HeldFeed, type RowsHost } from "./tab.js";

/**
 * Workboard's rows in the extension's frame. The extension's background holds the one stream of the browser and hands over
 * what comes (`rows:*`, protocol 3): the whole narrow answer first and after every gap, then each event as Hub sent it. The
 * same memory and the same builders as a tab of Workboard (`RowsTab`); only where the words come from is another.
 *
 * What the narrow answer has not (an order's card, an older report) is «absent» at once: the screen asks Hub as before.
 */

/** The extension → the frame. */
export type RowsWord =
  | { t: "rows:snapshot"; state: WbRowsAnswer }
  | { t: "rows:event"; event: WbEvent }
  /** No rows here, or not any more: the screens ask as before. A snapshot may still come later. */
  | { t: "rows:off" }
  /** How the background's connection with Hub stands. */
  | ({ t: "rows:link" } & Link);
/** The frame → the extension. */
export type RowsAsk = { t: "rows:subscribe"; cursor: null; epoch: null } | { t: "rows:resync" };

const SECOND = 1_000;
/** An open screen waits so long for the first rows, then it asks as before; they take over when they come. */
const PATIENCE_MS = SECOND;
const RESYNC_GAP_MS = SECOND;
/** Told to begin anew by Hub, the extension reads everything by itself: its answer is waited for before it is asked. */
const ITS_OWN_MS = 3 * SECOND;
const ANSWER_MS = 10 * SECOND;

export interface FramedRowsOptions extends Pick<RowsHost, "onChanges" | "onLink" | "onSignedOut"> {
  page: FeedPage;
  post: (ask: RowsAsk) => void;
  /** Where the screens take the rows from; null — they ask Hub. */
  put: (tab: RowsTab | null) => void;
  /** The rows this document's code reads (`WbRowsState.schema`); null — not known, the first ones are believed. */
  schema: number | null;
  /** The rows are of another build of Workboard than this document, which does not read them. */
  onOtherBuild: (build: string) => void;
}

export interface FramedRows {
  hear: (word: RowsWord) => void;
  /** A screen is opened. */
  opened: () => void;
  /** Another person, or nobody: nothing of what is here may be seen. */
  forget: () => void;
}

export function followFramedRows({ post, page, put, schema, onChanges, onLink, onSignedOut, onOtherBuild }: FramedRowsOptions): FramedRows {
  let tab: RowsTab | null = null;
  let toTab: Parameters<HeldFeed>[0] | null = null;
  let link: Link | null = null;
  /** The latest whole answer, without its rows, and as it is while nobody has taken it. */
  let last: WbRowsAnswer | null = null;
  let held: WbRowsAnswer | null = null;
  let taker: { take: (state: WbRowsAnswer) => void; refuse: (why: Error) => void } | null = null;
  let events: WbEvent[] = [];
  let telling = false;
  /** The word heard last: a gap in the changes only the tab sees, anything else the extension acts on itself. */
  let heard: WbEvent["t"] | null = null;
  let askedAt = Number.NEGATIVE_INFINITY;
  let waited = false;
  let ahead = 0;
  let health: WbHealth | null = null;

  /** Everything there is: what the extension has sent, else what it will. */
  const whole = () => new Promise<WbRowsAnswer>((resolve, reject) => {
    if (held !== null) {
      resolve(held);
      held = null;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      clearTimeout(timer);
      taker = null;
    };
    taker = { take: (state) => { end(); resolve(state); }, refuse: (why) => { end(); reject(why); } };
    // The first one comes for the subscription.
    if (last === null) return;
    timer = setTimeout(() => {
      askedAt = Date.now();
      post({ t: "rows:resync" });
      timer = setTimeout(() => taker?.refuse(new Error("The extension gave no rows")), ANSWER_MS);
    }, Math.max(heard === "rows" ? 0 : ITS_OWN_MS, askedAt + RESYNC_GAP_MS - Date.now()));
  });

  const ask = async ({ tier, need = [] }: RowsQuery): Promise<WbRowsAnswer> => (tier !== undefined ? whole() : {
    ...last!, now: new Date(Date.now() + ahead).toISOString(), health: health!,
    sets: [], absent: need.map(parseWbNeed).filter((one): one is WbNeed => one !== null),
  });

  /** In their order, each once the memory it is a change of is in place. */
  const tell = async (feed: Parameters<HeldFeed>[0]) => {
    if (telling) return;
    telling = true;
    while (events.length > 0) {
      await feed.at();
      if (toTab !== feed) return;
      const event = events.shift();
      if (event === undefined) break;
      heard = event.t;
      feed.onEvent(event);
    }
    telling = false;
  };

  const feed: HeldFeed = (options) => {
    toTab = options;
    if (link !== null) options.onLink(link);
    const nothing = () => undefined;
    return { stop: nothing, restart: nothing, again: nothing };
  };

  /** The screens ask Hub from here on. */
  const leave = () => {
    tab?.stop();
    tab = null;
    toTab = null;
    last = null;
    held = null;
    events = [];
    telling = false;
    taker?.refuse(new Error("No rows here"));
    put(null);
  };

  const begin = (first: WbRowsAnswer | null) => {
    const mine: RowsTab = new RowsTab({
      ask, port: feed, page, onChanges, onLink,
      // There is nothing beside what the extension gives.
      onceDrawn: () => undefined,
      onOtherBuild: () => { if (tab === mine) leave(); },
      onNothing: () => { if (tab === mine) leave(); },
      onSignedOut: () => {
        if (tab !== mine) return;
        leave();
        onSignedOut();
      },
    });
    tab = mine;
    mine.start(first);
  };

  const take = (state: WbRowsAnswer) => {
    // Whatever was said before it is in it.
    events = [];
    last = { ...state, rows: [] };
    ahead = Date.parse(state.now) - Date.now();
    health = state.health;
    if (schema !== null && state.schema !== schema) {
      leave();
      return onOtherBuild(state.build);
    }
    if (tab === null) {
      begin(state);
      return put(tab);
    }
    const mine = tab;
    if (mine.store.base === null) {
      // The screens may be asking Hub already: they turn to the rows once these are in place.
      const stop = mine.store.watch({
        kinds: () => new Set(),
        wake: () => {
          stop();
          if (tab === mine) put(mine);
        },
      });
    }
    if (taker !== null) return taker.take(state);
    held = state;
    toTab?.onEvent({ t: "resync", why: "lost" });
  };

  begin(null);
  put(tab);
  post({ t: "rows:subscribe", cursor: null, epoch: null });

  return {
    hear(word) {
      switch (word.t) {
        case "rows:snapshot":
          return take(word.state);
        case "rows:event": {
          const { event } = word;
          if ("now" in event) ahead = Date.parse(event.now) - Date.now();
          if ("health" in event) health = event.health;
          if (toTab === null) return;
          events.push(event);
          return void tell(toTab);
        }
        case "rows:off":
          return leave();
        case "rows:link":
          link = { state: word.state, heardAt: word.heardAt };
          return toTab?.onLink(link);
      }
    },
    opened() {
      if (waited) return;
      waited = true;
      setTimeout(() => { if (tab !== null && tab.store.base === null) put(null); }, PATIENCE_MS);
    },
    forget: leave,
  };
}
