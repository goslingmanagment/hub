import type { AgentCustomFindingsResponse } from "@agency_hub_core/contracts";

export function customFindingsAudit({ findings }: AgentCustomFindingsResponse) {
  type Outcome = AgentCustomFindingsResponse["findings"][number]["outcome"];
  const counts: Record<Outcome, number> = {
    created: 0, dismissed: 0, already: 0, not_found: 0, reviewed: 0, unverified: 0,
  };
  for (const { outcome } of findings) counts[outcome]++;

  // Audit identifiers allow 64 characters. Even six three-digit counts fit (batch limit: 200).
  return {
    returned: findings.length,
    outcome: [
      `new:${counts.created}`, `dismiss:${counts.dismissed}`, `known:${counts.already}`,
      `miss:${counts.not_found}`, `review:${counts.reviewed}`, `unverified:${counts.unverified}`,
    ].join("."),
  };
}
