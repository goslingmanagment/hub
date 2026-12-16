import { describe, expect, it } from "vitest";

import type { ClientOnlyfansFeedMessage } from "@agency_hub_core/contracts";

import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import {
  canonicalizeClientOnlyfansFeedObservation,
  CLIENT_ONLYFANS_FEED_OBSERVATION_KIND,
} from "../apps/runtime/src/services/canonicalize/client-onlyfans-feed.ts";
import { isChatspaceServer } from "../apps/runtime/src/services/chatspace-server.ts";
import {
  onlyfansFeedRecordTimeAhead,
  onlyfansFeedSighting,
  onlyfansFeedTimeAhead,
} from "../apps/runtime/src/services/client-onlyfans-feed.ts";

describe("the OnlyFans feed's server login", () => {
  const principal: HumanAuthPrincipal = {
    authMethod: "device_token", assignedPageIds: [],
    user: { id: 21, username: "ChatSpace-Server", role: "chatter", assignedPages: [], mustChangePassword: false },
  };

  it("uses the configured login instead of the default, ignoring case", () => {
    expect(isChatspaceServer({}, principal)).toBe(true);
    const app = { config: { chatspaceServerUsername: "Steady" } };
    expect(isChatspaceServer(app, principal)).toBe(false);
    expect(isChatspaceServer(app, { ...principal, user: { ...principal.user, username: "steady" } })).toBe(true);
  });

  it("rejects a matching test login and a principal without a username", () => {
    expect(isChatspaceServer({}, { ...principal, sandbox: { test: true, testPageIds: [], livePageIds: null } })).toBe(false);
    expect(isChatspaceServer({}, { user: { id: 21 } } as HumanAuthPrincipal)).toBe(false);
  });
});

describe("OnlyFans record times at receipt", () => {
  const observedAt = "2026-12-16T12:00:00.000Z";
  const receivedAt = new Date(observedAt);
  const edge = "2026-12-16T12:05:00.000Z";
  const ahead = "2026-12-16T12:05:00.001Z";
  const old = "2026-10-31T12:00:00.000Z";
  const ledger = {
    kind: "ledger" as const, transactionRef: "t1", fanRef: "42", createdAt: old, observedAt,
    amountGross: 10, amountNet: 8, description: "Tip from fan", status: "done",
  };
  const subscriber = { kind: "subscriber" as const, notificationRef: "n1", fanRef: "42", subType: null, createdAt: old, observedAt };
  const message: ClientOnlyfansFeedMessage = {
    kind: "message", messageRef: "101", fanRef: "42", fromFan: true, sentAt: old, observedAt, via: "history",
    textHtml: "hey", price: null, isFree: true, isOpened: null, isNew: false, isTip: false, tipText: null,
    mediaCount: 0, media: [], automatic: false, changedAt: null, fan: null,
  };
  const events = (record: unknown) => canonicalizeClientOnlyfansFeedObservation({
    id: 1, source: "client_capture", producer: "chat-extension@3.15.0", platform: "onlyfans", accountId: 1,
    kind: CLIENT_ONLYFANS_FEED_OBSERVATION_KIND, payload: { record }, observedAt: receivedAt, receivedAt,
  });

  it("allows historical records and exactly five minutes of skew, excluding invalid and later times", () => {
    for (const [at, rejected] of [[old, false], [edge, false], [ahead, true], ["invalid", true]] as const) {
      expect(onlyfansFeedTimeAhead(at, receivedAt)).toBe(rejected);
      expect(onlyfansFeedRecordTimeAhead({ ...ledger, createdAt: at }, receivedAt)).toBe(rejected);
      expect(onlyfansFeedRecordTimeAhead({ ...subscriber, createdAt: at }, receivedAt)).toBe(rejected);
      expect(onlyfansFeedRecordTimeAhead({ ...message, sentAt: at }, receivedAt)).toBe(rejected);
      expect(onlyfansFeedSighting({ ...ledger, createdAt: at }, 1, null, receivedAt) === null).toBe(rejected);
      expect(events({ ...subscriber, createdAt: at })).toHaveLength(rejected ? 0 : 1);
      expect(events({ ...message, sentAt: at })).toHaveLength(rejected ? 0 : 2);
    }
  });

  it("discards a future change clock without dropping a valid message", () => {
    expect(events({ ...message, changedAt: ahead })[1]?.data.head).toMatchObject({ vendorChangedAt: null, messageCreatedAt: old });
    expect(events({ ...message, changedAt: edge })[1]?.data.head).toMatchObject({ vendorChangedAt: edge });
  });
});
