import { describe, expect, it } from "vitest";

import type { PagePromoResponse } from "@agency_hub_core/contracts";
import { fanslyReport } from "../apps/dashboard/src/pages/traffic/directory/fanslyReport.ts";
import { datesFor } from "../apps/dashboard/src/pages/traffic/directory/report.ts";

// Трафик → a Fansly page: its links' days over a period against the one before.
// Fansly sends only days with activity, so a day without a row is a zero or a
// day nobody has read yet: `trackingReadThrough` tells them apart.

const TODAY = "2026-12-25";

function report(input: { readThrough: string | null; links: Record<string, { missingSince?: string }>; days: [string, string, number | null, number | null, number | null][] }, span = 7) {
  return fanslyReport({
    trackingLinks: Object.entries(input.links).map(([linkRef, { missingSince = null }]) => ({
      linkRef, label: linkRef, description: null, linkType: 1000, status: 1, createdAt: "2026-06-01T00:00:00.000Z",
      clicks: null, claims: null, follows: null, subscriptions: null, grossMills: null, netMills: null,
      missingSince, lastSeenDay: missingSince ? "2026-12-19" : TODAY, last7: null, last30: null,
    })),
    trackingDays: input.days.map(([linkRef, day, follows, subscriptions, grossMills]) => ({ linkRef, day, follows, subscriptions, grossMills })),
    trackingReadThrough: input.readThrough,
  } as unknown as PagePromoResponse, datesFor(TODAY, span));
}

describe("a Fansly page's traffic report", () => {
  it("is whole once every day of the period is read to its end, days without a row and without a sale included", () => {
    const { now, days } = report({
      readThrough: `${TODAY}T05:00:00.000Z`, links: { reddit: {} },
      days: [["reddit", "2026-12-20", 4, 1, 10_000], ["reddit", "2026-12-24", 2, 0, 0]],
    });
    expect(now).toEqual({ follows: 6, subscriptions: 1, grossMills: 10_000, partial: [] });
    expect(days[0]).toEqual({ follows: 0, subscriptions: 0, grossMills: 0, partial: [] });
  });

  it("is partial while its last day is open, with a row in it and without", () => {
    const at = { readThrough: "2026-12-24T21:00:00.000Z", links: { reddit: {}, bio: {} } };
    const all = ["follows", "subscriptions", "grossMills"];
    const { now, links } = report({ ...at, days: [["reddit", "2026-12-24", 2, 1, null]] });
    expect(now).toEqual({ follows: 2, subscriptions: 1, grossMills: 0, partial: all });
    expect(links.map((link) => link.days.at(-1))).toMatchObject([
      { follows: 2, subscriptions: 1, grossMills: null, partial: all },
      { follows: null, subscriptions: null, grossMills: null, partial: all },
    ]);
    // No sweep has ended: nothing is known to be whole.
    expect(report({ ...at, readThrough: null, days: [] }).now).toEqual({ follows: null, subscriptions: null, grossMills: null, partial: all });
  });

  it("keeps a deleted link's days and does not wait for it afterwards", () => {
    const { now, links } = report({
      readThrough: `${TODAY}T05:00:00.000Z`, links: { reddit: {}, old: { missingSince: "2026-12-20T08:00:00.000Z" } },
      days: [["old", "2026-12-19", 5, 1, 7_000], ["reddit", "2026-12-22", 1, 0, 0]],
    });
    expect(now).toEqual({ follows: 6, subscriptions: 1, grossMills: 7_000, partial: [] });
    expect(links[1]!.days.map((day) => day.follows)).toEqual([0, 5, null, null, null, null, null]);
  });

  it("marks only the value Fansly sent unreadable", () => {
    const { now } = report({ readThrough: `${TODAY}T05:00:00.000Z`, links: { reddit: {} }, days: [["reddit", "2026-12-22", 3, 1, null]] });
    expect(now).toEqual({ follows: 3, subscriptions: 1, grossMills: 0, partial: ["grossMills"] });
  });
});
