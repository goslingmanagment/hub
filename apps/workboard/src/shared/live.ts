import { useSyncExternalStore } from "react";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { WorkboardLiveQuery, WorkboardLiveResponse, WorkboardLiveTopic } from "@agency_hub_core/contracts";

/**
 * Workboard's live channel, the tab's half (contracts, routes-workboard-live.ts): a long poll says WHICH topics the
 * reader sees changed, never the data; the screens on the page then read again what they show, as they always did.
 * While it answers, every screen's own timer is only a safety net of five minutes (`useLivePollInterval`); once it does
 * not (the switch is off, Hub is away, a frame), the timers are what they were.
 *
 * Without Hub's client here: app/useLiveBridge.ts runs it in Workboard's frame, tests/workboard-live-client.test.ts
 * with a fake one. The extension's frame never waits: it has a loop of its own (screens/report/frameLive.ts).
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

// ─────────────────────────────────────────────────────────── Whether the channel is healthy

interface LiveState {
  active: boolean;
  /** Hub serves another build of Workboard than this tab met first; null — the same. */
  staleBuild: string | null;
}

let state: LiveState = { active: false, staleBuild: null };
const listeners = new Set<() => void>();

function setState(next: Partial<LiveState>): void {
  const merged = { ...state, ...next };
  if (merged.active === state.active && merged.staleBuild === state.staleBuild) return;
  state = merged;
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const isActive = () => state.active;
const staleBuild = () => state.staleBuild;

export const setLiveActive = (active: boolean): void => setState({ active });
export const setStaleBuild = (build: string | null): void => setState({ staleBuild: build });

/** How often a screen asks by itself while the channel is healthy: for what the channel does not watch. */
export const LIVE_SAFETY_MS = 5 * MINUTE;

/** The timer of a read now. In a component `useLivePollInterval`: it hears the channel come and go. */
export function liveRefetchInterval(legacyMs: number): number {
  return state.active ? Math.max(LIVE_SAFETY_MS, legacyMs) : legacyMs;
}

/** `refetchInterval` of a screen's read: `legacyMs` without the channel, five minutes with it. */
export function useLivePollInterval(legacyMs: number): number {
  return useSyncExternalStore(subscribe, isActive, () => false) ? Math.max(LIVE_SAFETY_MS, legacyMs) : legacyMs;
}

export function useStaleBuild(): string | null {
  return useSyncExternalStore(subscribe, staleBuild, () => null);
}

// ─────────────────────────────────────────────────────────── Which reads a topic is in

interface TopicRule {
  /** The beginning of the query key; the longest one that fits a key is its rule. */
  key: QueryKey;
  topics: readonly WorkboardLiveTopic[];
  /**
   * A dear read (the team's numbers, a ledger's answer): on a change it is read again no more often than this. The change
   * is not lost, it waits.
   */
  every?: number;
}

const NUMBERS_EVERY = 2 * MINUTE;
/** As long as Hub's own memory keeps them. */
const SALES_TABS_EVERY = 3 * MINUTE;

/**
 * Every read the channel wakes. A read that is not here lives by its own timer: what the channel does not watch (notes,
 * settings, «Обучение»), a review and a chat open in «Источники» with their own quick polls, the ledger's payout calculation
 * (its answer must not change under the person who copies it).
 */
export const TOPIC_RULES: readonly TopicRule[] = [
  { key: ["me"], topics: ["people"] },
  { key: ["matters"], topics: ["matters", "customs"] },
  { key: ["matters", "nav"], topics: ["matters", "customs", "people"] },
  { key: ["account", "start"], topics: ["people", "shifts"] },
  // «Сегодня»
  { key: ["today", "day"], topics: ["shifts", "report", "customs", "people"] },
  { key: ["today", "shifts"], topics: ["sales", "shifts", "report", "people"] },
  { key: ["today", "numbers"], topics: ["sent", "shifts"], every: NUMBERS_EVERY },
  { key: ["today", "pots"], topics: ["sales"], every: MINUTE },
  { key: ["shift-live"], topics: ["sent", "shifts", "sales"] },
  // «Смены», «Мои смены», «Отчёты»
  { key: ["team", "shift-sales"], topics: ["sales", "shifts", "report", "people"] },
  { key: ["team", "chatter-numbers"], topics: ["sent", "shifts"], every: NUMBERS_EVERY },
  { key: ["shifts", "numbers"], topics: ["sent", "shifts"], every: NUMBERS_EVERY },
  { key: ["shifts", "now"], topics: ["sales", "shifts", "sent"], every: 30 * SECOND },
  { key: ["shifts", "now-numbers"], topics: ["sent", "shifts"], every: MINUTE },
  { key: ["shifts", "report-notes"], topics: ["sales", "report"], every: MINUTE },
  { key: ["my-shifts"], topics: ["sales", "shifts", "report"] },
  { key: ["my-shifts", "numbers"], topics: ["sent", "shifts"], every: NUMBERS_EVERY },
  { key: ["my-shifts", "report-notes"], topics: ["sales", "report"], every: MINUTE },
  { key: ["my-shifts", "money"], topics: ["report"], every: MINUTE },
  { key: ["shift-reports"], topics: ["sales", "shifts", "report"], every: 30 * SECOND },
  { key: ["report"], topics: ["sales", "shifts", "report"] },
  { key: ["review", "report"], topics: ["sales", "report"] },
  { key: ["review", "own-report"], topics: ["sales", "report"] },
  // «Команда»
  { key: ["people"], topics: ["people"] },
  { key: ["people", "summary"], topics: ["sales", "shifts", "report", "people"], every: MINUTE },
  { key: ["people", "person-shifts"], topics: ["sales", "shifts", "report", "people"], every: MINUTE },
  { key: ["people", "stats"], topics: ["sales"], every: NUMBERS_EVERY },
  { key: ["team", "newcomers"], topics: ["people", "shifts"], every: MINUTE },
  { key: ["team", "users"], topics: ["people"] },
  { key: ["team-swaps"], topics: ["people"] },
  // «Ждут вас»
  { key: ["team-questions"], topics: ["matters"] },
  { key: ["decisions", "sale-questions"], topics: ["sales", "matters"], every: MINUTE },
  { key: ["decisions", "held"], topics: ["matters"] },
  { key: ["sale-claims"], topics: ["sales", "matters"] },
  { key: ["reversal-deductions"], topics: ["sales", "matters"] },
  // «Кастомы», «Продажи», «Общаки», «Пульс»
  { key: ["customOrders"], topics: ["customs"] },
  { key: ["customOrder"], topics: ["customs"] },
  { key: ["sales"], topics: ["sales"], every: SALES_TABS_EVERY },
  { key: ["sales", "list"], topics: ["sales"] },
  { key: ["pots"], topics: ["sales"], every: MINUTE },
  { key: ["pot"], topics: ["sales"], every: MINUTE },
  { key: ["fanPulsePages"], topics: ["pulse"], every: 30 * SECOND },
  { key: ["fanPulseList"], topics: ["pulse", "sent"], every: 30 * SECOND },
  { key: ["fanSources"], topics: ["pulse", "sent"], every: MINUTE },
  { key: ["fanSourceList"], topics: ["pulse", "sent"], every: 10 * SECOND },
];

const startsWith = (key: QueryKey, start: QueryKey) => start.every((part, index) => key[index] === part);

const byRoot = new Map<unknown, TopicRule[]>();
for (const rule of TOPIC_RULES) {
  const root = rule.key[0];
  const rows = byRoot.get(root) ?? [];
  rows.push(rule);
  byRoot.set(root, rows);
}

export function topicRuleOf(key: QueryKey): TopicRule | null {
  let found: TopicRule | null = null;
  for (const rule of byRoot.get(key[0]) ?? []) {
    if (startsWith(key, rule.key) && (found === null || rule.key.length > found.key.length)) found = rule;
  }
  return found;
}

/** A read with a screen's numbers in it, not the frame's own (who is signed in, the menu). */
export function isScreenRead(key: QueryKey): boolean {
  return topicRuleOf(key) !== null && !startsWith(key, ["me"]) && !startsWith(key, ["matters", "nav"]) && !startsWith(key, ["account"]);
}

export interface TopicRefresher {
  /** An answer of the channel, also one with nothing changed: what waited its turn is looked at again. */
  refresh: (changed: readonly WorkboardLiveTopic[]) => void;
}

/**
 * Reads again what changed: the reads on screen at once, the rest when they are next opened. A read on its way began
 * before the change and is not cut short, and a dear one has its pace (`every`): both are owed, and paid at a later
 * answer. A hidden tab reads nothing until it is seen.
 */
export function createTopicRefresher(client: QueryClient, options: { hidden: () => boolean; now?: () => number }): TopicRefresher {
  const now = options.now ?? Date.now;
  /** The reads (`queryHash`) that changed and were not read again yet. */
  const owed = new Map<string, TopicRule>();
  const cache = client.getQueryCache();
  return {
    refresh(changed) {
      // A heartbeat normally has no changes. Revisit only reads already waiting for their turn.
      if (changed.length > 0) {
        for (const query of cache.getAll()) {
          const rule = topicRuleOf(query.queryKey);
          if (rule?.topics.some((topic) => changed.includes(topic))) owed.set(query.queryHash, rule);
        }
      }
      if (owed.size === 0 || options.hidden()) return;
      const due = new Set<string>();
      for (const [hash, rule] of owed) {
        const query = cache.get(hash);
        if (query) {
          const ripe = query.state.fetchStatus !== "fetching" && now() - query.state.dataUpdatedAt >= (rule.every ?? 0);
          if (query.isActive() && !ripe) continue;
          due.add(hash);
        }
        owed.delete(hash);
      }
      if (due.size > 0) void client.invalidateQueries({ refetchType: "active", predicate: (query) => due.has(query.queryHash) });
    },
  };
}

// ─────────────────────────────────────────────────────────── The long poll

/** A visible tab waits 10 s and gives up on its own at 12.5: a silent break is noticed before 15 s have passed. */
export const LIVE_WAIT = { visible: { wait: 10, abortMs: 12_500 }, hidden: { wait: 25, abortMs: 27_500 } } as const;
/** Between the starts of two requests: Hub answers at once when too many wait. */
export const LIVE_MIN_GAP_MS = 2 * SECOND;
export const LIVE_BACKOFF_MS = [1 * SECOND, 2 * SECOND, 5 * SECOND, 15 * SECOND] as const;
/** This many failures in a row: the screens' own timers again. */
export const LIVE_MAX_FAILURES = 3;
/** The switch is off (or this Hub has no such door): asked again this rarely. */
export const LIVE_OFF_RETRY_MS = 5 * MINUTE;

/** Hub answers these when there is no channel for the caller; a retry in a second changes nothing. */
export const isLiveUnsupported = (status: number | null): boolean => status === 400 || status === 403 || status === 404;

/** The HTTP status of the SDK's error; null — no answer at all (the network, an abort). */
export function liveErrorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : null;
}

export interface LivePollOptions {
  ask: (query: Partial<WorkboardLiveQuery>, signal: AbortSignal) => Promise<WorkboardLiveResponse>;
  page: {
    hidden: () => boolean;
    /** Calls back each time the page is seen again; returns the way to stop. */
    onVisible: (seen: () => void) => () => void;
  };
  onAnswer: (answer: WorkboardLiveResponse) => void;
  onActive: (active: boolean) => void;
  /**
   * Milliseconds from the navigation to the first numbers, once they are painted. The cursor is taken before that, so no
   * change between the two is missed: the figure goes with the first request that has it.
   */
  openMs?: () => number | undefined;
  /** First answer already embedded in the HTML page (`consumeBootLive`): seeds `since` without an extra RTT. */
  initial?: WorkboardLiveResponse | null | undefined;
}

/** Runs until stopped. */
export function startLivePoll({ ask, page, onAnswer, onActive, openMs, initial }: LivePollOptions): () => void {
  let stopped = false;
  let request: AbortController | null = null;
  /** The request on its way is a hidden tab's: seeing the tab again cuts it short. */
  let hiddenRequest = false;
  let seenAgain = false;
  let endSleep: (() => void) | null = null;
  let mayWake = false;

  const sleep = (ms: number, wakeable: boolean) => new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      endSleep = null;
      resolve();
    };
    const timer = setTimeout(end, ms);
    mayWake = wakeable;
    endSleep = end;
  });

  const offVisible = page.onVisible(() => {
    if (request !== null && hiddenRequest) {
      seenAgain = true;
      request.abort();
    } else if (mayWake) endSleep?.();
  });

  async function run() {
    let since: string | undefined = initial?.cursor;
    if (initial != null) {
      onActive(true);
      onAnswer(initial);
    }
    let failures = 0;
    let openSaid = false;
    let startedAt = Number.NEGATIVE_INFINITY;
    let pause = 0;
    let off = false;
    while (!stopped) {
      if (pause > 0) await sleep(pause, !off);
      const gap = startedAt + LIVE_MIN_GAP_MS - Date.now();
      if (gap > 0 && !stopped) await sleep(gap, false);
      if (stopped) return;

      const { wait, abortMs } = page.hidden() ? LIVE_WAIT.hidden : LIVE_WAIT.visible;
      const open: number | undefined = openSaid ? undefined : openMs?.();
      const controller = new AbortController();
      const limit = setTimeout(() => controller.abort(), abortMs);
      request = controller;
      hiddenRequest = wait === LIVE_WAIT.hidden.wait;
      seenAgain = false;
      startedAt = Date.now();
      let answer: WorkboardLiveResponse | null = null;
      let failure: unknown = null;
      try {
        answer = await ask({ ...(since === undefined ? {} : { since }), wait, ...(open === undefined ? {} : { open }) }, controller.signal);
      } catch (error) {
        failure = error;
      }
      clearTimeout(limit);
      request = null;
      if (stopped) return;

      if (answer !== null) {
        since = answer.cursor;
        openSaid ||= open !== undefined;
        failures = 0;
        pause = 0;
        off = false;
        onActive(true);
        onAnswer(answer);
        continue;
      }
      if (seenAgain) {
        pause = 0;
        continue;
      }
      const status = liveErrorStatus(failure);
      if (status === 401) {
        // Signed out: Hub's client is already on its way to the sign-in.
        onActive(false);
        return;
      }
      off = isLiveUnsupported(status);
      if (off) {
        if (status === 400) since = undefined;
        onActive(false);
        pause = LIVE_OFF_RETRY_MS;
        continue;
      }
      failures += 1;
      if (failures >= LIVE_MAX_FAILURES) onActive(false);
      pause = LIVE_BACKOFF_MS[Math.min(failures, LIVE_BACKOFF_MS.length) - 1]!;
    }
  }
  void run();

  return () => {
    stopped = true;
    offVisible();
    request?.abort();
    endSleep?.();
    onActive(false);
  };
}

// ─────────────────────────────────────────────────────────── A new build

/** Says each time whether Hub's build is another than the first one this tab met: that build, else null. */
export function createBuildWatch(): (build: string) => string | null {
  let own: string | null = null;
  return (build) => {
    own ??= build;
    return build === own ? null : build;
  };
}

/** The part of `window` used here (a fake one in tests). */
export interface BuildWindow {
  history: Pick<History, "state" | "replaceState">;
  location: Pick<Location, "reload">;
}

/**
 * Loads the page anew for `build`, once per place in the history: the build is written there first, so a reload that did
 * not bring it (a cache on the way) is not tried again. Returns whether it reloads.
 */
export function reloadForBuild(win: BuildWindow, build: string): boolean {
  const kept = win.history.state as { wbBuild?: unknown } | null;
  if (kept?.wbBuild === build) return false;
  win.history.replaceState({ ...kept, wbBuild: build }, "");
  win.location.reload();
  return true;
}
