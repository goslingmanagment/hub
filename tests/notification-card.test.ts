import { describe, expect, it } from "vitest";
import type { TelegramIncidentCard } from "@agency_hub_core/db";

import { ownerAlert, planCardChange, type OwnerAlert } from "../apps/runtime/src/services/notification-card.ts";
import { automaticCreditFailover, proxyBlockStart, routineOverlap } from "../apps/runtime/src/services/notification-live.ts";

const t = new Date("2026-12-12T10:00:00Z");
const base = {
  lastStateAt: t, hubSendAllowed: false, hubSendBlockedReason: "exit_ip_unknown",
  hubSendBlockedSince: new Date(t.getTime() - 600_000), step: "ready", stopReason: null, downSince: null,
  ownerStopAt: null, mode: "automation" as const,
};

describe("qualifying an incident against the live evidence", () => {
  it("uses a single active block, never the age of an alarm, a stale state, or an earlier block", () => {
    const key = "browser:exit_ip_unknown";
    expect(proxyBlockStart(base, key, t)).toEqual(base.hubSendBlockedSince);
    for (const change of [
      { hubSendAllowed: true }, { hubSendBlockedReason: "header_parity" },
      { hubSendBlockedSince: new Date(t.getTime() - 599_999) }, { hubSendBlockedSince: null },
      { lastStateAt: new Date(t.getTime() - 120_001) }, { lastStateAt: null },
    ]) expect(proxyBlockStart({ ...base, ...change }, key, t)).toBeNull();
    const down = { ...base, step: "exit_closed", stopReason: "proxy_unavailable", downSince: base.hubSendBlockedSince };
    expect(proxyBlockStart(down, "browser:proxy", t)).toEqual(down.downSince);
    expect(proxyBlockStart({ ...down, step: "ready" }, "browser:proxy", t)).toBeNull();
  });

  it("only quiets individual credit rollover while preserving rejected keys and global failure", () => {
    const event = { kind: "ai_provider_billing", errorCode: "provider_billing" };
    expect(automaticCreditFailover(event, "account:example")).toBe(true);
    expect(automaticCreditFailover(event, "account:example:invalid")).toBe(false);
    expect(automaticCreditFailover(event, "anthropic")).toBe(false);
    expect(automaticCreditFailover({ ...event, errorCode: "provider_auth" }, "account:example")).toBe(false);
  });

  it("requires bounded confirmed spend and protects the residual and total thresholds", () => {
    const matches = (spent: number, scheduled: number) => routineOverlap({ spent, threshold: 300 }, scheduled);
    expect(matches(346, 342)).toBe(true);
    expect(matches(346, 0)).toBe(false);
    expect(matches(412, 0)).toBe(false);
    expect(matches(443, 342)).toBe(false);
    expect(matches(451, 450)).toBe(false);
    expect(matches(346, 347)).toBe(false);
  });
});

type Snapshot = { card: TelegramIncidentCard; at: Date };
function apply(alert: OwnerAlert, previous: Snapshot | null, incidentId: number, closing = false, now = t) {
  return planCardChange({ alert, previous, incidentId, target: "test", now, closing });
}
function accepted(result: ReturnType<typeof apply>, id = 31): Snapshot {
  return { card: { ...result!.card, messageId: result!.editMessageId ?? id }, at: t };
}
function billing(sub: string) {
  return ownerAlert({ id: 1, incidentKey: "ai_provider_billing:global:" + sub,
    kind: "ai_provider_billing", stream: null, errorCode: "provider_billing", errorSummary: null }, null, "https://hub.invalid");
}

describe("one message per owner action", () => {
  it("edits through a burst, escalates only once, and re-arms after stable recovery", () => {
    const warning = billing("anthropic:balance_low");
    const stop = billing("anthropic");
    const first = accepted(apply(warning, null, 1));
    expect(apply(warning, first, 1)?.editMessageId).toBe(31);
    const escalation = apply(stop, first, 2);
    expect(escalation?.editMessageId).toBeUndefined();
    let state = accepted(escalation, 32);
    for (let n = 0; n < 50; n++) {
      const close = apply(stop, state, 2, true);
      expect(close?.editMessageId).toBe(32);
      expect(Object.keys(close!.card.members)).toEqual(["1"]);
      const reopen = apply(stop, accepted(close), 2);
      expect(reopen?.editMessageId).toBe(32);
      state = accepted(reopen);
    }
    const closed = accepted(apply(warning, accepted(apply(stop, state, 2, true)), 1, true));
    expect(apply(stop, closed, 2)?.editMessageId).toBe(32);
    expect(apply(stop, closed, 2, false, new Date(t.getTime() + 1_800_000))?.editMessageId).toBeUndefined();
  });

  it("escalates an active burn spike once, then quietly updates the new message", () => {
    const burn = (credits: number) => ownerAlert({
      id: 17, incidentKey: "ofapi_burn_rate:global", kind: "ofapi_burn_rate", errorCode: null, stream: null,
      errorSummary: `OFAPI spent ${credits} credits in the trailing hour (alert threshold 300/h)`,
    }, null, "https://hub.invalid");
    const first = accepted(apply(burn(412), null, 17));
    expect(apply(burn(599), first, 17)?.editMessageId).toBe(31);
    const escalation = apply(burn(600), first, 17);
    expect(escalation?.editMessageId).toBeUndefined();
    expect(apply(burn(1000), accepted(escalation, 32), 17)?.editMessageId).toBe(32);
  });

  it("never edits a different bot, chat or cause, nor sends a standalone recovery", () => {
    const one = billing("openrouter");
    const previous = accepted(apply(one, null, 4));
    expect(apply(one, null, 4, true)).toBeNull();
    expect(apply(one, previous, 5, true)).toBeNull();
    expect(apply(billing("anthropic"), previous, 4, true)).toBeNull();
    expect(apply(billing("aistar"), previous, 4, true)).toBeNull();
    expect(apply(one, { ...previous, card: { ...previous.card, target: "other" } }, 4, true)).toBeNull();

    const aistarCard = billing("aistar");
    expect(aistarCard.member.title).toBe("AI STAR отклоняет запросы ИИ");
    expect(aistarCard.key).toBe("billing:AI STAR");

    const aistarOutage = ownerAlert({
      id: 99,
      incidentKey: "ai_provider_failed:global:aistar",
      kind: "ai_provider_failed",
      errorCode: "provider_unavailable",
      errorSummary: "AI STAR was unavailable for AI generation (HTTP 503)",
      stream: null,
    }, null, "https://hub.invalid");
    expect(aistarOutage.key).toBe("ai_provider_failed:global:aistar");
    expect(aistarOutage.member.title).toBe("AI STAR не отвечает");
    expect(aistarOutage.member.action).toContain("/settings/ai");
  });

  it("combines affected pages without closing a remaining page or merging unrelated work", () => {
    const problem = (id: number, resource: string) => ownerAlert({
      id, kind: "fansly_sync_engine", incidentKey: "fansly_sync_engine:" + id + ":stuck", stream: null,
      errorCode: "step_failing", errorSummary: JSON.stringify({ resources: [resource] }),
    }, "page-" + id, "https://hub.invalid");
    const first = problem(1, "publish.background");
    const second = problem(2, "publish.background");
    const both = apply(second, accepted(apply(first, null, 1)), 2);
    expect(both?.editMessageId).toBe(31);
    expect(Object.keys(both!.card.members)).toEqual(["1", "2"]);
    const one = apply(first, accepted(both), 1, true);
    expect(Object.keys(one!.card.members)).toEqual(["2"]);
    expect(apply(problem(3, "different"), accepted(one), 3)?.editMessageId).toBeUndefined();
  });
});
