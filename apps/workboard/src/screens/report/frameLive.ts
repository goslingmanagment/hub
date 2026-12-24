import { focusManager } from "@tanstack/react-query";
import type { WorkboardLiveQuery, WorkboardLiveResponse, WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { isLiveUnsupported, LIVE_MAX_FAILURES, liveErrorStatus } from "../../shared/live.js";

/**
 * The live channel of the extension's «Отчёт». The released extension counts a request of three seconds as a slow Hub,
 * so the frame never waits for a change: it asks what changed every four seconds, always `wait=0`, and only while it is
 * seen (the extension folds the frame to nothing and keeps it loaded). A Hub without the door, or with it switched off,
 * is asked once: the board's own timers do the rest.
 */

export const FRAME_LIVE_EVERY_MS = 4_000;
/** After failures in a row (a deploy). */
export const FRAME_LIVE_SLOW_MS = 15_000;

/**
 * Folded, the board asks Hub nothing by itself: the browser calls such a frame visible, so its reads' timers (data.ts
 * `pollOf`) are told to stop as in a hidden tab, and go on once it is seen. Only the timers: a read or a write on its way
 * goes on. `watch` — `watchFrameSeen` (shared/frame.tsx).
 */
export function quietWhileFolded<Place extends { stop: () => void }>(watch: (onChange: (seen: boolean) => void) => Place): Place {
  const place = watch((seen) => focusManager.setFocused(seen ? undefined : false));
  return {
    ...place,
    stop: () => {
      place.stop();
      focusManager.setFocused(undefined);
    },
  };
}

export interface FrameLive {
  /** Now, for a frame opened again: what changed since the last answer; null — not known (no channel, no answer). */
  check: () => Promise<readonly WorkboardLiveTopic[] | null>;
  stop: () => void;
}

export function startFrameLive({ ask, seen, onReady, onChanged, onActive }: {
  ask: (query: Partial<WorkboardLiveQuery>) => Promise<WorkboardLiveResponse>;
  seen: () => boolean;
  /**
   * The channel has its first cursor. That answer names no change, and a board read before it was asked (`askedAt`) may
   * miss one. Once; never when `check` took that answer: its caller hears null and reads the board.
   */
  onReady: (askedAt: number) => void;
  /** What a turn of its own found; what `check` found goes to its caller alone. */
  onChanged: (topics: readonly WorkboardLiveTopic[]) => void;
  onActive: (active: boolean) => void;
}): FrameLive {
  let since: string | undefined;
  let failures = 0;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking: Promise<readonly WorkboardLiveTopic[] | null> | null = null;
  /** `check` waits for the answer on its way. */
  let claimed = false;
  /** When the request that brought the first cursor left; null — none has, or it was told already. */
  let readyFrom: number | null = null;

  async function once(): Promise<readonly WorkboardLiveTopic[] | null> {
    const first = since === undefined;
    const askedAt = Date.now();
    try {
      const answer = await ask({ ...(since === undefined ? {} : { since }), wait: 0 });
      if (over) return null;
      since = answer.cursor;
      failures = 0;
      onActive(true);
      if (first) readyFrom = askedAt;
      return first ? null : answer.changed;
    } catch (error) {
      if (over) return null;
      failures += 1;
      const status = liveErrorStatus(error);
      if (isLiveUnsupported(status) || status === 401) stop();
      else if (failures >= LIVE_MAX_FAILURES) onActive(false);
      return null;
    }
  }

  function request() {
    asking ??= once().finally(() => { asking = null; });
    return asking;
  }

  function plan() {
    clearTimeout(timer);
    if (!over) timer = setTimeout(() => void turn(), failures >= LIVE_MAX_FAILURES ? FRAME_LIVE_SLOW_MS : FRAME_LIVE_EVERY_MS);
  }

  async function turn() {
    if (seen() && asking === null) {
      claimed = false;
      const topics = await request();
      const askedAt = readyFrom;
      readyFrom = null;
      if (!over && !claimed) {
        if (askedAt !== null) onReady(askedAt);
        else if (topics !== null && topics.length > 0) onChanged(topics);
      }
    }
    plan();
  }

  function stop() {
    if (over) return;
    over = true;
    clearTimeout(timer);
    onActive(false);
  }

  void turn();
  return {
    async check() {
      if (over) return null;
      claimed = true;
      const topics = await request();
      readyFrom = null;
      plan();
      return topics;
    },
    stop,
  };
}

/** The same where the frame is given Workboard's rows (shared/rows/framed.ts): their stream says what changed, nothing is asked. */
export function followTopics({ hear, seen, onChanged }: {
  hear: (listener: (topics: readonly WorkboardLiveTopic[]) => void) => () => void;
  seen: () => boolean;
  onChanged: (topics: readonly WorkboardLiveTopic[]) => void;
}): FrameLive {
  let owed: WorkboardLiveTopic[] = [];
  const stop = hear((topics) => {
    if (seen()) onChanged(topics);
    else owed.push(...topics);
  });
  return {
    async check() {
      const topics = owed;
      owed = [];
      return topics;
    },
    stop,
  };
}
