import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Db from "@agency_hub_core/db";
import { wbNeedText, type WbEvent, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

import { workboardAddressOf } from "../apps/runtime/src/workboard/screens.ts";
import type * as Wire from "../apps/runtime/src/workboard/wire.ts";

// The two pieces of the page's rows over a stand-in table whose clock moves with every part read: what the second piece
// brings, and that a database gone in the middle of it takes neither the page nor the process.

const table = vi.hoisted(() => ({
  access: false,
  mark: "one",
  bytes: {} as Record<string, number>,
  docs: {} as Record<string, Record<string, unknown>>,
  ms: 0,
  away: "",
  read: [] as string[],
  after: [] as (string | null)[],
}));
vi.mock("../apps/runtime/src/workboard/moment.ts", async () => {
  const { WB_KINDS } = await import("../apps/runtime/src/workboard/registry.ts");
  const kinds = new Map(WB_KINDS.map(({ kind, schema }) => [kind, { schema, filledFrom: "2026-01-01" }]));
  return { WB_SCHEMA: 1, readWbMoment: async () => ({
    kinds, cursor: "c:1.w:1", epoch: "1.1", health: {}, revs: { chat: 1, work: 1 },
    lanes: { chat: { floorRev: 1, appliedAt: new Date(), beatAt: new Date() }, work: { floorRev: 0, appliedAt: new Date(), beatAt: new Date() } },
  }) };
});
vi.mock("../apps/runtime/src/workboard/wire.ts", async (original) => ({
  ...(await original<typeof Wire>()),
  wireOf: ({ kind, key }: { kind: string; key: string }, _viewer: unknown, _journal: boolean, roster: boolean) => {
    const doc = table.docs[kind]?.[key] ?? "x".repeat(table.bytes[kind] ?? 0);
    const x = roster && kind === "pulse" && typeof doc === "object" && "reading" in doc ? { ...doc, reading: null } : doc;
    return { k: kind, i: key, r: 1, x };
  },
}));
function testKeys({ kind, keys }: WbNeed, after: string | null) {
  return (keys ?? Object.keys(table.docs[kind] ?? { 1: 1, 2: 1 })).filter((key) => after === null || key > after)
    .map((key) => ({ kind, key, audience: { all: true } }));
}
vi.mock("@agency_hub_core/db", async (original) => ({
  ...(await original<typeof Db>()),
  readWbAccess: async (_: unknown, signed: Db.WbSignIn[]) => ({ mark: table.mark, expired: new Set(signed.filter((one) => one.session === 9)) }),
  readWbQueues: async () => ({ chat: { marksSince: null, askedSince: null }, work: { marksSince: null, askedSince: null } }),
  readWbChanges: async (_: unknown, from: { chat: number; work: number }, _max: number, without: readonly string[]) => {
    expect(from).toEqual({ chat: 1, work: 0 });
    return ["sale", "custom", "customDetail", "report", ...(table.access ? ["person"] : [])].filter((kind) => !without.includes(kind))
      .map((kind) => ({ lane: "work", rev: 1, kind, key: "s", gone: null, audience: { all: true } }));
  },
  readWbScreenKeys: async (_: unknown, needs: WbNeed[]) => new Map(needs.map((need) => [need, { rows: testKeys(need, null), more: false }])),
  readWbKeys: async (_: unknown, need: WbNeed, after: string | null) => {
    table.after.push(after);
    return testKeys(need, after);
  },
  readWbRows: async (_: unknown, [{ kind, keys }]: [Required<WbNeed>]) => {
    table.read.push(kind);
    vi.setSystemTime(Date.now() + table.ms);
    if (kind === table.away) throw new Error("terminating connection");
    return keys.map((key) => ({ kind, key }));
  },
}));
const { WorkboardFeed } = await import("../apps/runtime/src/workboard/stream.ts");
const { readRowsAnswer } = await import("../apps/runtime/src/workboard/portions.ts");
const { readSnapshotRows } = await import("../apps/runtime/src/workboard/snapshot.ts");

const viewer: WbViewer = {
  userId: 1, role: "owner", owner: true, personId: null, ownLogins: new Set([1]), pages: null, assignedPages: null, chatPages: null, customsPages: null, reportUsers: new Set(),
  ledPages: new Set(), cardLogins: new Set(), sourceBindings: null, teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(),
};
const app = { db: { transaction: (run: (tx: object) => unknown) => run({}) } } as never;
/** «Кастомы»: `customBoard`, `custom` and `finding` after what every screen has, and the menu behind them. */
const read = (until: { first: number; rest: number }) =>
  readSnapshotRows(app, { viewer, only: null } as never, workboardAddressOf("/workboard/customs")!, "b", new Date(), { first: Date.now() + until.first, rest: Date.now() + until.rest });
const FIRST = ["page", "person", "sourceHealth", "customBoard", "custom", "finding"];
const MENU = ["matter", "matterCheck", "waitingOrders", "source", "pulsePage"];
const texts = (needs: readonly WbNeed[] | undefined) => needs?.map(wbNeedText);

const unheard: unknown[] = [];
const hear = (reason: unknown) => { unheard.push(reason); };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T09:00:00Z") });
  Object.assign(table, { access: false, mark: "one", bytes: {}, docs: {}, ms: 0, away: "", read: [], after: [] });
  unheard.length = 0;
  process.on("unhandledRejection", hear);
});
afterEach(() => {
  process.off("unhandledRejection", hear);
  vi.useRealTimers();
});

describe("access changes on the stream", () => {
  it.each(["removed", "unavailable", "retained", "other lane"])("checks access before the next frame when %s", async (mode) => {
    table.access = mode !== "other lane";
    const reader = { viewer, only: null };
    const seen: WbEvent[] = [];
    const check = vi.fn(async () => {
      if (mode === "unavailable") throw new Error("offline");
      if (mode === "removed" || mode === "other lane") return "refused" as const;
      return reader;
    });
    const feed = new WorkboardFeed({
      db: (app as { db: Db.Database }).db, connectionString: "", build: "b", logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    try {
      const leave = await feed.join({
        session: "s", logins: [1], reader, from: { cursor: "c:1.w:0", epoch: "1.1" }, brief: false,
        check, tell: (event) => seen.push(event), end: () => undefined,
      });
      leave();
      if (mode !== "retained") {
        expect(seen.some((event) => event.t === "rows")).toBe(false);
        if (mode === "unavailable") {
          expect(seen.map(({ t }) => t)).toEqual(["bye"]);
        } else expect(seen.at(-1)).toEqual({ t: "resync", why: "rights" });
      } else {
        expect(seen.some((event) => event.t === "rows")).toBe(true);
      }
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      await feed.drain();
    }
  });

  it("allows another reader to join while the first one's grant is being checked", async () => {
    table.access = true;
    const reader = { viewer, only: null };
    const seen: WbEvent[] = [];
    let began!: () => void, finish!: () => void;
    const started = new Promise<void>((ready) => { began = ready; });
    const slow = new Promise<void>((ready) => { finish = ready; });
    const feed = new WorkboardFeed({
      db: (app as { db: Db.Database }).db, connectionString: "", build: "b", logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    const base = { session: "s", logins: [1], reader, brief: false, end: () => undefined };
    const first = feed.join({
      ...base, from: { cursor: "c:1.w:0", epoch: "1.1" },
      check: async () => { began(); await slow; return reader; }, tell: (event) => seen.push(event),
    });
    try {
      await started;
      const second: WbEvent[] = [];
      const next = feed.join({ ...base, from: {}, check: async () => reader, tell: (event) => second.push(event) });
      await vi.waitFor(() => expect(second[0]?.t).toBe("hello"), { timeout: 500, interval: 5 });
      expect(seen).toEqual([]);
      finish();
      const [leave, done] = await Promise.all([first, next]);
      expect(seen.map((event) => event.t)).toEqual(["hello", "rows"]);
      leave();
      done();
    } finally {
      finish();
      await feed.drain();
    }
  });

  it("ties a stream to the grant at sign-in, even before the first row", async () => {
    const feed = new WorkboardFeed({
      db: (app as { db: Db.Database }).db, connectionString: "", build: "b", logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    try {
      const open = async (mark: string, from: { cursor?: "c:1.w:0"; epoch?: string }) => {
        const reader = { viewer, only: null, mark };
        const check = vi.fn(async () => "refused" as const);
        const seen: WbEvent[] = [];
        const close = await feed.join({ session: "s", logins: [1], reader, from, brief: false, check, tell: (evt) => seen.push(evt), end: () => undefined });
        close();
        return [check.mock.calls.length, seen.at(-1)?.t];
      };
      expect(await open("one", { cursor: "c:1.w:0", epoch: "1.1" })).toEqual([0, "rows"]);
      expect(await open("former", {})).toEqual([1, "resync"]);
    } finally {
      await feed.drain();
    }
  });

  it("does not deliver a revoked session's first frame even if the notification never arrived", async () => {
    const feed = new WorkboardFeed({
      db: (app as { db: Db.Database }).db, connectionString: "", build: "b", logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    const check = vi.fn(async () => "signed_out" as const);
    const open = async (session: number) => {
      const reader = { viewer, only: null, mark: "one", signIn: { login: 1, session, device: null } };
      const seen: WbEvent[] = [];
      const leave = await feed.join({ session: String(session), logins: [1], reader, from: { cursor: "c:1.w:0", epoch: "1.1" },
        brief: false, check, tell: (evt) => seen.push(evt), end: () => undefined });
      leave();
      return seen;
    };
    try {
      const [ended, live] = await Promise.all([open(9), open(10)]);
      expect(ended).toEqual([{ t: "revoke", what: "all" }]);
      expect(live.at(-1)?.t).toBe("rows");
      expect(check).not.toHaveBeenCalled();
    } finally {
      await feed.drain();
    }
  });

  it("checks a committed grant change before any corresponding page row arrives", async () => {
    const reader = { viewer, only: null };
    const seen: WbEvent[] = [];
    let revoked = false;
    const check = vi.fn(async () => revoked ? "refused" as const : reader);
    const feed = new WorkboardFeed({
      db: (app as { db: Db.Database }).db, connectionString: "", build: "b", logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    const base = { session: "s", logins: [1], reader, brief: false, end: () => undefined };
    try {
      const first = await feed.join({ ...base, from: { cursor: "c:1.w:0", epoch: "1.1" }, check, tell: (event) => seen.push(event) });
      const wake = async () => (await feed.join({ ...base, from: {}, check: async () => reader, tell: () => undefined }))();
      await wake();
      expect(check).toHaveBeenCalledTimes(1);
      expect(seen.at(-1)?.t).toBe("rows");
      revoked = true;
      table.mark = "later";
      await wake();
      await vi.waitFor(() => expect(seen.at(-1)).toEqual({ t: "resync", why: "rights" }), { timeout: 500, interval: 5 });
      expect(check).toHaveBeenCalledTimes(2);
      first();
    } finally {
      await feed.drain();
    }
  });
});

describe("the rows of a page in two pieces", () => {
  it("never loads rows for a grant that changed between sign-in and the snapshot", async () => {
    const reader = { viewer, only: null, mark: "former" };
    const now = new Date();
    await expect(readRowsAnswer(app, reader, { need: "sale;keys=s" }, "b", now)).rejects.toMatchObject({ statusCode: 409 });
    const address = workboardAddressOf("/workboard/customs")!;
    await expect(readSnapshotRows(app, reader, address, "b", now, { first: +now + 250, rest: +now + 800 })).rejects.toMatchObject({ statusCode: 409 });
    expect(table.read).toEqual([]);
  });

  it("plans the same shift rows for a long range and its visible last 31 days", async () => {
    const reader = { ...viewer, owner: false, role: "chatter", teamPages: new Set([1]) };
    const of = async (from: string) => {
      const address = workboardAddressOf(`/workboard/shifts/mine?from=${from}&to=2026-12-24`)!;
      const { first, rest } = await readSnapshotRows(app, { viewer: reader, only: null }, address, "b", new Date(), { first: Date.now() + 250, rest: Date.now() + 800 });
      await rest?.over;
      return [...first.sets, ...first.rest ?? []].filter(({ kind }) => kind === "shiftQuality" || kind === "sale");
    };
    const visible = await of("2026-11-24");
    expect(visible.length).toBeGreaterThan(0);
    expect(await of("2026-10-15")).toEqual(visible);
  });

  it("prepares only the orders Today's reader can open from the visible lines, in waiting order", async () => {
    const reader = { ...viewer, owner: false, role: "chatter", assignedPages: new Set([1]) };
    const recent = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
    const mine = { owner: { kind: "user", userId: 1 }, pages: [], evidence: {}, unled: false };
    table.docs.matter = {
      ...Object.fromEntries([1, 2, 3, 4].map((id) => [id, {
        ...mine, kind: "custom.not_at_model", openedAt: recent(15 - id), link: `/workboard/customs/K-${id}`,
      }])),
      // A claim goes first even on the last day. Neither the notice nor someone else's task takes a line.
      5: { ...mine, kind: "sale.claim", openedAt: recent(21), link: null },
      6: { ...mine, kind: "people.access_idle", openedAt: recent(1), link: null },
      7: { ...mine, kind: "custom.not_at_model", owner: { kind: "user", userId: 2 }, openedAt: recent(1), link: "/workboard/customs/K-7" },
    };
    table.docs.custom = Object.fromEntries([11, 12, 13, 14].map((id) => [id, {
      state: "shot", firstPaidAt: recent(20 - id), stateAt: recent(id),
    }]));
    const now = new Date();
    const { first, rest } = await readSnapshotRows(app, { viewer: reader, only: null }, workboardAddressOf("/workboard/today")!, "b", now, { first: +now + 250, rest: +now + 800 });
    await rest?.over;
    expect(first.rows.some(({ k }) => k === "customDetail")).toBe(false);
    expect(first.rest?.find(({ kind }) => kind === "customDetail")?.keys).toEqual(["4", "3", "14", "13", "12"]);
    expect(rest?.soFar().rows.filter(({ k }) => k === "customDetail").map(({ i }) => i).sort()).toEqual(["12", "13", "14", "3", "4"]);
  });

  it("names what follows a whole first piece, and brings it", async () => {
    const { first, rest } = await read({ first: 250, rest: 800 });
    expect([first.sets.map(({ kind }) => kind), texts(first.rest)]).toEqual([FIRST, MENU]);
    expect(first.sets).toContainEqual({ kind: "custom", days: { from: "2026-11-24", to: "9999-12-31" } });
    await rest!.over;
    expect(texts(rest!.soFar().sets)).toEqual(MENU);
    expect(table.read).toEqual([...FIRST, ...MENU]);
  });

  it.each([
    ["too heavy", { bytes: { custom: 100_000 } }, 5], ["late", { ms: 65 }, 4],
  ])("ends at a part that is %s: the tab asks for it and for the menu, nothing is read twice", async (_, how, reads) => {
    Object.assign(table, how);
    const { first, rest } = await read({ first: 250, rest: 800 });
    expect(rest).toBeNull();
    expect(first.rest).toBeUndefined();
    expect(texts(first.sets)).toEqual(FIRST.slice(0, 4));
    expect(table.read).toEqual(FIRST.slice(0, reads));
  });

  it("sends the parts read by the end of their time", async () => {
    table.ms = 40;
    const { rest } = await read({ first: 250, rest: 350 });
    await rest!.over;
    const { sets, rows } = rest!.soFar();
    expect(texts(sets)).toEqual(MENU.slice(0, 3));
    expect(new Set(rows.map((row) => row.k))).toEqual(new Set(MENU.slice(0, 3)));
  });

  it("survives a database gone behind the first piece, whether anybody still waits or not", async () => {
    table.away = "waitingOrders";
    const { rest } = await read({ first: 250, rest: 800 });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(texts(rest!.soFar().sets)).toEqual(MENU.slice(0, 2));
    expect(unheard).toEqual([]);
    await expect(rest!.over).rejects.toThrow("terminating");
  });

  it("only preloads complete small shifts for the directory or the selected page, and caps the total", async () => {
    const index = (n: number) => ({ named: { shift: Array.from({ length: n }, (_, j) => [11 + j, 1 + j]), risk: [[22, 3]], answer: [[33, 5]] } });
    table.docs = {
      page: { 7: { label: "first" }, 8: { label: "second" } },
      pulsePage: { 7: index(2), 8: index(1) },
    };
    const restOf = async (search: string) => {
      const url = workboardAddressOf("/workboard/reactivation" + search)!;
      const { first, rest } = await readSnapshotRows(app, { viewer, only: null }, url, "b", new Date(), { first: Date.now() + 250, rest: Date.now() + 800 });
      await rest!.over;
      expect(texts(rest!.soFar().sets)).toEqual(texts(first.rest));
      return texts(first.rest?.filter((part) => part.kind === "pulse" || part.kind === "presence"));
    };
    expect(await restOf("")).toEqual(["presence;keys=7,8", "pulse;keys=7:11,7:12,8:11"]);
    expect(await restOf("?pulsePage=second")).toEqual(["presence;keys=8", "pulse;keys=8:11"]);
    expect(await restOf("?pulsePage=second&queue=answer")).toEqual(["presence;keys=8", "pulse;keys=8:33"]);
    expect(await restOf("?pulsePage=first&queue=risk")).toEqual(["presence;keys=7", "pulse;keys=7:22"]);
    expect(await restOf("?queue=risk")).toEqual([]);
    expect(await restOf("?pulsePage=absent")).toEqual([]);
    expect(await restOf("?pulsePage=first&queue=all")).toEqual([]);
    expect(await restOf("?mode=compare")).toEqual([]);
    table.docs.pulsePage![8] = index(60);
    expect(await restOf("")).toEqual([]);
  });

  it("can close the sales gap after chat history expired, without ignoring rights or narrowing rules", async () => {
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const { epoch, rights } = await ask({ need: "sale;keys=s" });
    const lostChat = { since: "c:0.w:0", epoch, rights };
    expect((await ask(lostChat)).changes).toBeNull();
    const sales = { ...lostChat, workOnly: "1" } as const;
    // A live tab can have a custom order open. A new fan and the link to their chat must arrive together.
    expect((await ask(sales)).changes?.map((row) => row.k)).toEqual(["sale", "custom", "customDetail", "report"]);
    expect((await ask({ ...lostChat, since: "c:1.w:0" })).changes?.map((row) => row.k)).toEqual(["sale", "custom"]);
    expect((await ask({ ...sales, rights: "other" })).changes).toBeNull();
    expect((await ask({ ...sales, epoch: "old" })).changes).toBeNull();
    expect(() => ask(sales, [])).toThrow();
  });

  it("returns a period of sales together, still bounding mixed, narrow and continued reads", async () => {
    table.bytes = { sale: 800_000, custom: 800_000 };
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const month: WbNeed = { kind: "sale", days: { from: "2026-11-25", to: "2026-12-24" } };
    const need = [wbNeedText(month)];
    const all = await ask({ need });
    expect([all.rows.length, all.sets, all.more]).toEqual([2, [month], null]);
    table.bytes.work = 1_800_000;
    const heavy = await ask({ need: [wbNeedText({ ...month, kind: "work" }), ...need] });
    expect(heavy.rows).toHaveLength(2);
    expect((await ask({ more: heavy.more! })).more).not.toBeNull();
    expect((await ask({ need }, [month])).more).not.toBeNull();
    const mixed = await ask({ need: ["custom;keys=9", ...need] });
    expect(mixed.rows).toHaveLength(1);
    expect((await ask({ more: mixed.more! })).more).not.toBeNull();
  });

  it("never certifies a skipped interval or uses its cursor for the next kind", async () => {
    const days = { from: "2026-11-25", to: "2026-12-24" };
    const sale: WbNeed = { kind: "sale", days };
    const work: WbNeed = { kind: "work", days };
    const needs = [sale, work].map(wbNeedText);
    const more = Buffer.from(JSON.stringify({ tier: true, needs, after: "1", cursor: "c:1.w:1", epoch: "1.1" })).toString("base64url");
    const ask = (held: WbNeed, only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, { more, held: wbNeedText(held) }, "b", new Date());
    const skipped = await ask(sale);
    expect([skipped.sets, skipped.rows.map(({ i }) => i), table.after]).toEqual([[work], ["1", "2"], [null]]);
    // A held middle is not an entitlement to either end. Neither new question inherits the old cursor.
    const partial = await ask({ kind: "sale", days: { from: "2026-11-26", to: "2026-12-23" } });
    expect(partial.sets).toEqual([
      { kind: "sale", days: { from: days.from, to: days.from } },
      { kind: "sale", days: { from: days.to, to: days.to } },
      work,
    ]);
    const personal = await ask({ ...sale, users: [1] });
    expect([personal.sets, personal.rows.map(({ i }) => i)]).toEqual([[sale, work], ["2", "1", "2"]]);
    expect((await ask(sale, [sale])).sets).toEqual([sale]);
  });

  it("skips an entire received kind and the rule only in the background without carrying over the old key", async () => {
    const rule = "dayPage;keys=rule";
    const needs = ["page", rule, "sale;holders=2;days=2026-12-01..2026-12-24"];
    const more = Buffer.from(JSON.stringify({ tier: true, needs, after: "1", cursor: "c:1.w:1", epoch: "1.1" })).toString("base64url");
    const held = ["page", rule, "sale;holders=3;days=2026-12-01..2026-12-24"];
    const call = (query: { need?: string[]; more?: string }) => readRowsAnswer(app, { viewer, only: null }, { ...query, held }, "b", new Date());
    const gap = await call({ more });
    expect([texts(gap.sets), gap.rows.map(({ i }) => i), table.after]).toEqual([needs.slice(2), ["1", "2"], [null]]);
    expect(texts((await call({ need: needs })).sets)).toEqual(needs);
  });

  it("separates the roster and its readings only on request, preserving full overlapping reads", async () => {
    const reading = { lines: [], work: {} };
    table.docs.pulse = { "1": { member: 1, reading }, "2": { member: 2 } };
    const full = "pulse;pages=7";
    const ask = (need: string[], pulseThrough?: number, pulseRoster?: "1") =>
      readRowsAnswer(app, { viewer, only: null }, { need, pulseThrough, pulseRoster, pulseBuild: "b" }, "b", new Date());
    const all = await ask([full]);
    expect(all.rows.map((row) => row.x)).toEqual(Object.values(table.docs.pulse));
    expect((await ask([full], undefined, "1")).rows.map((row) => row.x)).toEqual([{ member: 1, reading: null }, { member: 2 }]);
    expect((await ask(["pulse;keys=1", full], 1)).rows).toEqual(all.rows);
    expect((await ask([full], 0)).rows).toEqual(all.rows);
    const rollback = await readRowsAnswer(app, { viewer, only: null },
      { need: [full], pulseThrough: 1, pulseBuild: "newer" }, "b", new Date());
    expect(rollback.rows).toEqual(all.rows);
    expect(rollback.readings).toBeUndefined();
    expect(await ask([full], 1)).toMatchObject({
      rows: [], sets: all.sets, readings: [{ i: "1", r: 1, reading }, { i: "2", r: 1, reading: null }],
    });
  });

  it("counts the missing details against the transfer limit, including on a second portion", async () => {
    const held = "x".repeat(2_060_000);
    const small = { lines: [], work: {} };
    table.docs.pulse = { "1": { held, reading: small }, "2": { held, reading: small } };
    const ask = (more?: string) => readRowsAnswer(app, { viewer, only: null },
      { ...(more ? { more } : { need: ["pulse;pages=7"] }), pulseThrough: 1, pulseBuild: "b" }, "b", new Date());
    const all = await ask();
    expect([all.more, all.rows.length, all.readings?.length]).toEqual([null, 0, 2]);
    const reading = { lines: [held], work: {} };
    table.docs.pulse = { "1": { reading }, "2": { reading } };
    const first = await ask();
    expect(first.more).not.toBeNull();
    expect(first.readings?.map((row) => row.i)).toEqual(["1"]);
    const rest = await ask(first.more!);
    expect([rest.more, rest.readings?.map((row) => row.i)]).toEqual([null, ["2"]]);
  });

  it("enlarges explicit page reads only, never mixed continuations or a narrow reader", async () => {
    table.bytes = { pulse: 800_000, custom: 800_000 };
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const page = await ask({ need: ["pulse;pages=7"] });
    expect([page.rows.length, page.more]).toEqual([2, null]);
    expect((await ask({ need: ["pulse;keys=7:1,7:2"] })).more).not.toBeNull();
    expect((await ask({ need: ["pulse;pages=7"] }, [{ kind: "pulse", pages: [7] }])).more).not.toBeNull();
    const mixed = await ask({ need: ["custom;keys=9", "pulse;pages=7"] });
    expect(mixed.rows).toHaveLength(1);
    expect((await ask({ more: mixed.more! })).more).not.toBeNull();
  });
});
