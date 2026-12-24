import { Buffer } from "node:buffer";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { fanPulseListSchema, type FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseBurst, PulseChat, PulseMember, PulseOperation, PulsePage } from "@agency_hub_core/db";
import { millsFromDollars, PULSE_QUEUES, pulseSlice, type WbPulseQueue } from "@agency_hub_core/shared";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { DAY, HOUR } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import {
  decidingTasksSince, movedChats, pulseList, readFanPulseCounts, readFanPulsePaged, talkFor, type Keep,
} from "../apps/runtime/src/services/fan-pulse.ts";
import { sourceTemplates } from "../apps/runtime/src/services/fan-sources.ts";
import { collections } from "../apps/workboard/src/screens/fans/pulse/model.ts";

// «Пульс» counted, in parts and out of a memory, over a page given by hand: 130 fans, two viewers. What one viewer's
// other pages say must reach nobody else, whoever read the page first.

const read = vi.hoisted(() => ({ members: vi.fn(), operations: vi.fn(), talks: vi.fn(), tasks: vi.fn(), logins: vi.fn(), templates: vi.fn(), bursts: vi.fn() }));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<object>(),
  pulseMembers: read.members, pulseOperations: read.operations, pulseTalks: read.talks, pulseTasks: read.tasks, pulseOwnLogins: read.logins,
  pulseThreads: async (_db: unknown, _page: number, members: number[]) => members.map((member) => ({ conversation: `c${member}`, head: heads.get(member)! })),
  pulseBursts: read.bursts, pulseOlderIncoming: async () => [], pulseOlderOutgoing: async () => [], sourceTemplateFingerprints: read.templates,
}));

const now = Date.parse("2026-12-22T13:00:00Z");
const heads = new Map<number, Date>();
const page: PulsePage = { id: 10, pageLabel: "here", model: "M", account: "here", platform: "fansly" };
const OTHER = 20;
const FIRST = { user: 1, related: [page.id, OTHER] };
const SECOND = { user: 2, related: [page.id] };
const FANS = 130;
const OLD_TASK = new Date(now - 900 * DAY);

const app = {
  db: { transaction: async (run: (tx: unknown) => unknown) => run({}) },
  config: { encryptionKey: Buffer.alloc(32, 7), encryptionKeyVersion: 1, encryptionKeysByVersion: new Map([[1, Buffer.alloc(32, 7)]]) },
} as unknown as AppContext;

const members = (): PulseMember[] => Array.from({ length: FANS }, (_, i) => ({
  member: i + 1, ref: String(1000 + i), name: `Fan ${i + 1}`, handle: null, platform: "fansly", rank: i + 1, total: FANS,
  legacy: false, service: false, award: false, gross: String(millsFromDollars(300 + (i % 7) * 100)), lastPaid: null, lastTip: null,
}));
const operation = (member: number, viewer: { user: number; related: readonly number[] }): PulseOperation => ({
  platform: "fansly", accountProbeResolved: true, accountProbeAt: new Date(now), accountMissSince: null, publicFound: null, publicCheckedAt: null, accountContactability: null,
  member, subscribed: true, seen: null, conversation: `c${member}`, visible: true, history: "complete", head: heads.get(member)!, unavailable: false, incomplete: false,
  queue: null, held: false, dispatched: false, reversal: false, custom: false,
  // On the other page: every third fan is talking there now, every second was active in some week.
  elsewhere: viewer.related.includes(OTHER) && member % 3 === 0, peerMask: viewer.related.includes(OTHER) && member % 2 === 0 ? 0b10101 : 0,
});
const chat = (conversation: string): PulseChat => {
  const member = Number(conversation.slice(1));
  const last = heads.get(member)!.getTime();
  const line = (at: number, kind: "in" | "out", text: string, sender: number | null) =>
    [at, kind, kind === "out" ? "Agent" : null, false, false, false, false, false, false, sender, text] as PulseChat["events"][number];
  return {
    conversation, last: new Date(last), partial: false,
    // The page's last message to every fan is the first viewer's.
    events: [...[13, 12, 11, 10, 9, 8, 7].map((n) => line(now - n * DAY, "in", "A thought", null)), line(last, "out", "I remember", FIRST.user)],
  };
};

beforeEach(() => {
  vi.useFakeTimers({ now });
  vi.clearAllMocks();
  for (let i = 1; i <= FANS; i++) heads.set(i, new Date(now - 6 * DAY - i * 60_000));
  read.members.mockImplementation(async () => members());
  read.operations.mockImplementation(async (_db: unknown, _page: number, input: { user: number; related: number[]; members: number[] }) =>
    input.members.map((member) => operation(member, input)));
  read.talks.mockImplementation(async (_db: unknown, _page: number, conversations: string[]) => conversations.map(chat));
  read.tasks.mockImplementation(async (_db: unknown, _page: number, fans: { member: number }[], since?: Date) =>
    fans.flatMap(({ member }) => (since && OLD_TASK < since ? [] : [{ member, lastTask: OLD_TASK, confirmation: null, similarPostAt: null }])));
  read.bursts.mockImplementation(async () => []);
  read.logins.mockImplementation(async (_db: unknown, user: number) => [user]);
  return () => { vi.useRealTimers(); };
});

function memory() {
  const kept = new Map<string, unknown>();
  const one: Keep = async <T>(key: string, load: () => Promise<T>) => {
    if (!kept.has(key)) kept.set(key, await load());
    return kept.get(key) as T;
  };
  return { kept, keep: { core: one, recurring: one } };
}
const listed = async (viewer: typeof FIRST | typeof SECOND, keep?: ReturnType<typeof memory>["keep"]) =>
  pulseList(app, page, viewer.user, [...viewer.related], keep ? { keep } : {});

describe("one page, two viewers", () => {
  it("shows each viewer the same page with a memory as without, whoever came first", async () => {
    const [first, second] = [await listed(FIRST), await listed(SECOND)];
    fanPulseListSchema.parse(first);
    expect(first.rows).toHaveLength(FANS);
    // The page they share, seen from two places: talking elsewhere, and whose the last message was.
    const only = (list: typeof first, test: (row: FanPulseRow) => boolean) => list.rows.filter(test).map((row) => row.member);
    const elsewhere = only(first, (row) => second.rows.find((one) => one.member === row.member)!.reason !== row.reason);
    expect(elsewhere).toEqual(first.rows.map((row) => row.member).filter((member) => member % 3 === 0));
    expect(only(first, (row) => !!row.lastByMe)).toHaveLength(FANS);
    expect(only(second, (row) => !!row.lastByMe)).toEqual([]);

    for (const order of [[FIRST, SECOND], [SECOND, FIRST]] as const) {
      const { kept, keep } = memory();
      for (const viewer of [...order, ...order]) expect(await listed(viewer, keep)).toEqual(viewer === FIRST ? first : second);
      expect([...kept.keys()].sort()).toEqual(["pulse:core:10", "pulse:recurring:10"]);
      expect(read.members.mock.calls.length).toBeGreaterThan(0);
    }
  });

  it("asks for the viewer's own facts every time and keeps the page's alone", async () => {
    const { keep } = memory();
    await listed(FIRST, keep);
    read.members.mockClear(); read.talks.mockClear(); read.operations.mockClear();
    await readFanPulsePaged(app, page, SECOND, {}, { keep });
    await readFanPulseCounts(app, { user: SECOND.user, pages: [page], related: SECOND.related }, { keep });
    expect(read.members).not.toHaveBeenCalled();
    expect(read.talks).not.toHaveBeenCalled();
    expect(read.operations.mock.calls.map((call) => [call[2].user, call[2].related])).toEqual([[2, [10]], [2, [10]]]);
  });

  it("reads a chat again once it moved, so a kept page tells of the new message", async () => {
    const { keep } = memory();
    await listed(FIRST, keep);
    heads.set(5, new Date(now - HOUR));
    read.talks.mockClear();
    const { rows } = await listed(FIRST, keep);
    expect(read.talks.mock.calls.map((call) => call[2])).toEqual([["c5"]]);
    expect(rows.find((row) => row.member === 5)!.lastOut).toBe(new Date(now - HOUR).toISOString());
  });
});

describe("a memory and the viewer's snapshot", () => {
  /** An app whose handles say which they are; the memory refuses to be asked while a snapshot is open. */
  function guarded() {
    const snapshot = { snapshot: true };
    let open = false;
    const { kept, keep } = memory();
    const outside = (one: Keep): Keep => (key, load) => {
      if (open) throw new Error(`the memory was asked for ${key} inside the snapshot`);
      return one(key, load);
    };
    const db = {
      transaction: async (run: (tx: unknown) => Promise<unknown>) => {
        open = true;
        try {
          return await run(snapshot);
        } finally {
          open = false;
        }
      },
    };
    return { kept, snapshot, app: { ...app, db } as unknown as AppContext, keep: { core: outside(keep.core), recurring: outside(keep.recurring) } };
  }
  const ways = {
    list: (one: AppContext, options: object) => pulseList(one, page, FIRST.user, [...FIRST.related], options),
    counts: (one: AppContext, options: object) => readFanPulseCounts(one, { ...FIRST, pages: [page] }, options),
    parts: (one: AppContext, options: object) => readFanPulsePaged(one, page, FIRST, { queue: "all" }, options),
  };
  /** The archive's bursts, one an hour around the hours kept: given by the hours asked for, as the query does. */
  const hours = [-9, -8, -7, -6, -5, -4, -1, 0].map((n) => now + n * HOUR);
  const archive = async (_db: unknown, _page: number, spans: { from: Date; to: Date }[], read: { asOf: Date }): Promise<PulseBurst[]> => hours
    .filter((at) => at <= read.asOf.getTime() && spans.some(({ from, to }) => at >= from.getTime() && at < to.getTime())).map((at) => ({ hour: at / 1000, fingerprint: "f", price: "0" }));
  /** Whether each was asked in the snapshot, and the hours. */
  const asked = (snapshot?: object) => read.bursts.mock.calls.map((call) => [call[0] === snapshot, ...(call[2] as { from: Date; to: Date }[]).flatMap(({ from, to }) => [from.getTime(), to.getTime()])]);
  const taken = () => read.talks.mock.calls.map((call) => (call[3] as PulseBurst[]).map((burst) => burst.hour * 1000));

  it.each(Object.entries(ways))("asks for what is kept before the snapshot opens, never in it, and counts a burst once: %s", async (_name, way) => {
    read.bursts.mockImplementation(archive);
    const { app: one, keep, kept, snapshot } = guarded();
    await way(one, { keep });
    expect([...kept.keys()].sort()).toEqual(["pulse:core:10", "pulse:recurring:10"]);
    // The closed hours once for the core and the memory both, then the last six for the core.
    expect(asked(snapshot)).toEqual([[false, now - 175 * DAY - HOUR, now - 6 * HOUR], [false, now - 6 * HOUR, now + HOUR]]);
    // Almost an hour later a chat has moved: inside the snapshot the hours since the kept ones, and nothing before them.
    vi.setSystemTime(now + 59 * 60_000);
    heads.set(5, new Date(now + 50 * 60_000));
    read.bursts.mockClear();
    await way(one, { keep });
    expect(asked(snapshot)).toEqual([[true, now - 6 * HOUR, now + 119 * 60_000]]);
    expect(taken()).toEqual([hours, hours]);
  });

  it.each(Object.entries(ways))("reads every burst inside the snapshot when nothing is kept: %s", async (_name, way) => {
    read.bursts.mockImplementation(archive);
    const { app: one, snapshot } = guarded();
    await way(one, {});
    expect(asked(snapshot)).toEqual([[true, now - 175 * DAY - HOUR, now - 6 * HOUR], [true, now - 6 * HOUR, now + HOUR]]);
    expect(taken()).toEqual([hours]);
  });

  it("works a later part out for the first one's hour", async () => {
    const { next } = await readFanPulsePaged(app, page, FIRST, { queue: "all" });
    read.bursts.mockReset().mockImplementation(archive);
    // The walk began at 13:00; at 14:00 less nine minutes it is still that hour's, past 14:00 the cursor would be too old.
    vi.setSystemTime(now + 9 * 60_000);
    await readFanPulsePaged(app, page, FIRST, { queue: "all", cursor: next! }, { keep: guarded().keep });
    expect(asked()[0]!.slice(1)).toEqual([now - 175 * DAY - HOUR, now - 6 * HOUR]);
  });
});

describe("a queue in parts", () => {
  const walk = async (viewer: typeof FIRST | typeof SECOND, query: { queue?: WbPulseQueue; limit?: number }) => {
    const parts = [await readFanPulsePaged(app, page, viewer, query)];
    while (parts.at(-1)!.next !== null) parts.push(await readFanPulsePaged(app, page, viewer, { ...query, cursor: parts.at(-1)!.next! }));
    return parts;
  };

  it("walks the whole queue by fifty, no fan twice, in the list's own rows", async () => {
    const { rows } = await listed(FIRST);
    const parts = await walk(FIRST, { queue: "all" });
    expect(parts.map((part) => part.rows.length)).toEqual([50, 50, 30]);
    const walked = parts.flatMap((part) => part.rows);
    expect(new Set(walked.map((row) => row.member)).size).toBe(FANS);
    expect(walked).toEqual([...rows].sort((a, b) => b.priority - a.priority || b.grossMills - a.grossMills || a.member - b.member));
    expect(parts.every((part) => part.matched === FANS && part.counts.all === FANS)).toBe(true);
    expect(parts.map((part) => part.calibration === null)).toEqual([false, true, true]);
  });

  it("puts a fan's last task on a row shown however old it is, and reads the old ones for those rows alone", async () => {
    const [first] = await walk(FIRST, { queue: "all", limit: 50 });
    expect(first!.rows.every((row) => row.lastTaskAt === OLD_TASK.toISOString())).toBe(true);
    const calls = read.tasks.mock.calls.slice(0, 2);
    expect(calls.map((call) => [call[2].length, call[3] === undefined])).toEqual([[FANS, false], [50, true]]);
  });

  it("takes a cursor from its own viewer, page, queue and size only", async () => {
    const { next } = await readFanPulsePaged(app, page, FIRST, { queue: "all" });
    const cursor = next!;
    const refused = [
      readFanPulsePaged(app, page, { ...FIRST, user: 3 }, { queue: "all", cursor }),
      readFanPulsePaged(app, page, { ...FIRST, related: [page.id] }, { queue: "all", cursor }),
      readFanPulsePaged(app, { ...page, id: 11 }, FIRST, { queue: "all", cursor }),
      readFanPulsePaged(app, page, FIRST, { queue: "whales", cursor }),
      readFanPulsePaged(app, page, FIRST, { queue: "all", limit: 20, cursor }),
      readFanPulsePaged(app, page, FIRST, { queue: "all", cursor: `${cursor.slice(0, -4)}AAAA` }),
    ];
    for (const one of await Promise.allSettled(refused)) expect(one).toMatchObject({ status: "rejected", reason: { reason: "cursor_invalid" } });
    vi.setSystemTime(now + 11 * 60_000);
    await expect(readFanPulsePaged(app, page, FIRST, { queue: "all", cursor })).rejects.toMatchObject({ reason: "cursor_invalid" });
    await expect(readFanPulsePaged(app, page, FIRST, { queue: "later" })).rejects.toThrow("No such queue");
    await expect(readFanPulsePaged(app, page, FIRST, { limit: 201 })).rejects.toThrow("limit");
  });

  it("counts every queue as the screen does, in under 5 KB", async () => {
    const { rows, asOf } = await listed(FIRST);
    const marked = rows.map((row, i): FanPulseRow => ({
      ...row, important: i % 2 === 0, recentReturn: i % 5 === 0, reconnect: i % 6 === 1,
      reason: i % 7 === 0 ? "access" : row.reason,
      lane: (["answer", "return", "personal", "check", "hold", "wait"] as const)[i % 6]!,
      signal: (["fade", "soon", "quiet"] as const)[i % 3]!, nextCheck: i % 4 === 0 ? new Date(now + (i % 8 ? 1 : 3) * DAY).toISOString() : null,
      lastTip: i % 9 === 0 ? new Date(now - (i % 2 ? 1 : 8) * DAY).toISOString() : null, account: i % 11 === 0 ? "legacy" : i % 13 === 0 ? "unknown" : "seen",
    } as FanPulseRow));
    const screen = collections(marked, new Map(), asOf);
    for (const queue of Object.keys(PULSE_QUEUES) as WbPulseQueue[]) {
      expect([queue, pulseSlice(marked, { queue, now: Date.parse(asOf), limit: 200 }).matched]).toEqual([queue, screen[queue].rows.length]);
    }
    expect(Object.keys(screen).filter((queue) => !(queue in PULSE_QUEUES))).toEqual(["later", "seen"]);
    const counted = await readFanPulseCounts(app, { ...FIRST, pages: [page] });
    expect(counted.pages[0]!.counts.all).toBe(FANS);
    expect(Buffer.byteLength(JSON.stringify(counted))).toBeLessThan(5_000);
  });
});

describe("what decides", () => {
  it("reads again a chat that moved, a new one, and one just written to by the team", () => {
    const at = now - 10 * DAY;
    const core = { asOf: now, threads: [1, 2, 3].map((n) => ({ conversation: `c${n}`, head: new Date(at) })),
      talks: [1, 2, 3].map((n) => ({ ...chat("c1"), conversation: `c${n}`, last: new Date(at) })) };
    const live = (conversation: string | null, head = at, lastSend: number | null = null) => ({ conversation, head: new Date(head), lastSend: lastSend === null ? null : new Date(lastSend) });
    expect(movedChats(core, [live("c1"), live("c2", at + 1), live("c3", at, now + 1000), live("c4"), live(null)])).toEqual(["c2", "c3", "c4"]);
  });

  it("tells a viewer their own messages, never whose the others were", () => {
    const [mine, theirs] = [talkFor(chat("c1"), new Set([1, 9])), talkFor(chat("c1"), new Set([2]))];
    expect(mine.events.at(-1)![9]).toBe(true);
    expect(theirs.events.map((event) => event[9])).toEqual(theirs.events.map(() => false));
  });

  it("looks for deciding tasks as far back as the oldest manual review", () => {
    expect(decidingTasksSince([{}], now).getTime()).toBe(now - 176 * DAY);
    expect(decidingTasksSince([{}, { assessment: { at: (now - 400 * DAY) / 1000 } }], now).getTime()).toBe(now - 400 * DAY);
  });
});

describe("the mass templates of a page", () => {
  it("come from the memory plugged in, a page each, and from the short one without it", async () => {
    read.templates.mockImplementation(async (_db: unknown, id: number) => [`digest-${id}`]);
    const { keep, kept } = memory();
    const templates = keep.core;
    for (const id of [1, 2, 1]) expect(await sourceTemplates(app.db, id, { templates })).toEqual([`digest-${id}`]);
    expect([...kept.keys()]).toEqual(["sources:templates:1", "sources:templates:2"]);
    expect(read.templates).toHaveBeenCalledTimes(2);
    await Promise.all([sourceTemplates(app.db, 1), sourceTemplates(app.db, 1)]);
    expect(read.templates).toHaveBeenCalledTimes(3);
    vi.setSystemTime(now + 61_000);
    await sourceTemplates(app.db, 1);
    expect(read.templates).toHaveBeenCalledTimes(4);
  });
});
