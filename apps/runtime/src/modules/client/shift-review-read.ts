import { setTimeout as delay } from "node:timers/promises";

import type { TeamShiftReviewQuery, TeamShiftReviewResponse, TeamShiftReviewSummaryResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../../bootstrap.ts";
import { replyAbortSignal } from "../../services/analytics-budget.ts";
import type { AuthPrincipal } from "../../services/auth.ts";
import { readReadyReview, readReadyWhole, type ReadyReview } from "../../services/shift-review-ready.ts";
import { readShiftReviewSummary, readTeamShiftReview } from "../../services/shift-review.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import { analyticsRead } from "../analytics-read.ts";

type Asked = [app: AppContext, reply: Parameters<typeof analyticsRead>[1], principal: AuthPrincipal, query: TeamShiftReviewQuery];

/**
 * A change on its way into the rows is there within a second; the review itself takes longer than that to compute. Looked for
 * again after each of these, and no more. By the clock and not by the feed's word: that comes with any row of anybody's.
 */
const LOOKS_AFTER_MS = [100, 250, 500];

/**
 * What `cut` takes of the ready review, whose one read the whole and its parts share when they are asked at once. It is read
 * on the statistics' own connections, a few at a time, and one nobody waits for any more is called off before its turn: a
 * pointer going down a list of shifts asks for each of them. While it settles, its turn is another's.
 */
async function ready<T>([app, reply, principal, { userId, at }]: Asked, cut: (review: ReadyReview, pageScope: number[] | undefined) => T | Promise<T | "settling" | null>): Promise<T | null> {
  requireTeamReader(principal);
  const pageScope = await teamPagesFor(app, principal);
  const gone = replyAbortSignal(reply);
  try {
    for (const pause of [...LOOKS_AFTER_MS, null]) {
      const review = await analyticsRead(app, reply, { op: "readyShiftReview", lane: "fast", principal, pageScope, query: { userId, at } },
        (analyticsApp) => readReadyReview(analyticsApp, principal, { userId, at }, pageScope));
      const found = review === null || review === "settling" ? review : await cut(review, pageScope);
      if (found !== "settling") return found;
      // Whoever has left waits no longer: the next look refuses them.
      if (pause !== null) await delay(pause, undefined, { signal: gone.signal }).catch(() => undefined);
    }
    return null;
  } finally {
    gone.dispose();
  }
}

// Only callers sharing the same checked summary can share the whole. Even at an
// unchanged content hash the summary contains freshly read figures and neighbours.
const checked = new WeakMap<ReadyReview, number>();
let sequence = 0;
function checkedId(review: ReadyReview): number {
  const id = checked.get(review);
  if (id !== undefined) return id;
  checked.set(review, ++sequence);
  return sequence;
}

/** The review behind `teamShiftReview` and what is cut from it: the ready one while it stands, else computed. */
export async function sharedShiftReview(...asked: Asked): Promise<TeamShiftReviewResponse> {
  const [app, reply, principal, { userId, at }] = asked;
  return await ready(asked, (review, pageScope) => analyticsRead(app, reply, {
    op: "readyShiftReviewWhole", lane: "fast", principal, pageScope, query: { userId, at, checked: checkedId(review) },
  }, (analyticsApp) => readReadyWhole(analyticsApp, review))) ?? computedShiftReview(...asked);
}

/** Its first screen, the same way: no conversation is read for it. */
export async function sharedShiftReviewSummary(...asked: Asked): Promise<TeamShiftReviewSummaryResponse> {
  const [app, reply, principal, query] = asked;
  return await ready(asked, (review) => review.summary)
    ?? readShiftReviewSummary(app, principal, query, { review: (one) => computedShiftReview(app, reply, principal, one) });
}

/**
 * The review computed now: asked at once by one reader, the whole and its parts share the computation. The key is the
 * shift and effective pages: a part's own question (a chat, the words looked for) is answered from the review after it.
 */
async function computedShiftReview(...[app, reply, principal, { userId, at }]: Asked): Promise<TeamShiftReviewResponse> {
  requireTeamReader(principal);
  const pageScope = await teamPagesFor(app, principal);
  return analyticsRead(app, reply, { op: "teamShiftReview", lane: "heavy", principal, pageScope, query: { userId, at } },
    (analyticsApp) => readTeamShiftReview(analyticsApp, principal, { userId, at }, { holdTalk: true, pageCeiling: pageScope }));
}
