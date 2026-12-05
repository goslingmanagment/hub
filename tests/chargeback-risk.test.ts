import { describe, expect, it } from "vitest";

import { chargebackRiskSummarySchema } from "@agency_hub_core/contracts";

import { chargebackRiskOf, chargebackRiskScopeOf } from "../apps/runtime/src/services/chargeback-risk.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { chargebackRiskHint, chargebackRiskWord } from "../apps/workboard/src/screens/fans/parts/ChargebackRiskBadge.tsx";

// 0454, «Был чарджбэк» / «Был возврат»: who reads a fan's risk across which pages, and how the badge says it. Synthetic
// principals and moments only.

const principal = (over: Partial<HumanAuthPrincipal> & { role?: "owner" | "chatter" } = {}): HumanAuthPrincipal => ({
  authMethod: "session",
  user: { id: 5, username: "someone", role: over.role ?? "chatter", assignedPages: [], mustChangePassword: false },
  assignedPageIds: [3, 4],
  ...over,
}) as HumanAuthPrincipal;

describe("the chargeback risk's scope", () => {
  it("is the pages a session reaches, every live page for a device token, nothing for the test realm", () => {
    expect(chargebackRiskScopeOf(principal())).toEqual({ realm: "live", allowedPageIds: [3, 4] });
    // The owner with no test realm: every page (the SQL keeps to live ones).
    expect(chargebackRiskScopeOf(principal({ role: "owner" }))).toEqual({ realm: "live", allowedPageIds: null });
    expect(chargebackRiskScopeOf(principal({ authMethod: "device_token" }))).toEqual({ realm: "live", allowedPageIds: null });
    expect(chargebackRiskScopeOf(principal({ sandbox: { test: true, testPageIds: [9], livePageIds: null } })).realm).toBe("test");
  });

  it("is said as a count, this page's share, others or not, the latest moment and the leading kind; none is null", () => {
    expect(chargebackRiskOf(undefined)).toBeNull();
    expect(chargebackRiskOf({ fanId: 1, count: 0, onThisPageCount: 0, lastAt: null, anyChargeback: false })).toBeNull();
    const risk = chargebackRiskOf({ fanId: 1, count: 3, onThisPageCount: 1, lastAt: new Date("2026-12-03T10:00:00Z"), anyChargeback: true });
    expect(risk).toEqual({ count: 3, onThisPageCount: 1, onOtherPages: true, lastAt: "2026-12-03T10:00:00.000Z", kind: "chargeback" });
    expect(chargebackRiskSummarySchema.parse(risk)).toEqual(risk);
    expect(chargebackRiskOf({ fanId: 1, count: 1, onThisPageCount: 1, lastAt: null, anyChargeback: false })?.kind).toBe("refund");
  });
});

describe("the badge", () => {
  it("says «Был чарджбэк» or «Был возврат», the count past one, and the day in Moscow with where", () => {
    const one = { count: 1, onThisPageCount: 1, onOtherPages: false, lastAt: "2026-12-02T22:30:00.000Z", kind: "chargeback" as const };
    expect(chargebackRiskWord(one)).toBe("Был чарджбэк");
    expect(chargebackRiskHint(one)).toBe("Последний: 03.12.2026 · на этой странице: 1");
    const more = { count: 3, onThisPageCount: 0, onOtherPages: true, lastAt: null, kind: "refund" as const };
    expect(chargebackRiskWord(more)).toBe("Был возврат ×3");
    expect(chargebackRiskHint(more)).toBe("на этой странице: 0 · есть на другой странице");
  });
});
