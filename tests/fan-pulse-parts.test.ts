import { Buffer } from "node:buffer";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseAccount, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, PULSE_QUEUES, pulsePosition, pulsePriority, pulsePriorityGroup, pulseSlice, SPENDER_TIERS, type WbPulseQueue } from "@agency_hub_core/shared";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { DAY, HOUR } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import { pulseWalk } from "../apps/runtime/src/services/fan-pulse.ts";
import { collections, compare } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { pulseRow } from "./helpers/pulse-rule.ts";

// A queue of «Пульс» in parts: whose the cursor is, and that a part's queues are the screen's own.

const now = Date.parse("2026-12-22T13:00:00Z");
const page = { id: 10 };
const viewer = { user: 1, related: [10, 20] };
const app = {
  config: { encryptionKey: Buffer.alloc(32, 7), encryptionKeyVersion: 1, encryptionKeysByVersion: new Map([[1, Buffer.alloc(32, 7)]]) },
} as unknown as AppContext;

beforeEach(() => { vi.useFakeTimers({ now }); });
afterEach(() => { vi.useRealTimers(); });

describe("the walk of a queue", () => {
  const position = { asOf: now, after: { priority: 100, recent: 0, grossMills: 300_000, member: 50 } };

  it("goes on from the last row served", () => {
    const cursor = pulseWalk(app, page, viewer, { queue: "all" }).sign(position);
    expect(pulseWalk(app, page, { ...viewer, related: [20, 10] }, { queue: "all", cursor })).toMatchObject({ queue: "all", limit: 50, from: position });
  });

  it("leads with silent whales by last inbound time, then reactivation, without promoting recent outreach or missing history", () => {
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const whale = SPENDER_TIERS[0].fromMills;
    const fan = (member: number, patch: Partial<FanPulseRow>) => {
      const row = {
        member, grossMills: whale, shift: true, account: "seen", needsAttention: false, reconnect: true, hasChat: true,
        lane: "personal", reason: "topic", lastIn: ago(5 * DAY), lastOut: ago(5 * DAY), nextCheck: ago(0),
        metrics: { pendingSince: null, usualReplyMinutes: 10, spend30Mills: 0 }, ...patch,
      } as FanPulseRow;
      return { ...row, priority: pulsePriority({ ...row, score: 0 }, null, now) };
    };
    const oldest = fan(1, { lastIn: ago(30 * DAY), lastOut: ago(8 * DAY) });
    const bigger = fan(2, { lastIn: ago(12 * DAY), lastOut: ago(13 * DAY), grossMills: whale * 2 });
    const fifthDay = fan(3, {});
    const returnChat = fan(4, { lane: "return", reason: "topic", reconnect: true, grossMills: whale - 1, lastIn: ago(14 * DAY) });
    const live = fan(5, { lane: "answer", reason: "newTurn", lastIn: ago(60_000), nextCheck: null, grossMills: whale * 3 });
    const recentlyContacted = fan(6, { lane: "check", reconnect: false, lastIn: ago(40 * DAY), nextCheck: null,
      otherContact: { at: ago(HOUR), author: null, pageLabel: "other" } });
    const overdue = fan(7, { lane: "check", reason: "fundraiser", reconnect: false, shift: false, lastIn: ago(35 * DAY) });
    // Older rows can still carry the previous shift flag while the board refreshes.
    const topic = fan(8, { lane: "personal", reconnect: false, lastIn: ago(23 * DAY) });
    const unresolved = fan(9, { lane: "return", reconnect: false, lastIn: ago(14 * DAY) });
    const manual = fan(10, { lane: "check", reason: "order", reconnect: false, grossMills: whale - 1 });
    const rows = [live, recentlyContacted, manual, returnChat, unresolved, topic, fifthDay, bigger, oldest, overdue];
    const screen = collections(rows, ago(0));
    expect(screen.shift.rows.map(r => r.member)).toEqual([1, 2, 3, 4]);
    expect(screen.answer.rows).toEqual([live]);
    expect(screen.check.rows).toEqual([recentlyContacted, manual, unresolved, topic, overdue]);
    expect(pulseSlice(rows, { queue: "check", now, limit: 3 })).toEqual({ rows: [overdue, topic, unresolved], matched: 5, more: true });
    expect(pulsePriorityGroup(overdue, now)).toBe("quietWhales");
    expect(pulsePriorityGroup(fifthDay, now)).toBe("quietWhales");
    for (const patch of [
      { lastIn: null }, { lastIn: ago(5 * DAY - 1) }, { lastOut: ago(5 * DAY - 1) }, { nextCheck: ago(-1) },
      { shift: false }, { hasChat: false }, { reason: "history" }, { historyPaused: true }, { grossMills: whale - 1 },
      { lane: "answer", reason: "waiting", lastIn: ago(6 * DAY) },
    ] as const) expect(pulsePriorityGroup({ ...oldest, ...patch }, now)).not.toBe("quietWhales");
    const first = pulseSlice(rows, { queue: "shift", now, limit: 1 });
    expect(first.rows).toEqual([oldest]);
    expect(oldest).toMatchObject({ lane: "personal", reconnect: true });
    const { after } = pulsePosition(oldest, now);
    expect(pulseSlice(rows, { queue: "shift", now, limit: 5, after })).toEqual({ rows: [bigger, fifthDay, returnChat], matched: 4, more: false });
  });

  it("keeps replies ordered outside the shift and walks identical sections across spend ties", () => {
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const whale = SPENDER_TIERS[0].fromMills;
    const fan = (member: number, age: number, grossMills: number, spend30Mills: number, check = false) => {
      const row = {
        member, grossMills, shift: false, account: "seen", needsAttention: true, reconnect: false,
        lane: check ? "check" : "answer", reason: check ? "order" : age >= DAY ? "waiting" : "newTurn",
        lastIn: ago(age), lastOut: ago(5 * DAY), metrics: { pendingSince: ago(4 * DAY), usualReplyMinutes: 10, spend30Mills },
      } as FanPulseRow;
      return { ...row, priority: pulsePriority({ ...row, score: age >= DAY ? 990 : 820 }, null, now) };
    };
    const older = fan(1, 3 * DAY, 500, 500);
    const today = fan(2, HOUR, whale, 0);
    const order = fan(3, HOUR - 1, whale, whale, true);
    const recent = fan(4, 60_000, 500, 500);
    const lifetime = fan(5, 60_000, 800, 200);
    const tie = fan(6, 60_000, 800, 200);
    const returningWhale = fan(8, HOUR - 1, whale, 0);
    const rows = [older, today, order, tie, lifetime, recent, returningWhale];
    expect([order, today, fan(7, DAY, 500, 500)].map((r) => pulsePriorityGroup(r, now))).toEqual(["hour", "day", "earlier"]);
    expect(pulsePriorityGroup({ ...order, lastOut: ago(0) }, now)).toBe("review");
    const screen = collections(rows, ago(0));
    expect(screen.shift.rows).toEqual([]);
    expect(pulseSlice(rows, { queue: "shift", now, limit: 5 }).matched).toBe(0);
    expect(screen.check.rows).toEqual([order]);
    const sorted = screen.answer.rows.sort(compare("priority"));
    expect(sorted.map((r) => r.member)).toEqual([8, 4, 5, 6, 2, 1]);
    expect(pulseSlice(rows, { queue: "all", now, limit: rows.length }).rows.map(r => r.member)).toEqual([8, 4, 5, 6, 3, 2, 1]);
    for (const [i, row] of sorted.entries()) {
      const { after } = pulsePosition(row, now);
      expect(pulseSlice(rows, { queue: "answer", now, limit: rows.length, after }).rows).toEqual(sorted.slice(i + 1));
    }
  });

  it("takes a cursor from its own viewer, page, queue and size only, for ten minutes", () => {
    const cursor = pulseWalk(app, page, viewer, { queue: "all" }).sign(position);
    const refused: Array<() => unknown> = [
      () => pulseWalk(app, page, { ...viewer, user: 3 }, { queue: "all", cursor }),
      () => pulseWalk(app, page, { ...viewer, related: [10] }, { queue: "all", cursor }),
      () => pulseWalk(app, { id: 11 }, viewer, { queue: "all", cursor }),
      () => pulseWalk(app, page, viewer, { queue: "whales", cursor }),
      () => pulseWalk(app, page, viewer, { queue: "all", limit: 20, cursor }),
      () => pulseWalk(app, page, viewer, { queue: "all", cursor: `${cursor.slice(0, -4)}AAAA` }),
    ];
    for (const ask of refused) expect(ask).toThrow(expect.objectContaining({ reason: "cursor_invalid" }));
    vi.setSystemTime(now + 11 * 60_000);
    expect(() => pulseWalk(app, page, viewer, { queue: "all", cursor })).toThrow(expect.objectContaining({ reason: "cursor_invalid" }));
    expect(() => pulseWalk(app, page, viewer, { queue: "later" })).toThrow("No such queue");
    expect(() => pulseWalk(app, page, viewer, { limit: 201 })).toThrow("limit");
  });
});

it("counts every queue as the screen does", () => {
  const rows = Array.from({ length: 130 }, (_, i): FanPulseRow => {
    const member = i + 1;
    const last = now - 6 * DAY - member * 60_000;
    const account = {
      member, ref: String(1000 + member), name: `Fan ${member}`, handle: null, platform: "fansly", rank: member, total: 130,
      legacy: false, service: false, award: false, gross: String(millsFromDollars(300 + (i % 7) * 100)), lastPaid: null, lastTip: null, lastTask: null,
      accountProbeResolved: true, accountProbeAt: new Date(now), accountMissSince: null, publicFound: null, publicCheckedAt: null, accountContactability: null,
      subscribed: true, seen: null, conversation: `c${member}`, visible: true, history: "complete", head: new Date(last), unavailable: false, incomplete: false,
      queue: null, held: false, dispatched: false, reversal: false, custom: false, elsewhere: member % 3 === 0,
    } as PulseAccount;
    const talk: PulseTalk = {
      conversation: `c${member}`, last: new Date(last), partial: false,
      events: [
        ...[13, 12, 11, 10, 9, 8, 7].map((n): PulseTalk["events"][number] => [now - n * DAY, "in", null, false, false, false, false, false, false, null, "A thought"]),
        [last, "out", "Agent", false, false, false, false, false, false, 1, "I remember"],
      ],
    };
    const row = pulseRow(account, talk, now);
    return {
      ...row, important: i % 2 === 0, recentReturn: i % 5 === 0, reconnect: i % 6 === 1,
      reason: i % 7 === 0 ? "access" : row.reason,
      lane: (["answer", "return", "personal", "check", "hold", "wait"] as const)[i % 6]!,
      signal: (["fade", "soon", "quiet"] as const)[i % 3]!, nextCheck: i % 4 === 0 ? new Date(now + (i % 8 ? 1 : 3) * DAY).toISOString() : null,
      lastTip: i % 9 === 0 ? new Date(now - (i % 2 ? 1 : 8) * DAY).toISOString() : null, account: i % 11 === 0 ? "legacy" : i % 13 === 0 ? "unknown" : "seen",
    };
  });
  const screen = collections(rows, new Date(now).toISOString());
  for (const queue of Object.keys(PULSE_QUEUES) as WbPulseQueue[]) {
    expect([queue, pulseSlice(rows, { queue, now, limit: 200 }).matched]).toEqual([queue, screen[queue].rows.length]);
  }
  expect(Object.keys(screen).filter((queue) => !(queue in PULSE_QUEUES))).toEqual(["later", "seen"]);
});
