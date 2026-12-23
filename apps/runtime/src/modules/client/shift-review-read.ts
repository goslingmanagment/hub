import type { TeamShiftReviewQuery, TeamShiftReviewResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../../bootstrap.ts";
import type { AuthPrincipal } from "../../services/auth.ts";
import { readTeamShiftReview } from "../../services/shift-review.ts";
import { requireTeamReader } from "../../services/teams.ts";
import { analyticsRead } from "../analytics-read.ts";
import { shiftReviewKeep } from "../kept.ts";

/**
 * The one review behind `teamShiftReview` and its three parts: asked at once by one reader, they share its computation.
 * The key is the shift alone: a part's own question (a chat, the words looked for) is answered from the review after it.
 */
export async function sharedShiftReview(
  app: AppContext, reply: Parameters<typeof analyticsRead>[1], principal: AuthPrincipal, { userId, at }: TeamShiftReviewQuery,
): Promise<TeamShiftReviewResponse> {
  requireTeamReader(principal);
  const keep = await shiftReviewKeep(app);
  return analyticsRead(app, reply, { op: "teamShiftReview", lane: "heavy", principal, query: { userId, at } },
    (analyticsApp) => readTeamShiftReview(analyticsApp, principal, { userId, at }, { keep }));
}
