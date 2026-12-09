import { describe, expect, it } from "vitest";

import { trackingGroupOf } from "../packages/db/src/repositories/fansly-tracking-link-days.ts";

// Which group a tracking link's visitors are counted under on «Аудитория»: Fansly's built-in
// links by their internal id, the label only when the id is missing, everything else as it is.

describe("trackingGroupOf", () => {
  it("knows Fansly's three built-in links by their internal id, whatever their label", () => {
    expect(trackingGroupOf(1, "1", "Fansly FYP")).toBe("fyp");
    expect(trackingGroupOf(1, "2", "renamed by Fansly")).toBe("suggestions");
    expect(trackingGroupOf(1, "3", null)).toBe("search");
  });

  it("falls back to the label only when the internal id is missing", () => {
    expect(trackingGroupOf(1, null, "Fansly FYP")).toBe("fyp");
    expect(trackingGroupOf(1, "", "For You page")).toBe("fyp");
    expect(trackingGroupOf(1, "  ", "Fansly Suggestions")).toBe("suggestions");
    expect(trackingGroupOf(1, null, "Fansly Search")).toBe("search");
  });

  it("calls a built-in link it cannot place «another Fansly link», never a guess", () => {
    expect(trackingGroupOf(1, "4", "Fansly Search")).toBe("fansly_other");
    expect(trackingGroupOf(1, null, "Fansly Explore")).toBe("fansly_other");
  });

  it("keeps the creator's own link own, even one named like a built-in", () => {
    expect(trackingGroupOf(1000, null, "Fansly Search")).toBe("own");
    expect(trackingGroupOf(1000, "1", "my bio link")).toBe("own");
    expect(trackingGroupOf(0, null, null)).toBe("own");
  });

  it("puts a link without metadata under unknown, never under own", () => {
    expect(trackingGroupOf(null, null, null)).toBe("unknown");
    expect(trackingGroupOf(null, "1", "Fansly FYP")).toBe("unknown");
  });
});
