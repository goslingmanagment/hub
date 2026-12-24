import type { TeamShiftReviewQuery, TeamShiftReviewResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../../bootstrap.ts";
import type { AuthPrincipal } from "../../services/auth.ts";
import { readReadyReview } from "../../services/shift-review-ready.ts";
import { readTeamShiftReview } from "../../services/shift-review.ts";
import { requireTeamReader } from "../../services/teams.ts";
import { analyticsRead } from "../analytics-read.ts";

/** The review behind `teamShiftReview` and what is cut from it: the ready one while it stands, else computed. */
export async function sharedShiftReview(...asked: Parameters<typeof computedShiftReview>): Promise<TeamShiftReviewResponse> {
  const [app, , principal, query] = asked;
  return await readReadyReview(app, principal, query) ?? computedShiftReview(...asked);
}

/**
 * The review computed now: asked at once by one reader, the whole and its parts share the computation. The key is the
 * shift alone: a part's own question (a chat, the words looked for) is answered from the review after it.
 */
export function computedShiftReview(
  app: AppContext, reply: Parameters<typeof analyticsRead>[1], principal: AuthPrincipal, { userId, at }: TeamShiftReviewQuery,
): Promise<TeamShiftReviewResponse> {
  requireTeamReader(principal);
  return analyticsRead(app, reply, { op: "teamShiftReview", lane: "heavy", principal, query: { userId, at } },
    (analyticsApp) => readTeamShiftReview(analyticsApp, principal, { userId, at }, { holdTalk: true }));
}
