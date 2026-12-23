import { shiftReviewMedian as median } from "@agency_hub_core/contracts";
import type { ShiftQuality } from "./metrics";

/** The team's usual shift for the period: the medians of its shifts. */
export interface TeamNorms {
  replyMedianSeconds: number | null;
  unansweredAtEnd: number | null;
  aiUneditedShare: number | null;
}

export const NO_NORMS: TeamNorms = { replyMedianSeconds: null, unansweredAtEnd: null, aiUneditedShare: null };

export function normsOfQuality(known: readonly ShiftQuality[]): TeamNorms {
  return {
    replyMedianSeconds: median(known.flatMap((one) => (one.replyMedianSeconds === null ? [] : [one.replyMedianSeconds]))),
    unansweredAtEnd: median(known.map((one) => one.unansweredAtEnd)),
    aiUneditedShare: median(known.flatMap((one) => (one.aiUneditedShare === null ? [] : [one.aiUneditedShare]))),
  };
}

/** Rules of a quiet mark (one calm colour, no grading): a shift far from the team's usual. */
export const OUTLIER = {
  /** Answers twice as slow as the team's usual shift, and slower than the owner's norm («5–10 минут», its upper end). */
  replyTimes: 2,
  replyFloorSeconds: 10 * 60,
  /** Twice as many fans left waiting, and at least this many. */
  unansweredTimes: 2,
  unansweredFloor: 3,
  /** «ИИ без правки» this far above the team's usual (percentage points), and at least half of the texts. */
  aiAbovePoints: 0.25,
  aiFloor: 0.5,
} as const;

export function slowReply(quality: ShiftQuality, norms: TeamNorms): boolean {
  const value = quality.replyMedianSeconds;
  return (
    value !== null &&
    norms.replyMedianSeconds !== null &&
    value >= OUTLIER.replyFloorSeconds &&
    value >= norms.replyMedianSeconds * OUTLIER.replyTimes
  );
}

export function manyUnanswered(quality: ShiftQuality, norms: TeamNorms): boolean {
  return (
    norms.unansweredAtEnd !== null &&
    quality.unansweredAtEnd >= OUTLIER.unansweredFloor &&
    quality.unansweredAtEnd >= Math.max(1, norms.unansweredAtEnd) * OUTLIER.unansweredTimes
  );
}

export function muchAi(quality: ShiftQuality, norms: TeamNorms): boolean {
  const value = quality.aiUneditedShare;
  return (
    value !== null &&
    norms.aiUneditedShare !== null &&
    value >= OUTLIER.aiFloor &&
    value >= norms.aiUneditedShare + OUTLIER.aiAbovePoints
  );
}
