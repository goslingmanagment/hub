import type { AgentFieldState, AgentFieldStateName, AgentGap } from "@agency_hub_core/contracts";
import type { AgentRefundPageFacts, AgentRefundReceipt } from "@agency_hub_core/db";

/**
 * `refundState` from what Hub knows of a window (0454): the refunds plane's coverage receipts (capture_coverage,
 * plane `refunds`) and the events of `payment_reversals`. Decided per page, then the scope's: present when any page
 * holds a confirmed event in the window (facts stay visible), else the weakest page.
 *
 * A page:
 *   - holds a confirmed event in the window (a chargeback tied to a sale, a sale bounced in the hold) → `present`;
 *   - else the weakest of what holds:
 *     - no lane ever walked it (no receipt; every Fansly page until its refunds lane lands), or the window ends
 *       before the lane's floor → `not_captured` (`journal_before_capture_start`);
 *     - the lanes went stale before the window's end (OnlyFans: neither OFAPI's walk within 26 h nor a deep pass of
 *       the ChatSpace ledger of proven depth within 12 h; Fansly: its statistics within 6 h) → `unknown`, with an
 *       `after_capture_ceiling` gap from what is fresh through;
 *     - an event whose sale is not found yet, or a Fansly day that names refunds not resolved yet → `captured_unparsed`,
 *       with a `parse_debt` gap;
 *     - an event the platform tied to no sale it disclosed → `source_did_not_provide`;
 *     - nothing of the above, the window fully covered → `observed_empty`.
 * The scope's gaps carry every page's reasons, so a `present` scope still says where it is not known.
 */

const HOUR_MS = 3_600_000;
/** OFAPI walks a page's chargebacks twice a day: a walk this recent covers up to now. */
export const OFAPI_CHARGEBACKS_FRESH_MS = 26 * HOUR_MS;
/** The ChatSpace ledger's deep pass runs every six hours: a proven one this recent covers up to now. */
export const CHATSPACE_DEEP_FRESH_MS = 12 * HOUR_MS;
/** Fansly's statistics are read hourly: a read this recent covers up to now. */
export const FANSLY_STATS_REFUNDS_FRESH_MS = 6 * HOUR_MS;

const STRENGTH: Readonly<Record<AgentFieldStateName, number>> = {
  present: 6,
  observed_empty: 5,
  captured_unparsed: 4,
  discarded_at_capture: 3,
  source_did_not_provide: 2,
  not_captured: 1,
  unknown: 0,
};

const RECEIPT_STATUSES: ReadonlySet<string> = new Set(["provider_exhausted", "window_captured", "sampled"]);

function receipt(receipts: readonly AgentRefundReceipt[], scopeRef: string): AgentRefundReceipt | null {
  return receipts.find((one) => one.scopeRef === scopeRef && RECEIPT_STATUSES.has(one.status)) ?? null;
}

const freshAt = (one: AgentRefundReceipt): Date => one.newestCapturedAt ?? one.updatedAt;

/** What the page's lanes cover: whether any did, from when, and through when (null: not known through any time). */
export function refundCoverageOf(page: Pick<AgentRefundPageFacts, "platform" | "receipts">, now: Date): {
  covered: boolean;
  floor: Date | null;
  ceiling: Date | null;
} {
  const latest = (...times: Array<Date | null>) => times.reduce<Date | null>((best, time) => (time === null ? best : best === null || time > best ? time : best), null);
  if (page.platform === "onlyfans") {
    // A receipt of OFAPI's chargebacks is written after a walk of the page's whole history: no floor.
    const ofapi = receipt(page.receipts, "ofapi_chargebacks");
    // The ChatSpace ledger's deep pass proves something only once the extension said how deep it read.
    const deepRow = receipt(page.receipts, "chatspace_ledger_deep");
    const deep = deepRow !== null && deepRow.oldestCapturedAt !== null ? deepRow : null;
    if (ofapi === null && deep === null) return { covered: false, floor: null, ceiling: null };
    const fresh = (ofapi !== null && now.getTime() - freshAt(ofapi).getTime() <= OFAPI_CHARGEBACKS_FRESH_MS)
      || (deep !== null && now.getTime() - freshAt(deep).getTime() <= CHATSPACE_DEEP_FRESH_MS);
    return {
      covered: true,
      floor: ofapi !== null ? null : deep!.oldestCapturedAt,
      ceiling: fresh ? now : latest(ofapi === null ? null : freshAt(ofapi), deep === null ? null : freshAt(deep)),
    };
  }
  if (page.platform === "fansly") {
    const stats = receipt(page.receipts, "fansly_stats_refunds");
    if (stats === null) return { covered: false, floor: null, ceiling: null };
    const fresh = now.getTime() - freshAt(stats).getTime() <= FANSLY_STATS_REFUNDS_FRESH_MS;
    return { covered: true, floor: stats.oldestCapturedAt, ceiling: fresh ? now : freshAt(stats) };
  }
  return { covered: false, floor: null, ceiling: null };
}

const iso = (at: Date | null) => (at === null ? null : at.toISOString());
const NO_REMEDY = { kind: "none", reason: "no_remedy_exists" } as const;
const BEFORE_CAPTURE = { kind: "none", reason: "journal_before_capture_start" } as const;

function stateOf(state: AgentFieldStateName): AgentFieldState {
  return { state, remedy: state === "not_captured" ? BEFORE_CAPTURE : NO_REMEDY };
}

/**
 * One page's `refundState` over `[from, to]` and its gaps. `from` null: the window is what the lanes cover (a
 * person's whole history as far as it is known), so a floor is no gap of it. Pure.
 */
export function pageRefundState(
  page: AgentRefundPageFacts,
  window: { from: Date | null; to: Date },
  now: Date,
): { state: AgentFieldStateName; gaps: AgentGap[] } {
  const coverage = refundCoverageOf(page, now);
  // Nothing happens after now: a window reaching past it is covered as far as now is.
  const end = window.to.getTime() > now.getTime() ? now : window.to;
  const gaps: AgentGap[] = [];
  const weak: AgentFieldStateName[] = [];
  if (!coverage.covered) {
    weak.push("not_captured");
    gaps.push({ kind: "before_capture_floor", from: iso(window.from), to: window.to.toISOString(), plane: "payment_reversals", remedy: BEFORE_CAPTURE });
  } else {
    if (coverage.floor !== null) {
      if (end.getTime() <= coverage.floor.getTime()) {
        weak.push("not_captured");
        gaps.push({ kind: "before_capture_floor", from: iso(window.from), to: window.to.toISOString(), plane: "payment_reversals", remedy: BEFORE_CAPTURE });
      } else if (window.from !== null && window.from.getTime() < coverage.floor.getTime()) {
        gaps.push({ kind: "before_capture_floor", from: null, to: coverage.floor.toISOString(), plane: "payment_reversals", remedy: BEFORE_CAPTURE });
      }
    }
    if (coverage.ceiling === null || coverage.ceiling.getTime() < end.getTime()) {
      weak.push("unknown");
      gaps.push({ kind: "after_capture_ceiling", from: iso(coverage.ceiling), to: window.to.toISOString(), plane: "payment_reversals", remedy: NO_REMEDY });
    }
  }
  if (page.unresolved > 0 || page.pendingBuckets > 0) {
    weak.push("captured_unparsed");
    gaps.push({ kind: "parse_debt", from: iso(window.from), to: window.to.toISOString(), plane: "payment_reversals", remedy: NO_REMEDY });
  }
  if (page.unlinked > 0) weak.push("source_did_not_provide");
  if (page.confirmed > 0) return { state: "present", gaps };
  const weakest = weak.reduce<AgentFieldStateName>((worst, state) => (STRENGTH[state] < STRENGTH[worst] ? state : worst), "observed_empty");
  return { state: weakest, gaps };
}

/**
 * The scope's `refundState` over `[from, to]`: `present` when a page holds a confirmed event (the facts are there,
 * the other pages' reasons ride the gaps), else the weakest page; no page at all — `unknown`. Pure.
 */
export function scopeRefundState(
  pages: readonly AgentRefundPageFacts[],
  window: { from: Date | null; to: Date },
  now: Date,
): { fieldState: AgentFieldState; gaps: AgentGap[] } {
  if (pages.length === 0) return { fieldState: stateOf("unknown"), gaps: [] };
  const each = pages.map((page) => pageRefundState(page, window, now));
  // Two pages with the same reason over the same window are one gap.
  const gaps = [...new Map(each.flatMap((one) => one.gaps).map((gap) => [JSON.stringify(gap), gap])).values()];
  if (each.some((one) => one.state === "present")) return { fieldState: stateOf("present"), gaps };
  const weakest = each.reduce<AgentFieldStateName>((worst, one) => (STRENGTH[one.state] < STRENGTH[worst] ? one.state : worst), "present");
  return { fieldState: stateOf(weakest), gaps };
}
