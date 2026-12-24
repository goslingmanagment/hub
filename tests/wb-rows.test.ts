import { describe, expect, it } from "vitest";

import { narrowed, parseWbCursor, probeDue, sortedAudience, visible, wbCanonicalJson, wbCursorOf, type WbAudience, type WbViewer } from "@agency_hub_core/shared";

import { wbContentHash } from "../apps/runtime/src/workboard/content-hash.ts";
import type { WbComputed, WbInput, WbKind } from "../apps/runtime/src/workboard/kind.ts";
import { timeCheckedClient, timeInSql, WbTimeInSqlError } from "../apps/runtime/src/workboard/read.ts";
import { dayPageKind } from "../apps/runtime/src/workboard/kinds/dayPage.ts";
import { waitsForRows } from "../apps/runtime/src/workboard/own-write.ts";
import { assertComputed, wbRegistry } from "../apps/runtime/src/workboard/registry.ts";

// Workboard's rows, the pure half: who sees one, when it changes by itself, what tells one content from another, what the
// projector's SQL may not ask. The tables are wb-track and wb-rows .integration.

const viewer = (input: Partial<WbViewer> = {}): WbViewer => ({
  userId: 1, role: "chatter", ownLogins: new Set([1]), personId: null, owner: false, pages: new Set(), assignedPages: new Set(), chatPages: new Set(), customsPages: new Set(),
  reportUsers: new Set([1]), ledPages: new Set(), cardLogins: new Set(), sourceBindings: new Set(), teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(), ...input,
});

const OWNER = viewer({ role: "owner", owner: true, pages: null, assignedPages: null, chatPages: null, customsPages: null, sourceBindings: null, reportUsers: new Set([1, 2, 3]) });
const CHATTER = viewer({ userId: 2, ownLogins: new Set([2, 3]), personId: 20, pages: new Set([10]), assignedPages: new Set([10]), customsPages: new Set([11]), sourceBindings: new Set([30]), reportUsers: new Set([2, 3]) });
const LEAD = viewer({ role: "team_lead", userId: 4, chatPages: new Set([10]), ownLogins: new Set([4]), pages: new Set([10, 11]), assignedPages: new Set([10]), ledPages: new Set([10]), reportUsers: new Set([2, 4]), cardLogins: new Set([2, 4]) });
const NOBODY = viewer({ userId: 9, ownLogins: new Set([9]), reportUsers: new Set([9]) });

describe("who sees a row", () => {
  it.each<[string, WbAudience, boolean[]]>([
    //                                                       owner  chatter lead  nobody
    ["everyone", { all: true }, [true, true, true, true]],
    ["nobody at all", {}, [false, false, false, false]],
    ["the live owner", { owner: true }, [true, false, false, false]],
    ["whoever leads a team", { lead: true }, [false, false, true, false]],
    ["the readers of a page", { pages: [10, 12] }, [true, true, true, false]],
    ["the readers of a page they do not have", { pages: [12] }, [true, false, false, false]],
    ["the conversations of a page, not its readers", { chatPages: [10] }, [true, false, true, false]],
    ["no page: whoever sees every one", { pages: [] }, [true, false, false, false]],
    ["the customs of a page, not its readers", { customsPages: [11] }, [true, true, false, false]],
    ["an order of no page", { customsPages: [] }, [true, false, false, false]],
    ["a traffic source", { bindings: [30] }, [true, true, false, false]],
    ["the pages of a team lead's login, never a chatter's", { managedPages: [10] }, [false, false, true, false]],
    ["another login of the same person", { logins: [3] }, [false, true, false, false]],
    ["a person", { persons: [20] }, [false, true, false, false]],
    ["whose shifts these are and their lead", { reportOf: [2] }, [true, true, true, false]],
    ["either of two", { logins: [9], owner: true }, [true, false, false, true]],
  ])("%s", (_name, audience, seen) => {
    expect([OWNER, CHATTER, LEAD, NOBODY].map((one) => visible(audience, one))).toEqual(seen);
  });

  it("calls narrower every change that takes the row from somebody", () => {
    const audiences: WbAudience[] = [
      {}, { all: true }, { owner: true }, { lead: true }, { lead: true, owner: true },
      ...(["pages", "chatPages", "customsPages", "bindings", "managedPages", "logins", "persons", "reportOf"] as const)
        .flatMap((list) => [[], [1], [2], [1, 2], [10], [10, 11], [20], [30]].flatMap((ids) => [{ [list]: ids }, { [list]: ids, owner: true as const }])),
      { pages: [10], logins: [2] }, { pages: [11], logins: [2] }, { pages: [10], reportOf: [2] },
    ];
    const missed: string[] = [];
    let taken = 0;
    for (const before of audiences) {
      for (const after of audiences) {
        if (![OWNER, CHATTER, LEAD, NOBODY].some((one) => visible(before, one) && !visible(after, one))) continue;
        taken += 1;
        if (!narrowed(before, after)) missed.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      }
    }
    expect(missed).toEqual([]);
    expect(taken).toBeGreaterThan(1_000);
  });

  it("does not call narrower what only added", () => {
    expect(narrowed({}, { owner: true })).toBe(false);
    expect(narrowed({ pages: [2, 1] }, { pages: [1, 2, 3], owner: true })).toBe(false);
    expect(narrowed({ pages: [1], lead: true }, { all: true })).toBe(false);
    expect(narrowed({ all: true }, { all: true })).toBe(false);
  });
});

it("tells what a login's card says to whoever opens the cards of its team, and of the pages they read", () => {
  // Login 2 worked on page 10 and 5 never did, both of the lead's team; 6 looked in on their page once; 7 works elsewhere.
  const login = (userId: number, worked: number[]) => ({
    userId, username: `login-${userId}`, personId: null, displayName: null, firstAt: null, pages: worked,
    card: { role: "chatter", state: "active" as const, disabledAt: null, pages: [{ id: 10, label: "mia-1" }, { id: 12, label: "ada-1" }] },
  });
  const doc = { is: "rule" as const, ruleFrom: null, knownSince: null, logins: [login(2, [10]), login(5, []), login(6, [10]), login(7, [12])] };
  const row = { key: "rule", pageId: null, userId: null, day: null, doc, ownerDoc: null, audience: { all: true as const }, dueAt: null };
  const cardsTo = (one: WbViewer) => {
    const told = dayPageKind.forViewer(row, one) as { logins: { userId: number; card?: { pages: string[] } }[] };
    return Object.fromEntries(told.logins.map(({ userId, card }) => [userId, card?.pages ?? null]));
  };
  expect(cardsTo(OWNER)).toEqual({ 2: ["mia-1", "ada-1"], 5: ["mia-1", "ada-1"], 6: ["mia-1", "ada-1"], 7: ["mia-1", "ada-1"] });
  expect(cardsTo({ ...LEAD, cardLogins: new Set([2, 4, 5]) })).toEqual({ 2: ["mia-1"], 5: ["mia-1"], 6: ["mia-1"] });
  // Given «видит команду» and leading nobody.
  expect(cardsTo(viewer({ userId: 8, ownLogins: new Set([8]), pages: new Set([10]), cardLogins: new Set([2, 5, 8]) }))).toEqual({ 2: ["mia-1"], 5: ["mia-1"], 6: ["mia-1"] });
  expect(cardsTo(CHATTER)).toEqual({ 2: null, 6: null });
});

describe("when a row changes by itself", () => {
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const start = Date.parse("2026-12-24T07:07:13.500Z");
  const after = (minutes: number) => new Date(start + minutes * MINUTE);

  it("is never later than a run through every minute of the day", () => {
    // A row as the screens have them: a count of whole hours, a lamp by age, a step past a moment, a day's name.
    const row = (now: Date) => {
      const minutes = (now.getTime() - start) / MINUTE;
      return {
        waits: minutes < 47 ? "calm" : minutes < 130 ? "long" : "late", hours: Math.floor((minutes + 25) / 60),
        ended: minutes > 611.25, day: new Date(now.getTime() + 3 * 60 * MINUTE).toISOString().slice(0, 10),
      };
    };
    let found = 0;
    for (let from = 0; from < 24 * 60; from += 7) {
      const now = after(from);
      const due = probeDue(row, now, DAY, []);
      const current = wbCanonicalJson(row(now));
      let minute = 1;
      while (wbCanonicalJson(row(new Date(now.getTime() + minute * MINUTE))) === current) minute += 1;
      const changedBy = now.getTime() + minute * MINUTE;
      expect(due.getTime()).toBeLessThanOrEqual(changedBy + 30_000);
      expect(due.getTime()).toBeGreaterThan(changedBy - MINUTE - 1);
      expect(wbCanonicalJson(row(due))).not.toBe(current);
      found += 1;
    }
    expect(found).toBe(206);
  });

  it("finds a moment it was told of to the millisecond, on either side of it", () => {
    const at = after(100);
    expect(probeDue((now) => now >= at, after(0), DAY, [at])).toEqual(at);
    expect(probeDue((now) => now > at, after(0), DAY, [at])).toEqual(new Date(at.getTime() + 1));
    // Told of, a change that comes and goes between two steps is found too.
    const [open, shut] = [after(16), after(20)];
    expect(probeDue((now) => now >= open && now < shut, after(0), DAY, [null, shut, open])).toEqual(open);
  });

  it("comes back at the horizon when nothing changes before it", () => {
    expect(probeDue(() => "same", after(0), DAY, [])).toEqual(after(24 * 60));
    expect(probeDue((now) => now > after(24 * 60 + 1), after(0), DAY, [after(-5), after(0), after(24 * 60 + 1)])).toEqual(after(24 * 60));
    expect(probeDue((now) => now >= after(7), after(0), 7 * MINUTE, [])).toEqual(after(7));
    expect(() => probeDue(() => 1, after(0), DAY, [new Date("no")])).toThrow(RangeError);
  });
});

describe("what tells one content from another", () => {
  it("writes one text whatever the order of the keys", () => {
    expect(wbCanonicalJson({ b: 1, a: { d: null, c: ["x", 2.5, true] }, gone: undefined })).toBe('{"a":{"c":["x",2.5,true],"d":null},"b":1}');
    expect(wbCanonicalJson({ b: 1, a: 2 })).toBe(wbCanonicalJson({ a: 2, b: 1 }));
    expect(wbCanonicalJson([1, 2])).not.toBe(wbCanonicalJson([2, 1]));
    expect(wbCanonicalJson(-0)).toBe("0");
    // What came back from jsonb has the same text as what went in.
    const doc = { z: "«ё» \u2028 \"q\"", a: [{ y: 1e21 / 1e6, x: "" }], n: Object.assign(Object.create(null) as object, { k: 1 }) };
    expect(wbCanonicalJson(JSON.parse(JSON.stringify(doc)))).toBe(wbCanonicalJson(doc));
  });

  it.each([
    ["a date", { at: new Date(0) }, "$.at: Date"], ["a bigint", { mills: [1n] }, "$.mills[0]: bigint"],
    ["no number", { x: Number.NaN }, "$.x: a number"], ["a number past 2^53", { x: 2 ** 53 }, "$.x: a number"],
    ["a hole", [1, undefined], "$[1]: undefined"], ["a map", { m: new Map() }, "$.m: Map"],
  ])("refuses %s and names its place", (_name, value, message) => {
    expect(() => wbCanonicalJson(value)).toThrow(message);
  });

  it("covers the place, both documents and the audience, whatever its order", () => {
    const row = { pageId: 1, userId: 2, day: "2026-12-24", doc: { a: 1 }, ownerDoc: null, audience: { pages: [1, 2] } };
    const hash = wbContentHash(row).toString("hex");
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(wbContentHash({ ...row, audience: { pages: [2, 1, 1] } }).toString("hex")).toBe(hash);
    const others: Partial<typeof row | { ownerDoc: object; audience: WbAudience }>[] = [
      { pageId: 2 }, { userId: 1 }, { day: "2026-12-23" }, { doc: { a: 2 } }, { ownerDoc: {} }, { audience: { pages: [1] } }, { audience: { customsPages: [1, 2] } },
    ];
    expect(new Set([hash, ...others.map((other) => wbContentHash({ ...row, ...other }).toString("hex"))]).size).toBe(others.length + 1);
    expect(sortedAudience({ logins: [10, 9, 10], owner: true })).toEqual({ logins: [9, 10], owner: true });
  });

  it("reads a cursor back and nothing that only looks like one", () => {
    expect(parseWbCursor(wbCursorOf({ chat: 18231, work: 0 }))).toEqual({ chat: 18231, work: 0 });
    for (const text of ["", "c:1", "w:1.c:1", "c:1.w:-1", "c:1.w:1 ", "c:1.w:9999999999999999", "c:1e3.w:1"]) expect(parseWbCursor(text)).toBeNull();
  });
});

describe("the clock in a kind's SQL", () => {
  it.each([
    ["select now()", "now("], ["select NOW ()", "NOW ("], ["select pg_catalog.now()", "now("], ["select now/**/()", "now ("],
    ["select 1 where at > current_date - 1", "current_date"], ["select current_timestamp(3)", "current_timestamp"],
    ["select LocalTimestamp", "LocalTimestamp"], ["select clock_timestamp()", "clock_timestamp("],
    ["select statement_timestamp()", "statement_timestamp("], ["select transaction_timestamp()", "transaction_timestamp("],
    ["select timeofday()", "timeofday("], ["select 'it''s' || current_time", "current_time"],
    ["select e'\\'' , now() , ''", "now("], ["select 1 -- a note\n, now()", "now("], ["select $a$ $b$ $a$, now()", "now("],
    ["select /* one /* two */ still */ now()", "now("],
  ])("is found in %s", (text, found) => {
    expect(timeInSql(text)).toBe(found);
  });

  it.each([
    "select 1", "select $1::timestamptz, $2, now from t", "select known(1), knows_now_ from t", "select snow() from t", "select -- now()\n 1",
    "select /* now() /* now() */ now() */ 1", "select 'now()', 'it''s now()'", "select e'\\'now()', E'\\\\' from t", "select $$now()$$, $q$ current_date $$ $q$",
    'select "current_date", t."now" from t', "select to_char($1::timestamptz, 'HH24')", "select current_user, computed_at, localtime_x from t",
  ])("is not found in %s", (text) => {
    expect(timeInSql(text)).toBeNull();
  });

  it("never reaches the connection", async () => {
    const sent: unknown[][] = [];
    const client = { id: 7, query(...args: unknown[]) { sent.push([this.id, ...args]); return Promise.resolve({ rows: [] }); } };
    const checked = timeCheckedClient(client as never) as unknown as typeof client;
    await checked.query("select 1", [5]);
    await checked.query({ text: "select 2", name: "x" }, [6]);
    expect(() => checked.query("select now()")).toThrow(WbTimeInSqlError);
    expect(() => checked.query({ text: "select  current_date\n from t" })).toThrow("(current_date), pass the moment as a parameter: select current_date from t");
    // Found clean once, it is not looked at again; found guilty, always.
    await checked.query("select 1", [7]);
    expect(() => checked.query("select now()")).toThrow(WbTimeInSqlError);
    expect(sent).toEqual([[7, "select 1", [5]], [7, { text: "select 2", name: "x" }, [6]], [7, "select 1", [7]]]);
  });
});

describe("the list of kinds", () => {
  const nothing = async () => [];
  const kind = (input: Partial<WbKind>): WbKind => ({
    kind: "sale", lane: "work", stage: 2, schema: 1, inputs: [{ table: "messages", keysOf: nothing }], compute: nothing, allKeys: nothing, forViewer: () => ({}), ...input,
  });
  const rowsOf = (rows: "sale" | "shift" | "pulse"): WbInput => ({ rows, keysOf: nothing });

  it("takes kinds that can be, and names every one that cannot", () => {
    const right = [kind({}), kind({ kind: "shift", stage: 3, inputs: [rowsOf("sale"), { view: "wb_v_shift_activity" }] })];
    expect(wbRegistry(right)).toBe(right);

    expect(() => wbRegistry([kind({}), kind({})])).toThrow("two kinds of one name");
    expect(() => wbRegistry([kind({ lane: "chat" })])).toThrow("sale: not of the lane chat");
    expect(() => wbRegistry([kind({ inputs: [{ table: "wb_v_fan", keysOf: nothing }] })])).toThrow("sale: wb_v_fan is a view");
    expect(() => wbRegistry([kind({ inputs: [{ table: "messages", keysOf: nothing }, { table: "messages", keysOf: nothing }] })])).toThrow("sale: one input twice");
    const lower = "are not of a lower stage of its lane";
    expect(() => wbRegistry([kind({}), kind({ kind: "shift", inputs: [rowsOf("sale")] })])).toThrow(`shift: the rows of sale ${lower}`);
    expect(() => wbRegistry([kind({ kind: "shift", stage: 3, inputs: [rowsOf("sale")] })])).toThrow(`shift: the rows of sale ${lower}`);
    expect(() => wbRegistry([kind({ kind: "pulse", lane: "chat", stage: 1 }), kind({ kind: "shift", stage: 3, inputs: [rowsOf("pulse")] })]))
      .toThrow(`shift: the rows of pulse ${lower}`);
  });

  it("refuses an answer nobody asked for, and a row by timer without its moment", () => {
    const row = (key: string, dueAt: Date | null = null): WbComputed => ({ key, pageId: 1, userId: null, day: null, doc: {}, ownerDoc: null, audience: {}, dueAt });
    expect(() => assertComputed(kind({}), ["a", "b"], [row("a")])).not.toThrow();
    expect(() => assertComputed(kind({}), ["a"], [row("b")])).toThrow("not asked for, or twice: b");
    expect(() => assertComputed(kind({}), ["a"], [row("a"), row("a")])).toThrow("not asked for, or twice: a");
    const byTimer = kind({ inputs: [{ view: "wb_v_sale" }] });
    expect(() => assertComputed(byTimer, ["a", "b"], [row("a", new Date(0)), row("b")])).toThrow("its row b has no dueAt");
    expect(() => assertComputed(byTimer, ["a"], [row("a", new Date(0))])).not.toThrow();
  });
});

it("the answer of a write waits for the rows, and one that says the thing changed; a read never does", () => {
  const answers: [string, number, string][] = [
    ["POST", 200, "/api/v1/shift-reports/7/submit"], ["PATCH", 204, "/api/v1/pots/3"], ["POST", 409, "/api/v1/shift-reports/7/submit"],
    ["POST", 403, "/api/v1/pots"], ["GET", 200, "/api/v1/pots"], ["HEAD", 200, "/workboard/"], ["POST", 200, "/api/v1/team/shift-review/search?x=1"],
  ];
  expect(answers.map(([method, statusCode, url]) => waitsForRows({ method, statusCode, url }))).toEqual([true, true, true, false, false, false, false]);
});
