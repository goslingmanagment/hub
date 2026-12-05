import { describe, expect, it } from "vitest";

import { AGENT_CLAIM_CLASSES, AGENT_PLANE_NAMES, requiredPlanesForClaimFields } from "@agency_hub_core/contracts";
import type { AgentRefundPageFacts, AgentRefundReceipt } from "@agency_hub_core/db";

import { pageRefundState, refundCoverageOf, scopeRefundState } from "../apps/runtime/src/modules/agent-read/index.ts";

// 0454: `refundState` from the refunds plane's receipts and the events of `payment_reversals`. Never a false
// `observed_empty`: a page no lane walked is `not_captured` (every Fansly page until its refunds lane lands), a stale
// lane is `unknown`, a debt is said. Synthetic pages and times only.

const NOW = new Date("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

const receipt = (scopeRef: string, over: Partial<AgentRefundReceipt> = {}): AgentRefundReceipt => ({
  scopeRef, status: "provider_exhausted", oldestCapturedAt: null, newestCapturedAt: ago(1), updatedAt: ago(1), ...over,
});

const page = (over: Partial<AgentRefundPageFacts> = {}): AgentRefundPageFacts => ({
  pageId: 1, pageLabel: "page-of", platform: "onlyfans", receipts: [receipt("ofapi_chargebacks")],
  confirmed: 0, unresolved: 0, unlinked: 0, pendingBuckets: 0, ...over,
});

const window = { from: ago(30 * 24), to: NOW };

describe("refundState's store", () => {
  it("is payment_reversals alone: the plane exists and the claim needs nothing else", () => {
    expect(AGENT_CLAIM_CLASSES.money.fields.refundState.required).toEqual(["payment_reversals"]);
    expect(AGENT_PLANE_NAMES).toContain("payment_reversals");
    expect(requiredPlanesForClaimFields(["refundState"])).toEqual(["payment_reversals"]);
  });
});

describe("refundState of an OnlyFans page", () => {
  it("is observed_empty over a covered window with no event, present with one", () => {
    expect(pageRefundState(page(), window, NOW)).toEqual({ state: "observed_empty", gaps: [] });
    expect(pageRefundState(page({ confirmed: 2 }), window, NOW).state).toBe("present");
  });

  it("is not_captured before any lane walked the page, whatever the window", () => {
    const decided = pageRefundState(page({ receipts: [] }), window, NOW);
    expect(decided.state).toBe("not_captured");
    expect(decided.gaps[0]).toMatchObject({ kind: "before_capture_floor", plane: "payment_reversals", remedy: { reason: "journal_before_capture_start" } });
    // A deep pass of unknown depth (stage 1) proves nothing.
    expect(pageRefundState(page({ receipts: [receipt("chatspace_ledger_deep", { status: "sampled" })] }), window, NOW).state).toBe("not_captured");
  });

  it("is unknown once neither OFAPI's walk (26 h) nor a proven deep pass (12 h) is fresh, with the ceiling named", () => {
    const stale = page({ receipts: [receipt("ofapi_chargebacks", { newestCapturedAt: ago(27) })] });
    const decided = pageRefundState(stale, window, NOW);
    expect(decided.state).toBe("unknown");
    expect(decided.gaps).toEqual([{ kind: "after_capture_ceiling", from: ago(27).toISOString(), to: NOW.toISOString(), plane: "payment_reversals", remedy: { kind: "none", reason: "no_remedy_exists" } }]);
    // A window that ended before the walk is covered by it.
    expect(pageRefundState(stale, { from: ago(30 * 24), to: ago(28) }, NOW).state).toBe("observed_empty");
    // A fresh deep pass of proven depth covers the page up to now; its floor is the depth it proved.
    const deep = receipt("chatspace_ledger_deep", { status: "window_captured", oldestCapturedAt: ago(40 * 24), newestCapturedAt: ago(5) });
    expect(pageRefundState(page({ receipts: [receipt("ofapi_chargebacks", { newestCapturedAt: ago(27) }), deep] }), window, NOW).state).toBe("observed_empty");
    expect(pageRefundState(page({ receipts: [{ ...deep, newestCapturedAt: ago(13) }] }), window, NOW).state).toBe("unknown");
  });

  it("names a debt: an event whose sale is not found is captured_unparsed, one the platform did not tie is source_did_not_provide", () => {
    const unresolved = pageRefundState(page({ unresolved: 1 }), window, NOW);
    expect(unresolved.state).toBe("captured_unparsed");
    expect(unresolved.gaps.map((gap) => gap.kind)).toEqual(["parse_debt"]);
    expect(pageRefundState(page({ unlinked: 1 }), window, NOW).state).toBe("source_did_not_provide");
    // The facts stay visible beside a debt and a stale tail.
    const both = pageRefundState(page({ confirmed: 1, unresolved: 1, receipts: [receipt("ofapi_chargebacks", { newestCapturedAt: ago(30) })] }), window, NOW);
    expect(both.state).toBe("present");
    expect(both.gaps.map((gap) => gap.kind)).toEqual(["after_capture_ceiling", "parse_debt"]);
  });
});

describe("refundState of a Fansly page", () => {
  const fansly = (over: Partial<AgentRefundPageFacts> = {}) => page({ platform: "fansly", pageLabel: "page-2", receipts: [], ...over });

  it("is not_captured until its statistics lane leaves a receipt, never observed_empty", () => {
    expect(pageRefundState(fansly(), window, NOW).state).toBe("not_captured");
    // OnlyFans' receipts are no Fansly page's.
    expect(pageRefundState(fansly({ receipts: [receipt("ofapi_chargebacks")] }), window, NOW).state).toBe("not_captured");
  });

  it("follows its statistics receipt: fresh within 6 h, a floor where it begins, a pending day as debt", () => {
    const stats = receipt("fansly_stats_refunds", { status: "window_captured", oldestCapturedAt: ago(90 * 24), newestCapturedAt: ago(2) });
    expect(pageRefundState(fansly({ receipts: [stats] }), window, NOW).state).toBe("observed_empty");
    expect(pageRefundState(fansly({ receipts: [{ ...stats, newestCapturedAt: ago(7) }] }), window, NOW).state).toBe("unknown");
    expect(pageRefundState(fansly({ receipts: [stats], pendingBuckets: 1 }), window, NOW).state).toBe("captured_unparsed");
    // A window wholly before the floor; one reaching past it keeps its state and names the floor.
    expect(pageRefundState(fansly({ receipts: [stats] }), { from: ago(200 * 24), to: ago(100 * 24) }, NOW).state).toBe("not_captured");
    const across = pageRefundState(fansly({ receipts: [stats] }), { from: ago(120 * 24), to: NOW }, NOW);
    expect(across.state).toBe("observed_empty");
    expect(across.gaps).toEqual([expect.objectContaining({ kind: "before_capture_floor", from: null, to: ago(90 * 24).toISOString() })]);
    expect(refundCoverageOf(fansly({ receipts: [stats] }), NOW)).toEqual({ covered: true, floor: ago(90 * 24), ceiling: NOW });
  });
});

describe("refundState of a scope", () => {
  it("is present when any page holds an event, else the weakest page", () => {
    const of = page();
    const fansly = page({ pageId: 2, platform: "fansly", pageLabel: "page-2", receipts: [] });
    expect(scopeRefundState([of, fansly], window, NOW).fieldState).toEqual({ state: "not_captured", remedy: { kind: "none", reason: "journal_before_capture_start" } });
    const withEvent = scopeRefundState([page({ confirmed: 1 }), fansly], window, NOW);
    expect(withEvent.fieldState.state).toBe("present");
    expect(withEvent.gaps.map((gap) => gap.kind)).toEqual(["before_capture_floor"]);
    expect(scopeRefundState([of, page({ pageId: 3 })], window, NOW).fieldState.state).toBe("observed_empty");
    expect(scopeRefundState([], window, NOW).fieldState.state).toBe("unknown");
  });

  it("decides a person's covered window up to now (no floor gap), and a window past now as far as now", () => {
    expect(scopeRefundState([page()], { from: null, to: NOW }, NOW)).toEqual({ fieldState: { state: "observed_empty", remedy: { kind: "none", reason: "no_remedy_exists" } }, gaps: [] });
    expect(scopeRefundState([page()], { from: ago(24), to: new Date(NOW.getTime() + 24 * HOUR) }, NOW).fieldState.state).toBe("observed_empty");
  });
});
