import { describe, expect, it } from "vitest";
import type { AgentCustomFindingsResponse } from "@agency_hub_core/contracts";
import { assertAgentReadAuditSummary } from "@agency_hub_core/db";

import { customFindingsAudit } from "../apps/runtime/src/services/custom-orders/findings-audit.ts";

type Finding = AgentCustomFindingsResponse["findings"][number];

function batch(outcome: Finding["outcome"], size: number): Finding[] {
  return Array.from({ length: size }, (_, i) => ({ source: "sale", ref: String(i + 1), outcome, id: i + 1 }));
}

describe("custom findings audit", () => {
  it("accepts a review-only batch after the assessments have been saved", () => {
    const summary = customFindingsAudit({ findings: batch("reviewed", 2) });
    assertAgentReadAuditSummary(summary);
    expect(summary.returned).toBe(2);
  });

  it("keeps all six counts in a full mixed batch within the audit limit", () => {
    const summary = customFindingsAudit({ findings: [
      ...batch("created", 100), ...batch("dismissed", 10), ...batch("already", 20),
      ...batch("not_found", 15), ...batch("reviewed", 30), ...batch("unverified", 25),
    ] });
    assertAgentReadAuditSummary(summary);
    expect(summary).toEqual({ returned: 200, outcome: "new:100.dismiss:10.known:20.miss:15.review:30.unverified:25" });
  });
});
