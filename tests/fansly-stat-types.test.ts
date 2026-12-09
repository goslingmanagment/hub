import { describe, expect, it } from "vitest";

import {
  FANSLY_STAT_LABEL_VERSION,
  isKnownProfileStatType,
  profileStatLabel,
} from "../packages/shared/src/fansly-stat-types.ts";

// Fansly's profile stat codes: the family by the tens, the member by the last digit, and
// a new member of a known family never absorbed into it.

describe("profile stat labels", () => {
  it("names the timeline and the direct landing families, both members", () => {
    expect(profileStatLabel(10000)).toBe("direct_timeline_dwell");
    expect(profileStatLabel(10001)).toBe("direct_timeline_visits");
    expect(profileStatLabel(10010)).toBe("direct_landing_dwell");
    expect(profileStatLabel(10011)).toBe("direct_landing_visits");
    expect(isKnownProfileStatType(10011)).toBe(true);
  });

  it("keeps an unseen member of a known family unknown", () => {
    expect(profileStatLabel(10012)).toBe("unknown:10012");
    expect(profileStatLabel(10002)).toBe("unknown:10002");
    expect(isKnownProfileStatType(10012)).toBe(false);
  });

  it("is version 3", () => {
    expect(FANSLY_STAT_LABEL_VERSION).toBe(3);
  });
});
