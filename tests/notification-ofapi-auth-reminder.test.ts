import type { OpenOfapiAuthIncident } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import { decideOfapiAuthReminder } from "../apps/runtime/src/services/notification-paging-policy.ts";

// An OnlyFans page's OFAPI login is lost at 00:00; the owner hears of it once and then every two hours while it needs
// a hand. A session that heals by itself is never reminded of; one that stops healing is said at once.
const T0 = Date.UTC(2026, 11, 6, 0, 0);
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

function incident(pageId: number, overrides: Partial<OpenOfapiAuthIncident> = {}): OpenOfapiAuthIncident {
  return {
    incidentId: 100 + pageId, pageId, pageLabel: `page-${pageId}`, authStatus: "disconnected", openedAt: at(0),
    actionRequiredAt: at(0).toISOString(), escalatedAt: null, pagedAt: at(1), ...overrides,
  };
}

const decide = (open: OpenOfapiAuthIncident[], lastReminderAt: Date | null, now: Date) =>
  decideOfapiAuthReminder({ open, lastReminderAt }, now);
const labels = (open: OpenOfapiAuthIncident[], lastReminderAt: Date | null, now: Date) =>
  decide(open, lastReminderAt, now)?.pages.map((page) => page.pageLabel) ?? [];

describe("the reminder of a lost OFAPI login", () => {
  it("is due two hours after the loss and two hours after each reminder", () => {
    const open = [incident(1)];
    expect(decide(open, null, at(119))).toBeNull();
    expect(decide(open, null, at(120))).toMatchObject({ reason: "repeat", transitionAt: at(120) });
    expect(decide(open, at(120), at(239))).toBeNull();
    expect(decide(open, at(120), at(240))?.reason).toBe("repeat");
  });

  it("counts a new loss from itself, not from a reminder of weeks ago", () => {
    expect(decide([incident(1)], at(-40_000), at(60))).toBeNull();
  });

  it("never reminds of a session that heals by itself", () => {
    const expired = incident(1, { authStatus: "session_expired", actionRequiredAt: null });
    expect(decide([expired], null, at(600))).toBeNull();
    expect(decide([expired, incident(2, { authStatus: null })], null, at(600))).toBeNull();
  });

  it("says every page that needs a hand in one message, the longest lost first", () => {
    const open = [
      incident(3, { actionRequiredAt: at(30).toISOString() }),
      incident(2, { authStatus: "otp_code_required" }),
      incident(1, { authStatus: "session_expired", actionRequiredAt: null }),
      incident(4, { actionRequiredAt: "not a time", openedAt: at(10) }),
    ];
    const reminder = decide(open, null, at(120));
    expect(reminder?.pages.map((page) => [page.pageLabel, page.authStatus, page.lostAt])).toEqual([
      ["page-2", "otp_code_required", at(0)],
      ["page-4", "disconnected", at(10)],
      ["page-3", "disconnected", at(30)],
    ]);
    expect(reminder?.pages[0]?.incidentId).toBe(102);
  });

  it("says at once an expired session that stopped healing after its page went out, then every two hours", () => {
    const escalated = incident(1, { openedAt: at(0), actionRequiredAt: at(30).toISOString(), escalatedAt: at(30).toISOString(), pagedAt: at(1) });
    const other = incident(2, { openedAt: at(10), actionRequiredAt: at(10).toISOString(), pagedAt: at(11) });
    const now = decide([escalated, other], null, at(31));
    expect(now).toMatchObject({ reason: "escalation", transitionAt: at(31) });
    expect(now?.pages.map((page) => page.pageLabel)).toEqual(["page-2", "page-1"]);
    // Said by the reminder at 00:31: the two hours count from it.
    expect(decide([escalated, other], at(31), at(150))).toBeNull();
    expect(decide([escalated, other], at(31), at(151))?.reason).toBe("repeat");
  });

  it("waits for the opening when the escalation came before its page", () => {
    expect(decide([incident(1, { escalatedAt: at(30).toISOString(), pagedAt: null })], null, at(31))).toBeNull();
    expect(decide([incident(1, { escalatedAt: at(30).toISOString(), pagedAt: at(31) })], null, at(32))).toBeNull();
    expect(labels([incident(1, { escalatedAt: at(30).toISOString(), pagedAt: at(29) })], null, at(31))).toEqual(["page-1"]);
  });
});
