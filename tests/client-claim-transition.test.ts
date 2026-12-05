import { describe, expect, it } from "vitest";

import {
  CLIENT_FAN_LEASE_TTL_MS,
  CLIENT_GREETING_SEND_RATE,
  CLIENT_PREVIEW_SEND_RATE,
  CLIENT_PREVIEW_SEND_RATE_LIMIT,
  CLIENT_SEND_TICKET_TTL_MS,
  custodyViewState,
  decideClaimTransition,
  deriveClientClaimView,
  isAcceptedFailureEvidence,
  splitAtSubscription,
  type ClientClaimGroup,
  type ClientClaimRequest,
  type ClientCustodyRow,
  type ClientFanClaimSnapshot,
  type ClientGreetingRow,
  type ClientLeaseRow,
} from "@agency_hub_core/db";

// hub-pr-plan H-7a: the rules of the chat-extension greeting lease and send
// custody, without a database. The repository reads the snapshot under the
// fan's lock and applies exactly the writes decided here
// (tests/client-claim.integration.test.ts covers the SQL and the races).

const NOW = new Date("2026-10-03T12:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const PAGE = 8;
const FAN = "518588958";
const ME = 11;
const OTHER = 12;
const I1 = "00000000-0000-4000-8000-000000000001";
const I2 = "00000000-0000-4000-8000-000000000002";
const L1 = "10000000-0000-4000-8000-000000000001";
const L2 = "10000000-0000-4000-8000-000000000002";
const A1 = "20000000-0000-4000-8000-000000000001";
const A2 = "20000000-0000-4000-8000-000000000002";
const GROUP: ClientClaimGroup = { generationRef: "gen-1", variant: 1, partCount: 3 };

const snapshot = (over: Partial<ClientFanClaimSnapshot> = {}): ClientFanClaimSnapshot => ({
  pageId: PAGE, fanRef: FAN, now: NOW, activeLease: null, requestedLease: null, subscriptionStartedAt: null,
  subscriptionEventRef: null, greeting: null, staleGreeting: null, desktop: null, openCustody: null, attempt: null,
  messageOwner: null, group: null, groupParts: [], recentPreviewSends: 0, ...over,
});
const lease = (over: Partial<ClientLeaseRow> = {}): ClientLeaseRow => ({
  leaseId: L1, pageId: PAGE, fanRef: FAN, userId: ME, instanceId: I1, state: "active", expiresAt: later(60_000), ...over,
});
const custody = (over: Partial<ClientCustodyRow> = {}): ClientCustodyRow => ({
  attemptId: A1, pageId: PAGE, fanRef: FAN, userId: ME, instanceId: I1, purpose: "greeting", origin: "preview-send",
  generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount, partIndex: 0,
  requestHash: "h1", state: "dispatching", ticketExpiresAt: later(5_000), platformMessageId: null,
  failureReason: null, failureHttpStatus: null, createdAt: later(-1_000), subscriptionEventRef: null, ...over,
});
const actor = { pageId: PAGE, fanRef: FAN, userId: ME };
const dispatch = (over: Partial<Extract<ClientClaimRequest, { action: "dispatch" }>> = {}): ClientClaimRequest => ({
  ...actor, action: "dispatch", attemptId: A2, instanceId: I1, purpose: "greeting", group: GROUP, partIndex: 0,
  textRevision: 1, leaseToken: L1, flagRevision: 7, requestHash: "h2", ...over,
});
const ownedLease = { activeLease: lease(), requestedLease: lease() };

describe("lease: claim, renew, release", () => {
  it("claims a free fan for 120 s, and a repeat by the holder changes nothing", () => {
    expect(decideClaimTransition(snapshot(), { ...actor, action: "claim", leaseToken: L1, instanceId: I1 })).toEqual({
      outcome: "applied", writes: [{ op: "insertLease", leaseId: L1, instanceId: I1, expiresAt: later(CLIENT_FAN_LEASE_TTL_MS) }],
    });
    expect(decideClaimTransition(snapshot(ownedLease), { ...actor, action: "claim", leaseToken: L1, instanceId: I1 }))
      .toEqual({ outcome: "applied", writes: [] });
  });

  it("refuses a live lease of another person, instance or tab, and names nobody", () => {
    for (const held of [lease({ userId: OTHER }), lease({ instanceId: I2 }), lease({ leaseId: L2 })]) {
      const state = snapshot({ activeLease: held });
      expect(decideClaimTransition(state, { ...actor, action: "claim", leaseToken: L1, instanceId: I1 }))
        .toMatchObject({ outcome: "rejected", code: "claim_busy" });
      const view = deriveClientClaimView(state, { userId: ME, instanceId: I1, leaseToken: L1, attemptId: null });
      expect(view.lease).toEqual({
        state: "held", leaseToken: null, expiresAt: held.expiresAt,
        heldBy: held.userId === ME ? "you-elsewhere" : "someone-else",
      });
    }
  });

  it("expires a dead lease lazily on the next claim and grants the new one", () => {
    const dead = lease({ userId: OTHER, leaseId: L2, expiresAt: NOW });
    expect(decideClaimTransition(snapshot({ activeLease: dead }), { ...actor, action: "claim", leaseToken: L1, instanceId: I1 }).writes)
      .toEqual([
        { op: "expireLease", leaseId: L2 },
        { op: "insertLease", leaseId: L1, instanceId: I1, expiresAt: later(CLIENT_FAN_LEASE_TTL_MS) },
      ]);
  });

  it("gives no lease on a greeted fan to anyone but the greeting's owner", () => {
    const claim: ClientClaimRequest = { ...actor, action: "claim", leaseToken: L1, instanceId: I1 };
    const greeted = (ownerUserId: number | null) => ({
      ownerUserId, generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount,
      confirmedAt: NOW, firstMessageRef: "901", firstAttemptId: A1, source: "preview-send" as const,
    });
    // Someone else's greeting, one whose owner is gone, and the desktop's: no first greeting is left to work out.
    for (const state of [
      snapshot({ greeting: greeted(OTHER) }),
      snapshot({ greeting: greeted(null) }),
      snapshot({ desktop: { commandId: "c1", state: "confirmed", at: NOW, messageRef: "9001", sentAt: NOW } }),
      // Also for the holder of a lease taken before a colleague's native send confirmed the greeting.
      snapshot({ ...ownedLease, greeting: greeted(OTHER) }),
    ]) {
      expect(decideClaimTransition(state, claim)).toEqual({ outcome: "rejected", code: "greeting_done", writes: [] });
    }
    // The owner still holds the fan for the rest of the group.
    expect(decideClaimTransition(snapshot({ greeting: greeted(ME) }), claim)).toMatchObject({ outcome: "applied" });
    // A desktop command that may have greeted gives no lease either: its outcome is unknown, and a
    // lease would only lead to a second greeting by hand. Not to the fan's own lease holder, and
    // not to the owner of a greeting the extension confirmed.
    const mayHaveGreeted = { commandId: "c1", state: "held" as const, at: NOW, messageRef: null, sentAt: NOW };
    for (const state of [
      snapshot({ desktop: mayHaveGreeted }),
      snapshot({ ...ownedLease, desktop: mayHaveGreeted }),
      snapshot({ greeting: greeted(ME), desktop: mayHaveGreeted }),
    ]) {
      expect(decideClaimTransition(state, claim)).toEqual({ outcome: "rejected", code: "custody_held", writes: [] });
    }
    // A greeted fan answers that first, whatever the desktop's outbox holds.
    expect(decideClaimTransition(snapshot({ greeting: greeted(OTHER), desktop: mayHaveGreeted }), claim))
      .toMatchObject({ outcome: "rejected", code: "greeting_done" });
    // A lease that is already running is renewed and released as before.
    expect(decideClaimTransition(snapshot({ ...ownedLease, greeting: greeted(OTHER) }), { ...claim, action: "renew" }))
      .toMatchObject({ outcome: "applied" });
  });

  it("never revives a released or expired token", () => {
    const state = snapshot({ requestedLease: lease({ state: "released" }) });
    expect(decideClaimTransition(state, { ...actor, action: "claim", leaseToken: L1, instanceId: I1 }))
      .toMatchObject({ outcome: "rejected", code: "claim_expired" });
  });

  it("renews only its own live lease; a late renew is claim_expired and still expires the row", () => {
    expect(decideClaimTransition(snapshot(ownedLease), { ...actor, action: "renew", leaseToken: L1, instanceId: I1 }).writes)
      .toEqual([{ op: "renewLease", leaseId: L1, expiresAt: later(CLIENT_FAN_LEASE_TTL_MS) }]);
    const dead = lease({ expiresAt: later(-1) });
    expect(decideClaimTransition(snapshot({ activeLease: dead, requestedLease: dead }), {
      ...actor, action: "renew", leaseToken: L1, instanceId: I1,
    })).toEqual({ outcome: "rejected", code: "claim_expired", writes: [{ op: "expireLease", leaseId: L1 }] });
    expect(decideClaimTransition(snapshot(ownedLease), { ...actor, action: "renew", leaseToken: L1, instanceId: I2 }))
      .toMatchObject({ outcome: "rejected", code: "claim_busy" });
    expect(decideClaimTransition(snapshot(), { ...actor, action: "renew", leaseToken: L1, instanceId: I1 }))
      .toMatchObject({ outcome: "rejected", code: "claim_expired" });
    // A token of another fan's lease renews nothing here.
    expect(decideClaimTransition(snapshot({ requestedLease: lease({ fanRef: "77" }) }), {
      ...actor, action: "renew", leaseToken: L1, instanceId: I1,
    })).toMatchObject({ outcome: "rejected", code: "claim_expired" });
  });

  it("releases idempotently", () => {
    expect(decideClaimTransition(snapshot(ownedLease), { ...actor, action: "release", leaseToken: L1, instanceId: I1 }).writes)
      .toEqual([{ op: "releaseLease", leaseId: L1 }]);
    expect(decideClaimTransition(snapshot({ requestedLease: lease({ state: "released" }) }), {
      ...actor, action: "release", leaseToken: L1, instanceId: I1,
    })).toEqual({ outcome: "applied", writes: [] });
  });

  it("shows a dead lease as expired to its holder only", () => {
    const state = snapshot({ activeLease: lease({ expiresAt: NOW }) });
    expect(deriveClientClaimView(state, { userId: ME, instanceId: I1, leaseToken: null, attemptId: null }).lease.state).toBe("expired");
    expect(deriveClientClaimView(state, { userId: OTHER, instanceId: I2, leaseToken: null, attemptId: null }).lease.state).toBe("none");
  });
});

describe("dispatch, in the plan's order", () => {
  it("issues a 10 s ticket against the owned lease", () => {
    expect(decideClaimTransition(snapshot(ownedLease), dispatch())).toEqual({
      outcome: "applied",
      writes: [{
        op: "insertDispatch", attemptId: A2, instanceId: I1, purpose: "greeting", group: GROUP, partIndex: 0,
        textRevision: 1, requestHash: "h2", leaseId: L1, flagRevision: 7, ticketExpiresAt: later(CLIENT_SEND_TICKET_TTL_MS),
      }],
    });
  });

  it("only reads on a repeat of the same body; another body is an attempt conflict", () => {
    const attempt = custody({ attemptId: A2, requestHash: "h2" });
    // Even with everything else now refusing, a repeat reads.
    const busy = { ...ownedLease, attempt, openCustody: attempt, recentPreviewSends: 99 };
    expect(decideClaimTransition(snapshot(busy), dispatch())).toEqual({ outcome: "applied", writes: [] });
    expect(decideClaimTransition(snapshot(busy), dispatch({ textRevision: 2, requestHash: "h3" })))
      .toMatchObject({ outcome: "rejected", code: "attempt_conflict" });
  });

  it("limits a user's preview sends a minute", () => {
    const at = (n: number) => decideClaimTransition(snapshot({ ...ownedLease, recentPreviewSends: n }), dispatch());
    expect(at(CLIENT_PREVIEW_SEND_RATE_LIMIT - 1).outcome).toBe("applied");
    expect(at(CLIENT_PREVIEW_SEND_RATE_LIMIT)).toMatchObject({ outcome: "rejected", code: "preview_send_rate_limited" });
  });

  it("holds the fan for anyone's send inside its ticket", () => {
    for (const open of [custody({ userId: OTHER }), custody({ purpose: "preview-reply" })]) {
      expect(decideClaimTransition(snapshot({ ...ownedLease, openCustody: open }), dispatch()))
        .toMatchObject({ outcome: "rejected", code: "custody_held" });
      expect(decideClaimTransition(snapshot({ ...ownedLease, openCustody: open }), dispatch({ purpose: "preview-reply" })))
        .toMatchObject({ outcome: "rejected", code: "custody_held" });
    }
  });

  it("sets aside a send past its ticket with no proof, and goes on (audit 2026-10-20 row 2)", () => {
    for (const ticketExpiresAt of [NOW, later(-1), later(-86_400_000)]) {
      for (const open of [custody({ ticketExpiresAt }), custody({ ticketExpiresAt, userId: OTHER, purpose: "preview-reply" })]) {
        for (const request of [dispatch(), dispatch({ purpose: "preview-reply", leaseToken: null })]) {
          const decision = decideClaimTransition(snapshot({ ...ownedLease, openCustody: open }), request);
          expect(decision.outcome).toBe("applied");
          expect(decision.writes.map((write) => write.op)).toEqual(["markUnconfirmed", "insertDispatch"]);
          expect(decision.writes[0]).toEqual({ op: "markUnconfirmed", attemptId: A1 });
        }
      }
    }
    // The same part again: the held row no longer counts as sent, so it may go by a new click.
    const held = custody({ ticketExpiresAt: later(-1) });
    expect(decideClaimTransition(snapshot({ ...ownedLease, openCustody: held, group: GROUP, groupParts: [held] }), dispatch()).outcome)
      .toBe("applied");
    // The rate is still counted first, and nothing is set aside by a refused dispatch.
    expect(decideClaimTransition(snapshot({ ...ownedLease, openCustody: held, recentPreviewSends: CLIENT_PREVIEW_SEND_RATE_LIMIT }), dispatch()))
      .toEqual({ outcome: "rejected", code: "preview_send_rate_limited", writes: [] });
    expect(decideClaimTransition(snapshot({ openCustody: held, activeLease: lease({ userId: OTHER }) }), dispatch({ leaseToken: null })))
      .toEqual({ outcome: "rejected", code: "claim_busy", writes: [] });
  });

  it("treats a desktop greeting the outbox confirmed as done and an unresolved one as held (critic 1)", () => {
    const confirmed = snapshot({ ...ownedLease, desktop: { commandId: "c", state: "confirmed", at: later(-60_000), messageRef: "901", sentAt: NOW } });
    expect(decideClaimTransition(confirmed, dispatch())).toMatchObject({ outcome: "rejected", code: "greeting_done" });
    expect(deriveClientClaimView(confirmed, { userId: ME, instanceId: I1, leaseToken: L1, attemptId: null }).greeting).toEqual({
      state: "confirmed", at: later(-60_000), messageRef: "901", source: "desktop-outbox",
    });
    const command = { commandId: A2, state: "held" as const, at: NOW, messageRef: null, sentAt: NOW };
    const held = snapshot({ ...ownedLease, desktop: command });
    expect(decideClaimTransition(held, dispatch())).toMatchObject({ outcome: "rejected", code: "custody_held" });
    // It reads as a send nobody can vouch for, under the command's id: never as a free fan.
    const reader = { userId: ME, instanceId: null, leaseToken: null, attemptId: null };
    const uncertain = { attemptId: A2, state: "uncertain-held", ticket: null, ticketExpiresAt: null };
    expect(deriveClientClaimView(snapshot({ desktop: command }), reader)).toMatchObject({
      greeting: { state: "none" }, lease: { state: "none", heldBy: null }, group: null, custody: uncertain,
      desktopOutreachHeld: true,
    });
    expect(deriveClientClaimView(held, { userId: ME, instanceId: I1, leaseToken: L1, attemptId: null }))
      .toMatchObject({ greeting: { state: "none" }, lease: { state: "owned" }, custody: uncertain, desktopOutreachHeld: true });
    // A send of the extension comes first: the one the answer is about, and the fan's open one.
    const open = custody({ attemptId: A1, purpose: "preview-reply" });
    expect(deriveClientClaimView(snapshot({ desktop: command, openCustody: open }), reader).custody)
      .toMatchObject({ attemptId: A1, state: "dispatching" });
    expect(deriveClientClaimView(snapshot({ desktop: command, attempt: open }), { ...reader, attemptId: A1 }).custody)
      .toMatchObject({ attemptId: A1, state: "dispatching" });
    // The reader's own finished send holds nothing, so the command that does is what shows.
    expect(deriveClientClaimView(snapshot({ desktop: command, lastOwnDispatch: custody({ state: "failed" }) }), reader).custody)
      .toEqual(uncertain);
    // A confirmed command is a greeting, not a hold.
    expect(deriveClientClaimView(confirmed, reader)).toMatchObject({ custody: null, desktopOutreachHeld: false });
    // A reply to a fan the desktop greeted is not a greeting.
    expect(decideClaimTransition(confirmed, dispatch({ purpose: "preview-reply" })).outcome).toBe("applied");
  });

  it("after confirmation lets only its owner send the rest of the same group, without a lease", () => {
    const greeting = {
      ownerUserId: ME, generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount,
      confirmedAt: NOW, firstMessageRef: "901", firstAttemptId: A1, source: "preview-send" as const,
    };
    const sentPart = custody({ state: "sent", platformMessageId: "901" });
    const state = snapshot({ greeting, group: GROUP, groupParts: [sentPart] });
    expect(decideClaimTransition(state, dispatch({ partIndex: 1, leaseToken: null }))).toMatchObject({
      outcome: "applied", writes: [{ op: "insertDispatch", leaseId: null, partIndex: 1 }],
    });
    expect(decideClaimTransition(state, dispatch({ partIndex: 0, leaseToken: null })))
      .toMatchObject({ outcome: "rejected", code: "part_already_sent" });
    expect(decideClaimTransition(state, dispatch({ partIndex: 1, group: { ...GROUP, generationRef: "gen-2" } })))
      .toMatchObject({ outcome: "rejected", code: "generation_mismatch" });
    expect(decideClaimTransition(state, dispatch({ partIndex: 1, group: { ...GROUP, variant: 0 } })))
      .toMatchObject({ outcome: "rejected", code: "generation_mismatch" });
    expect(decideClaimTransition(state, { ...dispatch({ partIndex: 1 }), userId: OTHER }))
      .toMatchObject({ outcome: "rejected", code: "greeting_done" });
  });

  it("claims a greeting at the send when no lease is named (audit 2026-10-20 row 11)", () => {
    // Nobody works the fan, or only the sender does (any install, any token): admitted without a lease.
    for (const state of [snapshot(), snapshot(ownedLease), snapshot({ activeLease: lease({ instanceId: I2, leaseId: L2 }) }),
      snapshot({ activeLease: lease({ userId: OTHER, expiresAt: NOW }) })]) {
      expect(decideClaimTransition(state, dispatch({ leaseToken: null }))).toMatchObject({
        outcome: "applied", writes: expect.arrayContaining([expect.objectContaining({ op: "insertDispatch", leaseId: null })]),
      });
    }
    // Another person's live lease: an older client is working the fan.
    expect(decideClaimTransition(snapshot({ activeLease: lease({ userId: OTHER }) }), dispatch({ leaseToken: null })))
      .toMatchObject({ outcome: "rejected", code: "claim_busy" });
    // A greeting someone else confirmed stays done.
    const greeting = {
      ownerUserId: OTHER, generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount,
      confirmedAt: NOW, firstMessageRef: "901", firstAttemptId: A1, source: "preview-send" as const,
    };
    expect(decideClaimTransition(snapshot({ greeting }), dispatch({ leaseToken: null }))).toMatchObject({ code: "greeting_done" });
  });

  it("needs the live lease of this user, instance and token when an older client names one", () => {
    expect(decideClaimTransition(snapshot(), dispatch())).toMatchObject({ code: "claim_expired" });
    expect(decideClaimTransition(snapshot({ activeLease: lease({ expiresAt: NOW }) }), dispatch()))
      .toMatchObject({ code: "claim_expired" });
    expect(decideClaimTransition(snapshot({ activeLease: lease({ userId: OTHER }) }), dispatch())).toMatchObject({ code: "claim_busy" });
    expect(decideClaimTransition(snapshot({ activeLease: lease({ instanceId: I2 }) }), dispatch())).toMatchObject({ code: "claim_busy" });
    // The fan held by this very install under another token: the lease the request speaks of is
    // gone ("press Hi again"), not "someone else is working on the fan".
    expect(decideClaimTransition(snapshot(ownedLease), dispatch({ leaseToken: L2 }))).toMatchObject({ code: "claim_expired" });
    // Another install of the same person is elsewhere: busy, whatever token is named.
    expect(decideClaimTransition(snapshot({ activeLease: lease({ instanceId: I2 }) }), dispatch({ leaseToken: L2 })))
      .toMatchObject({ code: "claim_busy" });
    // A preview reply needs no lease.
    expect(decideClaimTransition(snapshot(), dispatch({ purpose: "preview-reply", leaseToken: null })).outcome).toBe("applied");
  });

  it("refuses a part index outside its group", () => {
    expect(decideClaimTransition(snapshot(ownedLease), dispatch({ partIndex: 3 }))).toMatchObject({ code: "invalid_request" });
  });
});

describe("sent and failed: only the dispatching user and instance (critic 12)", () => {
  const sent = (over: Partial<Extract<ClientClaimRequest, { action: "sent" }>> = {}): ClientClaimRequest => ({
    ...actor, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: "901", ...over,
  });
  const failed = (reason: "not_enqueued" | "native_rejected", httpStatus: number | null, instanceId = I1): ClientClaimRequest => ({
    ...actor, action: "failed", attemptId: A1, instanceId, reason, httpStatus,
  });

  it("confirms the greeting with its first sent part, also after the ticket ran out", () => {
    for (const attempt of [custody(), custody({ ticketExpiresAt: later(-60_000) })]) {
      expect(decideClaimTransition(snapshot({ attempt, openCustody: attempt }), sent()).writes).toEqual([
        { op: "markSent", attemptId: A1, platformMessageId: "901" },
        { op: "confirmGreeting", source: "preview-send", ownerUserId: ME, attemptId: A1, messageRef: "901", group: GROUP },
      ]);
    }
    const reply = custody({ purpose: "preview-reply" });
    expect(decideClaimTransition(snapshot({ attempt: reply }), sent()).writes).toEqual([
      { op: "markSent", attemptId: A1, platformMessageId: "901" },
    ]);
  });

  it("dates the greeting by the report's sentAt when it names one (Hub's archive sweep), else by now", () => {
    const held = custody({ ticketExpiresAt: later(-3_600_000) });
    const sentAt = later(-3_610_000);
    expect(decideClaimTransition(snapshot({ attempt: held, openCustody: held }), sent({ sentAt })).writes).toEqual([
      { op: "markSent", attemptId: A1, platformMessageId: "901" },
      { op: "confirmGreeting", source: "preview-send", ownerUserId: ME, attemptId: A1, messageRef: "901", group: GROUP, confirmedAt: sentAt },
    ]);
    const confirm = decideClaimTransition(snapshot({ attempt: held, openCustody: held }), sent()).writes[1];
    expect(confirm !== undefined && "confirmedAt" in confirm).toBe(false);
  });

  it("takes the late proof of a set-aside send unless its part moved on (audit 2026-10-20 row 2)", () => {
    const aside = custody({ state: "unconfirmed", ticketExpiresAt: later(-60_000) });
    expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [] }), sent()).writes.map((write) => write.op))
      .toEqual(["markSent", "confirmGreeting"]);
    // Its part was sent by another row, or dispatched again and still open: the part is held once.
    for (const other of [
      custody({ attemptId: A2, state: "sent", platformMessageId: "902" }),
      custody({ attemptId: A2, state: "resolved_sent" }),
      custody({ attemptId: A2 }),
    ]) {
      expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [other] }), sent()))
        .toMatchObject({ outcome: "rejected", code: "attempt_conflict" });
    }
    // Another part of the group, or a failed attempt of the same part, takes nothing.
    for (const other of [custody({ attemptId: A2, partIndex: 1, state: "sent", platformMessageId: "902" }), custody({ attemptId: A2, state: "failed" })]) {
      expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [other] }), sent()).outcome).toBe("applied");
    }
    // The message id another send carries is a conflict, as for any report.
    const taken = custody({ attemptId: A2, state: "sent", origin: "native-register", platformMessageId: "901", partIndex: 2 });
    expect(decideClaimTransition(snapshot({ attempt: aside, messageOwner: taken }), sent())).toMatchObject({ code: "attempt_conflict" });
    // Past its ticket no failure is taken.
    expect(decideClaimTransition(snapshot({ attempt: aside }), failed("not_enqueued", null))).toMatchObject({ code: "custody_held" });
    // It reads as the unknown outcome it is.
    expect(custodyViewState(aside, NOW)).toBe("uncertain-held");
  });

  it("refuses another user's or another instance's report", () => {
    expect(decideClaimTransition(snapshot({ attempt: custody() }), { ...sent(), userId: OTHER })).toMatchObject({ code: "custody_not_owned" });
    expect(decideClaimTransition(snapshot({ attempt: custody() }), sent({ instanceId: I2 }))).toMatchObject({ code: "custody_not_owned" });
    expect(decideClaimTransition(snapshot({ attempt: custody() }), failed("not_enqueued", null, I2))).toMatchObject({ code: "custody_not_owned" });
    expect(decideClaimTransition(snapshot({ attempt: custody({ fanRef: "77" }) }), sent())).toMatchObject({ code: "custody_not_owned" });
    expect(decideClaimTransition(snapshot(), sent())).toMatchObject({ code: "custody_not_owned" });
  });

  it("is idempotent on the same message and refuses a different one", () => {
    const done = custody({ state: "sent", platformMessageId: "901" });
    expect(decideClaimTransition(snapshot({ attempt: done }), sent())).toEqual({ outcome: "applied", writes: [] });
    expect(decideClaimTransition(snapshot({ attempt: done }), sent({ platformMessageId: "902" }))).toMatchObject({ code: "attempt_conflict" });
    const taken = custody({ attemptId: A2, state: "sent", origin: "native-register", platformMessageId: "901" });
    expect(decideClaimTransition(snapshot({ attempt: custody(), messageOwner: taken }), sent())).toMatchObject({ code: "attempt_conflict" });
  });

  it("accepts failure only with evidence the native queue never took it", () => {
    for (const status of [400, 403, 404, 422, 429, 499]) expect(isAcceptedFailureEvidence("native_rejected", status)).toBe(true);
    for (const status of [null, 401, 399, 500, 503, 302]) expect(isAcceptedFailureEvidence("native_rejected", status)).toBe(false);
    expect(isAcceptedFailureEvidence("not_enqueued", null)).toBe(true);
    expect(isAcceptedFailureEvidence("not_enqueued", 400)).toBe(false);
    expect(decideClaimTransition(snapshot({ attempt: custody() }), failed("native_rejected", 401))).toMatchObject({ code: "invalid_request" });
    expect(decideClaimTransition(snapshot({ attempt: custody() }), failed("native_rejected", 403)).writes).toEqual([
      { op: "markFailed", attemptId: A1, reason: "native_rejected", httpStatus: 403 },
    ]);
    expect(decideClaimTransition(snapshot({ attempt: custody({ state: "sent", platformMessageId: "901" }) }), failed("not_enqueued", null)))
      .toMatchObject({ code: "attempt_conflict" });
    const failedRow = custody({ state: "failed", failureReason: "not_enqueued" });
    expect(decideClaimTransition(snapshot({ attempt: failedRow }), failed("not_enqueued", null))).toEqual({ outcome: "applied", writes: [] });
  });

  it("takes a failure only inside the ticket: uncertain-held never becomes failed", () => {
    // The client's frozen CUSTODY_TRANSITIONS: past the ticket only `sent` or a resolve ends the send.
    for (const ticketExpiresAt of [NOW, later(-1), later(-60_000)]) {
      const uncertain = custody({ ticketExpiresAt });
      for (const report of [failed("not_enqueued", null), failed("native_rejected", 403)]) {
        expect(decideClaimTransition(snapshot({ attempt: uncertain, openCustody: uncertain }), report))
          .toEqual({ outcome: "rejected", code: "custody_held", writes: [] });
      }
      // Who may report is decided first: a stranger learns nothing about the send's state.
      expect(decideClaimTransition(snapshot({ attempt: uncertain }), failed("not_enqueued", null, I2)))
        .toMatchObject({ code: "custody_not_owned" });
    }
    expect(decideClaimTransition(snapshot({ attempt: custody({ ticketExpiresAt: later(1) }) }), failed("not_enqueued", null)).writes)
      .toEqual([{ op: "markFailed", attemptId: A1, reason: "not_enqueued", httpStatus: null }]);
    // A failure the hub took in time is repeated freely afterwards.
    const failedRow = custody({ state: "failed", failureReason: "not_enqueued", ticketExpiresAt: later(-60_000) });
    expect(decideClaimTransition(snapshot({ attempt: failedRow }), failed("not_enqueued", null))).toEqual({ outcome: "applied", writes: [] });
  });
});

describe("registerNativeSend and resolve", () => {
  const register = (over: Partial<Extract<ClientClaimRequest, { action: "registerNativeSend" }>> = {}): ClientClaimRequest => ({
    ...actor, action: "registerNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: GROUP,
    partIndex: 0, platformMessageId: "905", requestHash: "r1", ...over,
  });

  it("records a proven native send and confirms the greeting, never touching another's custody", () => {
    expect(decideClaimTransition(snapshot(), register()).writes).toEqual([
      {
        op: "insertNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: GROUP, partIndex: 0,
        platformMessageId: "905", requestHash: "r1",
      },
      { op: "confirmGreeting", source: "native-register", ownerUserId: ME, attemptId: A2, messageRef: "905", group: GROUP },
    ]);
    // Another user's send to this fan stays held: the registration only adds its own row.
    const foreign = custody({ userId: OTHER, generationRef: "gen-9", purpose: "preview-reply" });
    const writes = decideClaimTransition(snapshot({ openCustody: foreign }), register()).writes;
    expect(writes.map((write) => write.op)).toEqual(["insertNativeSend", "confirmGreeting"]);
    expect(decideClaimTransition(snapshot({ group: GROUP, groupParts: [custody({ state: "sent", platformMessageId: "1" })] }), register()))
      .toMatchObject({ code: "part_already_sent" });
  });

  it("confirms the greeting over a held preview send of the same part, and leaves that send held", () => {
    // The preview send of part 0 is unresolved (in flight or past its ticket); the chatter sent the part by hand.
    for (const held of [custody({ ticketExpiresAt: later(-60_000) }), custody(), custody({ userId: OTHER, instanceId: I2 })]) {
      const state = snapshot({ openCustody: held, group: GROUP, groupParts: [held] });
      // The greeting alone: no custody row (the held send keeps the part's one), nothing of the held send changes.
      expect(decideClaimTransition(state, register())).toEqual({
        outcome: "applied",
        writes: [{ op: "confirmGreeting", source: "native-register", ownerUserId: ME, attemptId: A1, messageRef: "905", group: GROUP }],
      });
    }
    // A reply has no greeting to confirm, and a fan already greeted needs none: the part stays held, nothing is written.
    const held = custody({ ticketExpiresAt: later(-60_000) });
    expect(decideClaimTransition(snapshot({ openCustody: held, group: GROUP, groupParts: [held] }), register({ purpose: "preview-reply" })))
      .toEqual({ outcome: "rejected", code: "custody_held", writes: [] });
    const desktop = { commandId: "c", state: "confirmed" as const, at: NOW, messageRef: "1", sentAt: NOW };
    expect(decideClaimTransition(snapshot({ desktop, openCustody: held, group: GROUP, groupParts: [held] }), register()))
      .toEqual({ outcome: "rejected", code: "custody_held", writes: [] });
  });

  it("counts the natively confirmed part as sent whatever becomes of the held send", () => {
    const greeting = {
      ownerUserId: ME, generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount,
      confirmedAt: NOW, firstMessageRef: "905", firstAttemptId: A1, source: "native-register" as const,
    };
    const reader = { userId: OTHER, instanceId: I2, leaseToken: null, attemptId: null };
    // Still held: the part is sent (by hand) and a preview send of it is unresolved. Both are true.
    const held = custody({ ticketExpiresAt: later(-60_000) });
    const whileHeld = snapshot({ greeting, openCustody: held, group: GROUP, groupParts: [held] });
    expect(deriveClientClaimView(whileHeld, reader)).toMatchObject({
      greeting: { state: "confirmed", messageRef: "905", source: "native-register" },
      group: { ...GROUP, sentParts: [0], heldParts: [0] },
      custody: { attemptId: A1, state: "uncertain-held" },
    });
    // The same proof again reads; the same message with other facts contradicts it.
    expect(decideClaimTransition(whileHeld, register())).toEqual({ outcome: "applied", writes: [] });
    for (const other of [register({ partIndex: 1 }), { ...register(), userId: OTHER },
      register({ group: { ...GROUP, generationRef: "gen-9" } }), register({ purpose: "preview-reply" })]) {
      expect(decideClaimTransition(whileHeld, other)).toEqual({ outcome: "rejected", code: "attempt_conflict", writes: [] });
    }
    // Resolved "not sent" (true of the preview send) or failed in time: the part is sent all the same.
    for (const state of ["resolved_not_sent", "failed"] as const) {
      const ended = snapshot({ greeting, group: GROUP, groupParts: [custody({ state })] });
      expect(deriveClientClaimView(ended, reader).group, state).toEqual({ ...GROUP, sentParts: [0], heldParts: [] });
      expect(decideClaimTransition(ended, dispatch({ partIndex: 0, leaseToken: null })), state)
        .toMatchObject({ outcome: "rejected", code: "part_already_sent" });
      expect(decideClaimTransition(ended, register({ platformMessageId: "906" })), state)
        .toMatchObject({ outcome: "rejected", code: "part_already_sent" });
      // The owner sends the rest of the group; nobody else greets.
      expect(decideClaimTransition(ended, dispatch({ partIndex: 1, leaseToken: null })), state).toMatchObject({ outcome: "applied" });
      expect(decideClaimTransition(ended, { ...dispatch({ partIndex: 1 }), userId: OTHER }), state)
        .toMatchObject({ outcome: "rejected", code: "greeting_done" });
    }
    // A greeting the preview confirmed makes no such exception: its failed rows are just failed.
    const byPreview = snapshot({
      greeting: { ...greeting, source: "preview-send" as const, firstAttemptId: A2 }, group: GROUP,
      groupParts: [custody({ state: "resolved_not_sent" })],
    });
    expect(deriveClientClaimView(byPreview, reader).group).toEqual({ ...GROUP, sentParts: [], heldParts: [] });
  });

  it("is idempotent per page and message, only for a record of the same part", () => {
    const recorded = custody({ attemptId: A1, origin: "native-register", state: "sent", platformMessageId: "905" });
    expect(decideClaimTransition(snapshot({ messageOwner: recorded }), register())).toEqual({ outcome: "applied", writes: [] });
    const resolvedSent = custody({ state: "resolved_sent", platformMessageId: "905" });
    expect(decideClaimTransition(snapshot({ messageOwner: resolvedSent }), register())).toEqual({ outcome: "applied", writes: [] });
    // Any other owner of the id contradicts the proof: ok would drop the send unrecorded.
    for (const owner of [
      { ...recorded, fanRef: "77" }, { ...recorded, partIndex: 1 }, { ...recorded, generationRef: "gen-9" },
      { ...recorded, variant: 2 }, { ...recorded, purpose: "preview-reply" as const },
      { ...recorded, state: "resolved_not_sent" as const }, { ...recorded, state: "failed" as const },
    ]) {
      expect(decideClaimTransition(snapshot({ messageOwner: owner }), register())).toEqual({
        outcome: "rejected", code: "attempt_conflict", writes: [],
      });
    }
  });

  it("does not record a second greeting over a desktop one", () => {
    const desktop = { commandId: "c", state: "confirmed" as const, at: NOW, messageRef: "1", sentAt: NOW };
    expect(decideClaimTransition(snapshot({ desktop }), register()).writes.map((write) => write.op)).toEqual(["insertNativeSend"]);
  });

  it("resolves only a held send, once, and a sent greeting confirms the fan", () => {
    const resolve = (outcome: "sent" | "not_sent", platformMessageId: string | null = null): ClientClaimRequest => ({
      ...actor, userId: 1, action: "resolve", attemptId: A1, outcome, platformMessageId, note: "checked the chat",
    });
    const uncertain = custody({ ticketExpiresAt: later(-1) });
    expect(decideClaimTransition(snapshot({ attempt: uncertain }), resolve("not_sent")).writes).toEqual([{
      op: "resolve", attemptId: A1, outcome: "not_sent", platformMessageId: null, note: "checked the chat", priorState: "uncertain-held",
    }]);
    expect(decideClaimTransition(snapshot({ attempt: custody() }), resolve("sent", "906")).writes).toEqual([
      { op: "resolve", attemptId: A1, outcome: "sent", platformMessageId: "906", note: "checked the chat", priorState: "dispatching" },
      { op: "confirmGreeting", source: "resolve", ownerUserId: ME, attemptId: A1, messageRef: "906", group: GROUP },
    ]);
    expect(decideClaimTransition(snapshot({ attempt: custody({ state: "sent", platformMessageId: "1" }) }), resolve("not_sent")))
      .toMatchObject({ code: "custody_not_held" });
    const resolved = custody({ state: "resolved_not_sent" });
    expect(decideClaimTransition(snapshot({ attempt: resolved }), resolve("not_sent"))).toEqual({ outcome: "applied", writes: [] });
    expect(decideClaimTransition(snapshot({ attempt: resolved }), resolve("sent"))).toMatchObject({ code: "attempt_conflict" });
    expect(decideClaimTransition(snapshot(), resolve("sent"))).toMatchObject({ code: "not_found" });
    // Inside the ticket the page may still send the part: "not sent" would free it for a second dispatch.
    for (const ticketExpiresAt of [later(1), later(5_000)]) {
      expect(decideClaimTransition(snapshot({ attempt: custody({ ticketExpiresAt }) }), resolve("not_sent")))
        .toEqual({ outcome: "rejected", code: "ticket_live", writes: [] });
    }
    expect(decideClaimTransition(snapshot({ attempt: custody({ ticketExpiresAt: NOW }) }), resolve("not_sent")).outcome).toBe("applied");
  });

  it("resolves a set-aside send like an uncertain-held one", () => {
    const resolve = (outcome: "sent" | "not_sent", platformMessageId: string | null = null): ClientClaimRequest => ({
      ...actor, userId: 1, action: "resolve", attemptId: A1, outcome, platformMessageId, note: "checked the chat",
    });
    const aside = custody({ state: "unconfirmed", ticketExpiresAt: later(-60_000) });
    expect(decideClaimTransition(snapshot({ attempt: aside }), resolve("not_sent")).writes).toEqual([{
      op: "resolve", attemptId: A1, outcome: "not_sent", platformMessageId: null, note: "checked the chat", priorState: "uncertain-held",
    }]);
    expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [] }), resolve("sent", "906")).writes.map((write) => write.op))
      .toEqual(["resolve", "confirmGreeting"]);
    // "Sent" while its part is held by another row would hold the part twice.
    const again = custody({ attemptId: A2 });
    expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [again] }), resolve("sent")))
      .toMatchObject({ code: "attempt_conflict" });
    expect(decideClaimTransition(snapshot({ attempt: aside, group: GROUP, groupParts: [again] }), resolve("not_sent")).outcome)
      .toBe("applied");
  });

  it("refuses a not-sent resolve that carries a message id: it would take the real send's id slot", () => {
    const resolve: ClientClaimRequest = {
      ...actor, userId: 1, action: "resolve", attemptId: A1, outcome: "not_sent", platformMessageId: "906", note: "checked",
    };
    for (const attempt of [custody(), custody({ ticketExpiresAt: later(-1) }), custody({ state: "resolved_not_sent" })]) {
      expect(decideClaimTransition(snapshot({ attempt }), resolve)).toEqual({ outcome: "rejected", code: "invalid_request", writes: [] });
    }
  });
});

describe("the view", () => {
  it("derives custody states; time alone never releases a dispatch", () => {
    expect(custodyViewState({ state: "dispatching", ticketExpiresAt: later(1) }, NOW)).toBe("dispatching");
    expect(custodyViewState({ state: "dispatching", ticketExpiresAt: NOW }, NOW)).toBe("uncertain-held");
    expect(custodyViewState({ state: "resolved_sent", ticketExpiresAt: null }, NOW)).toBe("resolved-sent");
    expect(custodyViewState({ state: "resolved_not_sent", ticketExpiresAt: null }, NOW)).toBe("resolved-not-sent");
    expect(custodyViewState({ state: "failed", ticketExpiresAt: NOW }, NOW)).toBe("failed");
    expect(custodyViewState({ state: "unconfirmed", ticketExpiresAt: later(-1) }, NOW)).toBe("uncertain-held");
  });

  it("reports the group's sent and held parts and the fan's open send", () => {
    const parts = [custody({ state: "sent", partIndex: 2, platformMessageId: "1" }), custody({ partIndex: 1, ticketExpiresAt: NOW })];
    const view = deriveClientClaimView(snapshot({ group: GROUP, groupParts: parts, openCustody: parts[1]! }), {
      userId: OTHER, instanceId: I2, leaseToken: null, attemptId: null,
    });
    expect(view.group).toEqual({ ...GROUP, sentParts: [2], heldParts: [1] });
    expect(view.custody).toEqual({ attemptId: A1, state: "uncertain-held", ticket: null, ticketExpiresAt: NOW });
  });

  it("lists as held only a part nobody can vouch for: one inside its ticket is in flight", () => {
    const inFlight = custody({ partIndex: 1, ticketExpiresAt: later(1) });
    const view = deriveClientClaimView(snapshot({ group: GROUP, groupParts: [inFlight], openCustody: inFlight }), {
      userId: ME, instanceId: I1, leaseToken: null, attemptId: null,
    });
    // The client stops a row on heldParts[0]; `custody` already says the part is on its way.
    expect(view.group).toEqual({ ...GROUP, sentParts: [], heldParts: [] });
    expect(view.custody).toMatchObject({ attemptId: A1, state: "dispatching" });
  });
});

describe("the status read's own last dispatch", () => {
  const reader = { userId: ME, instanceId: null, leaseToken: null, attemptId: null };

  it("reports the reader's own last dispatched send while nothing is open, in the state it ended", () => {
    for (const [state, viewState] of [
      ["resolved_not_sent", "resolved-not-sent"], ["resolved_sent", "resolved-sent"], ["sent", "sent"], ["failed", "failed"],
    ] as const) {
      const last = custody({ state, ticketExpiresAt: later(-60_000) });
      const view = deriveClientClaimView(snapshot({ lastOwnDispatch: last }), reader);
      expect(view.custody, state).toEqual({ attemptId: A1, state: viewState, ticket: null, ticketExpiresAt: last.ticketExpiresAt });
    }
  });

  it("puts the fan's open send first, and never shows another person's finished send", () => {
    const open = custody({ attemptId: A2, userId: OTHER, instanceId: I2 });
    const last = custody({ state: "resolved_not_sent" });
    expect(deriveClientClaimView(snapshot({ openCustody: open, lastOwnDispatch: last }), reader).custody)
      .toMatchObject({ attemptId: A2, state: "dispatching" });
    // The repository loads the reader's own row; the view does not trust it to.
    expect(deriveClientClaimView(snapshot({ lastOwnDispatch: last }), { ...reader, userId: OTHER }).custody).toBeNull();
    expect(deriveClientClaimView(snapshot({ lastOwnDispatch: custody({ state: "sent", fanRef: "77" }) }), reader).custody).toBeNull();
    // An action's answer never loads it.
    expect(deriveClientClaimView(snapshot(), reader).custody).toBeNull();
  });
});

describe("a manual greeting (R20 HF-3, manual-greeting-v1)", () => {
  // The route keeps `{kind: "manual", textFingerprint}` as one more group: one part named
  // `manual:<sha256 of the text>`. The rules below are the same rules, read over that form.
  const MANUAL: ClientClaimGroup = { generationRef: `manual:${"a".repeat(64)}`, variant: 0, partCount: 1 };
  const EDITED: ClientClaimGroup = { generationRef: `manual:${"b".repeat(64)}`, variant: 0, partCount: 1 };
  // A Fansly fan id and message id: 19 digits, past a double's exact integers.
  const FS_FAN = "1234567890123456789";
  const FS_MESSAGE = "1234567890123456790";
  const fs = { ...actor, fanRef: FS_FAN };
  const fsSnapshot = (over: Partial<ClientFanClaimSnapshot> = {}) => snapshot({ fanRef: FS_FAN, ...over });
  const fsLease = lease({ fanRef: FS_FAN });
  const fsCustody = (over: Partial<ClientCustodyRow> = {}) => custody({
    fanRef: FS_FAN, generationRef: MANUAL.generationRef, variant: 0, partCount: 1, ...over,
  });
  const fsDispatch = (over: Partial<Extract<ClientClaimRequest, { action: "dispatch" }>> = {}): ClientClaimRequest =>
    ({ ...dispatch({ group: MANUAL, rate: CLIENT_GREETING_SEND_RATE, ...over }), fanRef: FS_FAN });

  it("dispatches under the lease like any greeting: one ticket for its one part, no generation needed", () => {
    expect(decideClaimTransition(fsSnapshot({ activeLease: fsLease, requestedLease: fsLease }), fsDispatch())).toEqual({
      outcome: "applied",
      writes: [{
        op: "insertDispatch", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL, partIndex: 0,
        textRevision: 1, requestHash: "h2", leaseId: L1, flagRevision: 7, ticketExpiresAt: later(CLIENT_SEND_TICKET_TTL_MS),
      }],
    });
    // Without the lease, or with another install's, it is refused as any greeting is.
    expect(decideClaimTransition(fsSnapshot(), fsDispatch())).toMatchObject({ code: "claim_expired" });
    expect(decideClaimTransition(fsSnapshot({ activeLease: lease({ fanRef: FS_FAN, instanceId: I2 }) }), fsDispatch()))
      .toMatchObject({ code: "claim_busy" });
    // A manual group is one part: a second index is outside it.
    expect(decideClaimTransition(fsSnapshot({ activeLease: fsLease }), fsDispatch({ partIndex: 1 })))
      .toMatchObject({ code: "invalid_request" });
  });

  it("confirms the fan with its sent part, and then nobody greets again: not another text, not another person", () => {
    const attempt = fsCustody();
    const sent: ClientClaimRequest = { ...fs, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: FS_MESSAGE };
    expect(decideClaimTransition(fsSnapshot({ attempt, openCustody: attempt }), sent).writes).toEqual([
      { op: "markSent", attemptId: A1, platformMessageId: FS_MESSAGE },
      { op: "confirmGreeting", source: "preview-send", ownerUserId: ME, attemptId: A1, messageRef: FS_MESSAGE, group: MANUAL },
    ]);
    const greeting = {
      ownerUserId: ME, generationRef: MANUAL.generationRef, variant: 0, partCount: 1,
      confirmedAt: NOW, firstMessageRef: FS_MESSAGE, firstAttemptId: A1, source: "preview-send" as const,
    };
    const greeted = fsSnapshot({ greeting, group: MANUAL, groupParts: [fsCustody({ state: "sent", platformMessageId: FS_MESSAGE })] });
    expect(decideClaimTransition(greeted, fsDispatch({ leaseToken: null }))).toMatchObject({ code: "part_already_sent" });
    expect(decideClaimTransition(greeted, fsDispatch({ group: EDITED, leaseToken: null }))).toMatchObject({ code: "generation_mismatch" });
    expect(decideClaimTransition(greeted, fsDispatch({ group: { generationRef: "gen-9", variant: 0, partCount: 1 } })))
      .toMatchObject({ code: "generation_mismatch" });
    expect(decideClaimTransition(greeted, { ...fsDispatch(), userId: OTHER })).toMatchObject({ code: "greeting_done" });
    expect(decideClaimTransition(greeted, { ...fs, action: "claim", leaseToken: L2, instanceId: I2, userId: OTHER }))
      .toMatchObject({ code: "greeting_done" });
  });

  it("a native send of the card's text after «Открыть и вставить» confirms the fan for everyone", () => {
    const register: ClientClaimRequest = {
      ...fs, action: "registerNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL,
      partIndex: 0, platformMessageId: FS_MESSAGE, requestHash: "r1",
    };
    expect(decideClaimTransition(fsSnapshot(), register).writes).toEqual([
      {
        op: "insertNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL, partIndex: 0,
        platformMessageId: FS_MESSAGE, requestHash: "r1",
      },
      { op: "confirmGreeting", source: "native-register", ownerUserId: ME, attemptId: A2, messageRef: FS_MESSAGE, group: MANUAL },
    ]);
  });

  it("an attempt nobody can vouch for no longer holds the fan: a new click sets it aside; no failure; a late proof", () => {
    const held = fsCustody({ ticketExpiresAt: later(-1) });
    // The restarted client's new attempt, and anyone else's, sets the held one aside (audit 2026-10-20 row 2).
    const state = fsSnapshot({ activeLease: fsLease, requestedLease: fsLease, openCustody: held });
    expect(decideClaimTransition(state, fsDispatch()).writes.map((write) => write.op)).toEqual(["markUnconfirmed", "insertDispatch"]);
    expect(decideClaimTransition(state, fsDispatch({ group: EDITED })).writes.map((write) => write.op))
      .toEqual(["markUnconfirmed", "insertDispatch"]);
    // Its own repeat reads, never a second ticket.
    const repeat = fsCustody({ attemptId: A2, requestHash: "h2", ticketExpiresAt: later(-1) });
    expect(decideClaimTransition(fsSnapshot({ attempt: repeat, openCustody: repeat }), fsDispatch()))
      .toEqual({ outcome: "applied", writes: [] });
    // Past the ticket no failure is taken, with proof or without; a 2xx that says it failed proves nothing.
    for (const [reason, httpStatus] of [["not_enqueued", null], ["native_rejected", 403]] as const) {
      expect(decideClaimTransition(fsSnapshot({ attempt: held, openCustody: held }), {
        ...fs, action: "failed", attemptId: A1, instanceId: I1, reason, httpStatus,
      })).toMatchObject({ code: "custody_held" });
    }
    expect(decideClaimTransition(fsSnapshot({ attempt: fsCustody(), openCustody: fsCustody() }), {
      ...fs, action: "failed", attemptId: A1, instanceId: I1, reason: "native_rejected", httpStatus: 200,
    })).toMatchObject({ code: "invalid_request" });
    expect(isAcceptedFailureEvidence("native_rejected", 200)).toBe(false);
    // The late proof ends it.
    expect(decideClaimTransition(fsSnapshot({ attempt: held, openCustody: held }), {
      ...fs, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: FS_MESSAGE,
    }).writes.map((write) => write.op)).toEqual(["markSent", "confirmGreeting"]);
    expect(deriveClientClaimView(fsSnapshot({ openCustody: held, group: MANUAL, groupParts: [held] }), {
      userId: ME, instanceId: null, leaseToken: null, attemptId: null,
    })).toMatchObject({
      custody: { attemptId: A1, state: "uncertain-held" },
      group: { generationRef: MANUAL.generationRef, partCount: 1, heldParts: [0], sentParts: [] },
    });
  });
});

describe("the rate of a dispatch is its own (R20 HF-3)", () => {
  it("a dispatch that names no rate is a send from the preview: six a minute, as before", () => {
    const at = (n: number) => decideClaimTransition(snapshot({ ...ownedLease, recentPreviewSends: n }), dispatch());
    expect(at(CLIENT_PREVIEW_SEND_RATE.limit - 1).outcome).toBe("applied");
    expect(at(CLIENT_PREVIEW_SEND_RATE.limit)).toMatchObject({ code: "preview_send_rate_limited" });
    expect(CLIENT_PREVIEW_SEND_RATE.limit).toBe(CLIENT_PREVIEW_SEND_RATE_LIMIT);
  });

  it("a greeting with a rate of its own takes thirty a minute", () => {
    const at = (n: number) => decideClaimTransition(
      snapshot({ ...ownedLease, recentPreviewSends: n }),
      dispatch({ rate: CLIENT_GREETING_SEND_RATE }),
    );
    expect(at(29).outcome).toBe("applied");
    expect(at(CLIENT_GREETING_SEND_RATE.limit)).toMatchObject({ code: "preview_send_rate_limited" });
    // The rate is not part of what the attempt is: a repeat reads whatever the window says.
    const attempt = custody({ attemptId: A2, requestHash: "h2" });
    expect(decideClaimTransition(
      snapshot({ ...ownedLease, attempt, openCustody: attempt, recentPreviewSends: 99 }),
      dispatch({ rate: CLIENT_GREETING_SEND_RATE }),
    )).toEqual({ outcome: "applied", writes: [] });
  });
});

describe("a fan who came back to an OnlyFans page is greeted again (owner, 2026-12-05)", () => {
  // The fan subscribed, was greeted, left and subscribed again: the current subscription is the
  // second one. Its event and start come from the list's own rows (readLatestFanSubscriptionEpoch).
  const STARTED = later(-30 * 60_000);
  const BEFORE = later(-3 * 86_400_000);
  const OLD = 7_001n;
  const NEW = 7_002n;
  const MANUAL: ClientClaimGroup = { generationRef: `manual:${"c".repeat(64)}`, variant: 0, partCount: 1 };
  const greetingOf = (over: Partial<ClientGreetingRow> = {}): ClientGreetingRow => ({
    ownerUserId: OTHER, generationRef: GROUP.generationRef, variant: GROUP.variant, partCount: GROUP.partCount,
    confirmedAt: BEFORE, firstMessageRef: "800", firstAttemptId: A1, source: "preview-send", ...over,
  });
  /** A snapshot as the repository builds it: the stored facts split at the current subscription. */
  const returned = (stored: {
    greeting?: ClientGreetingRow | null; lastOwnDispatch?: ClientCustodyRow | null;
  } & Partial<ClientFanClaimSnapshot> = {}): ClientFanClaimSnapshot => {
    const { greeting = null, lastOwnDispatch = null, desktop = null, ...over } = stored;
    return snapshot({
      subscriptionStartedAt: STARTED, subscriptionEventRef: NEW,
      ...splitAtSubscription({ greeting, desktop, lastOwnDispatch }, STARTED),
      ...over,
    });
  };
  const manualRow = (over: Partial<ClientCustodyRow> = {}) => custody({
    generationRef: MANUAL.generationRef, variant: 0, partCount: 1, state: "sent", platformMessageId: "800",
    ticketExpiresAt: BEFORE, createdAt: BEFORE, subscriptionEventRef: OLD, ...over,
  });

  it("splits what is stored at the subscription's start, exactly: no second tolerance", () => {
    const greeting = greetingOf();
    const desktop = { commandId: "c1", state: "confirmed" as const, at: NOW, messageRef: "9001", sentAt: BEFORE };
    const lastOwnDispatch = custody({ createdAt: BEFORE });
    expect(splitAtSubscription({ greeting, desktop, lastOwnDispatch }, STARTED))
      .toEqual({ greeting: null, staleGreeting: greeting, desktop: null, lastOwnDispatch: null });
    // At the start itself it is the current subscription's (the start already allows for the
    // notification's minute); a minute before, a greeting of the subscription before.
    const atStart = greetingOf({ confirmedAt: STARTED });
    expect(splitAtSubscription({ greeting: atStart, desktop: null, lastOwnDispatch: null }, STARTED))
      .toMatchObject({ greeting: atStart, staleGreeting: null });
    expect(splitAtSubscription({ greeting: greetingOf({ confirmedAt: new Date(STARTED.getTime() - 60_000) }), desktop: null, lastOwnDispatch: null }, STARTED))
      .toMatchObject({ greeting: null });
    // Without a current subscription (Fansly; no event in the window) nothing is split.
    expect(splitAtSubscription({ greeting, desktop, lastOwnDispatch }, null))
      .toEqual({ greeting, staleGreeting: null, desktop, lastOwnDispatch });
  });

  it("reads as not greeted, and anyone may greet: the dispatch carries the subscription", () => {
    const state = returned({ greeting: greetingOf() });
    expect(deriveClientClaimView(state, { userId: ME, instanceId: null, leaseToken: null, attemptId: null }).greeting)
      .toEqual({ state: "none", at: null, messageRef: null, source: null });
    expect(decideClaimTransition(state, { ...actor, action: "claim", leaseToken: L1, instanceId: I1 }).outcome).toBe("applied");
    expect(decideClaimTransition(state, dispatch({ leaseToken: null, group: { ...GROUP, generationRef: "gen-2" } }))).toEqual({
      outcome: "applied",
      writes: [{
        op: "insertDispatch", attemptId: A2, instanceId: I1, purpose: "greeting", group: { ...GROUP, generationRef: "gen-2" },
        partIndex: 0, textRevision: 1, requestHash: "h2", leaseId: null, flagRevision: 7,
        ticketExpiresAt: later(CLIENT_SEND_TICKET_TTL_MS), subscriptionEventRef: NEW,
      }],
    });
    // A reply is no greeting: it carries none.
    const reply = decideClaimTransition(state, dispatch({ purpose: "preview-reply", leaseToken: null })).writes[0];
    expect(reply !== undefined && "subscriptionEventRef" in reply).toBe(false);
  });

  it("the new greeting replaces the old one: confirmed with the old one's time to keep it", () => {
    const attempt = custody({ createdAt: later(-1_000), subscriptionEventRef: NEW });
    const state = returned({ greeting: greetingOf(), attempt, openCustody: attempt });
    expect(decideClaimTransition(state, {
      ...actor, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: "901",
    }).writes).toEqual([
      { op: "markSent", attemptId: A1, platformMessageId: "901" },
      {
        op: "confirmGreeting", source: "preview-send", ownerUserId: ME, attemptId: A1, messageRef: "901", group: GROUP,
        supersedesConfirmedAt: BEFORE,
      },
    ]);
  });

  it("a desktop greeting or a send of the subscription before neither greets nor holds the fan", () => {
    const desktopBefore = { commandId: "c1", state: "held" as const, at: NOW, messageRef: null, sentAt: BEFORE };
    expect(decideClaimTransition(returned({ desktop: desktopBefore }), dispatch({ leaseToken: null })).outcome).toBe("applied");
    // The viewer's own send to the fan they were is not "your last send" to the fan they are.
    const old = custody({ state: "sent", platformMessageId: "800", createdAt: BEFORE, subscriptionEventRef: OLD });
    const view = deriveClientClaimView(
      returned({ lastOwnDispatch: old, group: null }), { userId: ME, instanceId: null, leaseToken: null, attemptId: null },
    );
    expect(view.custody).toBeNull();
    // A send of then still past its ticket reads as nothing, but the next dispatch sets it aside.
    const stuck = custody({ ticketExpiresAt: BEFORE, createdAt: BEFORE });
    const held = returned({ openCustody: stuck });
    expect(deriveClientClaimView(held, { userId: OTHER, instanceId: null, leaseToken: null, attemptId: null }).custody).toBeNull();
    expect(decideClaimTransition(held, dispatch({ leaseToken: null })).writes.map((write) => write.op))
      .toEqual(["markUnconfirmed", "insertDispatch"]);
    // One inside its ticket still holds the fan, whenever it began.
    const flying = returned({ openCustody: custody({ createdAt: BEFORE }) });
    expect(decideClaimTransition(flying, dispatch({ leaseToken: null }))).toMatchObject({ code: "custody_held" });
  });

  it("the same phrase by hand is a new part in the new subscription, and still once in it", () => {
    const send = dispatch({ leaseToken: null, group: MANUAL });
    // Sent in the subscription before: with its subscription, or before rows carried one.
    for (const before of [manualRow(), manualRow({ subscriptionEventRef: null })]) {
      const state = returned({ group: MANUAL, groupParts: [before] });
      expect(decideClaimTransition(state, send)).toMatchObject({
        outcome: "applied", writes: [expect.objectContaining({ op: "insertDispatch", subscriptionEventRef: NEW })],
      });
    }
    // Sent in this one: with its subscription, or (written before rows carried one) since it began.
    for (const now of [
      manualRow({ subscriptionEventRef: NEW, createdAt: later(-60_000) }),
      manualRow({ subscriptionEventRef: null, createdAt: later(-60_000) }),
    ]) {
      expect(decideClaimTransition(returned({ group: MANUAL, groupParts: [now] }), send)).toMatchObject({ code: "part_already_sent" });
    }
    // An AI group is one generation: it never comes back, whatever the subscription.
    const ai = custody({ state: "sent", platformMessageId: "800", createdAt: BEFORE, subscriptionEventRef: OLD });
    expect(decideClaimTransition(returned({ group: GROUP, groupParts: [ai] }), dispatch({ leaseToken: null })))
      .toMatchObject({ code: "part_already_sent" });
    // The answer to the new dispatch shows the new subscription's parts, not the old one's.
    const mine = custody({ attemptId: A2, generationRef: MANUAL.generationRef, variant: 0, partCount: 1, createdAt: NOW, subscriptionEventRef: NEW });
    expect(deriveClientClaimView(
      returned({ group: MANUAL, attempt: mine, openCustody: mine, groupParts: [manualRow(), mine] }),
      { userId: ME, instanceId: I1, leaseToken: null, attemptId: A2 },
    ).group).toMatchObject({ sentParts: [], heldParts: [] });
  });

  it("a registered native send of the phrase: a new part, with the subscription, and the held branch replaces the old greeting", () => {
    const register: ClientClaimRequest = {
      ...actor, action: "registerNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL,
      partIndex: 0, platformMessageId: "905", requestHash: "r1",
    };
    const stale = greetingOf({ generationRef: MANUAL.generationRef, variant: 0, partCount: 1 });
    expect(decideClaimTransition(returned({ greeting: stale, group: MANUAL, groupParts: [manualRow()] }), register).writes).toEqual([
      {
        op: "insertNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL, partIndex: 0,
        platformMessageId: "905", requestHash: "r1", subscriptionEventRef: NEW,
      },
      {
        op: "confirmGreeting", source: "native-register", ownerUserId: ME, attemptId: A2, messageRef: "905", group: MANUAL,
        supersedesConfirmedAt: BEFORE,
      },
    ]);
    // A preview send of it is held in this subscription: the proof confirms the greeting alone.
    const held = manualRow({
      attemptId: A1, state: "dispatching", platformMessageId: null, ticketExpiresAt: later(-1), createdAt: later(-60_000),
      subscriptionEventRef: NEW, userId: OTHER,
    });
    expect(decideClaimTransition(returned({ greeting: stale, group: MANUAL, groupParts: [manualRow({ attemptId: "20000000-0000-4000-8000-000000000009" }), held], openCustody: held }), register).writes).toEqual([{
      op: "confirmGreeting", source: "native-register", ownerUserId: ME, group: MANUAL, messageRef: "905", attemptId: A1,
      supersedesConfirmedAt: BEFORE,
    }]);
  });

  it("the message that proved the old greeting is no proof of the new one, wherever it is kept", () => {
    const register: ClientClaimRequest = {
      ...actor, action: "registerNativeSend", attemptId: A2, instanceId: I1, purpose: "greeting", group: MANUAL,
      partIndex: 0, platformMessageId: "800", requestHash: "r1",
    };
    const first = manualRow({ attemptId: A1, state: "resolved_not_sent", platformMessageId: null });
    const proof = greetingOf({
      ownerUserId: ME, generationRef: MANUAL.generationRef, variant: 0, partCount: 1, firstMessageRef: "800",
      firstAttemptId: A1, source: "native-register",
    });
    // The fan's row (stale), or a row a later greeting replaced (client_greetings_superseded): a repeat reads.
    for (const state of [
      returned({ greeting: proof, group: MANUAL, groupParts: [first] }),
      returned({ messageGreeting: proof, group: MANUAL, groupParts: [first] }),
    ]) {
      expect(decideClaimTransition(state, register)).toEqual({ outcome: "applied", writes: [] });
      expect(decideClaimTransition(state, { ...register, userId: OTHER })).toMatchObject({ code: "attempt_conflict" });
    }
  });

  it("a late proof of a send of the subscription before closes it and greets nobody now", () => {
    const old = custody({ ticketExpiresAt: BEFORE, createdAt: BEFORE, state: "unconfirmed", subscriptionEventRef: OLD });
    const sent: ClientClaimRequest = { ...actor, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: "901" };
    const greeted = greetingOf({ confirmedAt: later(-60_000) });
    // The fan has a greeting row (this subscription's, or the old one): only the custody closes.
    for (const state of [returned({ greeting: greeted, attempt: old }), returned({ greeting: greetingOf(), attempt: old })]) {
      expect(decideClaimTransition(state, sent).writes).toEqual([{ op: "markSent", attemptId: A1, platformMessageId: "901" }]);
    }
    // No row at all: recorded as the greeting it was, dated by its own time, so it stays stale.
    expect(decideClaimTransition(returned({ attempt: old }), sent).writes).toEqual([
      { op: "markSent", attemptId: A1, platformMessageId: "901" },
      { op: "confirmGreeting", source: "preview-send", ownerUserId: ME, attemptId: A1, messageRef: "901", group: GROUP, confirmedAt: BEFORE },
    ]);
    // Hub's archive sweep names when it went out: that time decides.
    const dispatchedNow = custody({ ticketExpiresAt: later(-1), createdAt: later(-1_000), state: "unconfirmed" });
    expect(decideClaimTransition(returned({ greeting: greeted, attempt: dispatchedNow }), { ...sent, sentAt: BEFORE }).writes)
      .toEqual([{ op: "markSent", attemptId: A1, platformMessageId: "901" }]);
    // The manual resolve of it as sent: the same.
    expect(decideClaimTransition(returned({ greeting: greeted, attempt: old }), {
      ...actor, userId: OTHER, action: "resolve", attemptId: A1, outcome: "sent", platformMessageId: "901", note: "seen in the chat",
    }).writes.map((write) => write.op)).toEqual(["resolve"]);
  });

  it("a set-aside send's late proof checks its part in its own subscription", () => {
    const sent: ClientClaimRequest = { ...actor, action: "sent", attemptId: A1, instanceId: I1, platformMessageId: "901" };
    const old = manualRow({ attemptId: A1, state: "unconfirmed", platformMessageId: null, subscriptionEventRef: OLD });
    // The phrase went out again in the new subscription: not the old attempt's part.
    const again = manualRow({ attemptId: A2, platformMessageId: "902", createdAt: later(-60_000), subscriptionEventRef: NEW });
    const greeted = greetingOf({ confirmedAt: later(-60_000), generationRef: MANUAL.generationRef, variant: 0, partCount: 1 });
    expect(decideClaimTransition(returned({ greeting: greeted, attempt: old, group: MANUAL, groupParts: [old, again] }), sent).writes)
      .toEqual([{ op: "markSent", attemptId: A1, platformMessageId: "901" }]);
    // In its own subscription it is: refused, as before.
    const sameOld = manualRow({ attemptId: A2, platformMessageId: "902", subscriptionEventRef: OLD });
    expect(decideClaimTransition(returned({ greeting: greeted, attempt: old, group: MANUAL, groupParts: [old, sameOld] }), sent))
      .toMatchObject({ code: "attempt_conflict" });
  });
});
