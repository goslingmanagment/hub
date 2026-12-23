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

export interface FrameLive {
  /** Now, for a frame opened again: what changed since the last answer; null — not known (no channel, no answer). */
  check: () => Promise<readonly WorkboardLiveTopic[] | null>;
  stop: () => void;
}

export function startFrameLive({ ask, seen, onChanged, onActive }: {
  ask: (query: Partial<WorkboardLiveQuery>) => Promise<WorkboardLiveResponse>;
  seen: () => boolean;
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

  async function once(): Promise<readonly WorkboardLiveTopic[] | null> {
    const first = since === undefined;
    try {
      const answer = await ask({ ...(since === undefined ? {} : { since }), wait: 0 });
      if (over) return null;
      since = answer.cursor;
      failures = 0;
      onActive(true);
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
      if (!over && !claimed && topics !== null && topics.length > 0) onChanged(topics);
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
      plan();
      return topics;
    },
    stop,
  };
}
