import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import * as db from "@agency_hub_core/db";
import type { Database, KeptShiftReview, ShiftToReview } from "@agency_hub_core/db";
import type { ComputedWork, WbWorkDoc } from "@agency_hub_core/shared";

import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import * as teams from "../apps/runtime/src/services/teams.ts";
import { giveReview, readReadyReview, reviewToCheck, reviewToMake, salePagesOf, workAround, type RowWork } from "../apps/runtime/src/services/shift-review-ready.ts";

// When a ready review of a closed shift stands (services/shift-review-ready.ts), as far as the work around it says so:
// whatever moves its numbers moves the mark, and a colleague at work this minute does not, or nothing would ever stand.
// The rest is held against the database (shift-review-ready.integration.test.ts).

const [ME, OTHER] = [7, 8];
const start = Date.parse("2026-12-01T10:00:00Z");
const at = (minutes: number) => start + minutes * 60_000;
const now = new Date(at(600));

const work = (from: number, to: number, over: Partial<ComputedWork> = {}): ComputedWork => ({
  kind: "shift", startedAt: at(from), endedAt: at(to), ongoing: false, workedMinutes: to - from, pauses: [], lastInputAt: at(to), lastBeatAt: at(to),
  pages: new Map([["one", to - from]]), messages: new Map([["one", 5]]), salesSince: new Map([["one", at(from)]]), ...over,
});
const row = (userId: number, one: ComputedWork, doc: Partial<WbWorkDoc> = {}): RowWork => ({
  userId, username: `login${userId}`, personId: userId, work: one, reportable: true,
  doc: { kind: one.kind, name: `person${userId}`, pages: [{ id: 1, label: "one", activeMinutes: 180, messages: 5, salesSince: null }], startedAt: new Date(one.startedAt).toISOString(), workedMinutes: one.workedMinutes, ...doc } as WbWorkDoc,
}) as RowWork;

const mine = work(0, 180);
const around = (rows: RowWork[], over: Partial<Parameters<typeof workAround>[1]> = {}) =>
  workAround(rows, { userId: ME, startedAt: start, endedAt: at(180), at: start, slots: [], logins: [ME], now, ...over });
const markOf = (...rows: RowWork[]) => around(rows)?.mark;

describe("the work a ready review was made of", () => {
  const plain = markOf(row(ME, mine), row(OTHER, work(-300, -60)));

  it("is another when the shift, or another's hold of its pages, is", () => {
    expect(plain).toBeDefined();
    expect(markOf(row(ME, mine), row(OTHER, work(-300, -60)))).toBe(plain);
    const changed = [
      [row(ME, mine, { workedMinutes: 179 }), row(OTHER, work(-300, -60))],
      [row(ME, mine)],
      [row(ME, mine), row(OTHER, work(-300, -30))],
      [row(ME, mine), row(OTHER, work(-300, 30))],
      [row(ME, mine), row(OTHER, work(-300, -60, { kind: "visit" }))],
      [row(ME, mine), { ...row(OTHER, work(-300, -60)), username: "renamed" }],
      [row(ME, mine), row(OTHER, work(-300, -60, { salesSince: new Map([["one", at(-200)]]) }))],
      // The person's own next piece: a sale after the shift may be of either.
      [row(ME, mine), row(OTHER, work(-300, -60)), row(ME, work(300, 420))],
    ].map((rows) => markOf(...rows));
    expect(new Set([plain, ...changed]).size).toBe(changed.length + 1);
  });

  it("is the same whatever a colleague does after the shift, this minute too", () => {
    const beside = (to: number, over: Partial<ComputedWork> = {}) => markOf(row(ME, mine), row(OTHER, work(60, to, over)));
    expect(beside(600, { ongoing: true, workedMinutes: 540 })).toBe(beside(601, { ongoing: true, workedMinutes: 541, messages: new Map([["one", 90]]) }));
    expect(beside(600, { ongoing: true })).toBe(beside(400));
    expect(beside(400)).not.toBe(beside(170));
  });

  it("shows a navigation arrow only for a shift with a readable page, leaving the facts alone", () => {
    const before = row(ME, work(-240, -60));
    const after = row(ME, work(300, 420, { ongoing: true }));
    const rows = [before, row(ME, mine), after];
    // Access to the current page alone cannot open either neighbour.
    for (const [i, other] of [before, after].entries()) {
      other.doc.pages = other.doc.pages.map((page) => ({ ...page, id: i + 2, label: "other" }));
      other.work.pages = new Map([["other", 60]]);
      other.work.messages = new Map([["other", 5]]);
    }
    const owner = around(rows);
    expect(owner?.neighbours).toEqual({ previousAt: new Date(at(-240)).toISOString(), nextAt: new Date(at(300)).toISOString(), nextOngoing: true });
    expect(around(rows, { reader: new Set([1]) })).toEqual({ mark: owner!.mark, neighbours: { previousAt: null, nextAt: null, nextOngoing: false } });
    expect(around(rows, { reader: new Set([1, 2]) })?.neighbours).toEqual({ previousAt: new Date(at(-240)).toISOString(), nextAt: null, nextOngoing: false });
    expect(around(rows, { reader: new Set([1, 2, 3]) })).toEqual(owner);
  });

  it("is of no shift that is not there: joined, moved on, going again", () => {
    expect(around([row(ME, work(0, 181))])).toBeNull();
    expect(around([row(ME, work(-30, 180))])).toBeNull();
    expect(around([row(ME, work(0, 180, { ongoing: true }))])).toBeNull();
    expect(around([row(ME, work(0, 180, { kind: "visit" }))])).toBeNull();
    expect(around([row(OTHER, mine)])).toBeNull();
    // Another moment of the same shift is the same review, with its own neighbours.
    const later = around([row(ME, mine), row(ME, work(300, 420))], { at: at(90) });
    expect(later).toMatchObject({ mark: around([row(ME, mine), row(ME, work(300, 420))])!.mark, neighbours: { previousAt: null, nextAt: new Date(at(300)).toISOString() } });
  });
});

describe("whose a ready review is", () => {
  const read = (pageIds: number[], salePageIds: number[] = [], chatsOn = pageIds) => ({ pageIds, salePageIds, fans: chatsOn.map((pageId) => ({ pageId })) }) as Parameters<typeof salePagesOf>[1][number];

  it("is told by the pages it was read from: one the shift was not said to have, or lacks, and none at all make no review", () => {
    expect(salePagesOf([1, 2], [read([2, 1], [1, 5]), read([1, 2], [6], [1])])).toEqual([1, 5, 6]);
    expect(salePagesOf([1], [read([1]), read([1, 2])])).toBeNull();
    expect(salePagesOf([1], [read([1], [], [1, 2])])).toBeNull();
    expect(salePagesOf([1, 2], [read([1])])).toBeNull();
    expect(salePagesOf([], [read([])])).toBeNull();
  });

  it.each([1, 3])("rechecks the queued reader without adding new pages (%i)", async (id) => {
    const principal = { authMethod: "session", user: { id: ME, role: "chatter" }, assignedPageIds: [] } as unknown as AuthPrincipal;
    const warn = vi.fn();
    const app = { db: {}, logger: { warn } } as never;
    const kept = {
      userId: ME, startedAt: new Date(start),
      made: gzipSync(JSON.stringify({ making: 2, pages: [{ id }], salePageIds: [] })),
    } as KeptShiftReview & { ruleHash: string };
    // The request originally had 1 and 2. By the time the work starts the reader has 2 and 3.
    const find = vi.spyOn(db, "findShiftReview").mockResolvedValue(kept);
    const pages = vi.spyOn(teams, "teamPagesFor").mockImplementation(async (_, who) => who === principal ? [1, 2] : [2, 3]);
    try {
      expect(await readReadyReview(app, principal, { userId: ME, at: new Date(start).toISOString() }, [1, 2])).toBeNull();
      expect(pages).toHaveBeenCalledOnce();
      expect(pages.mock.calls[0]![1]).not.toBe(principal);
      // The removed and the newly added page must both be rejected before unpacking a summary or reading its inputs.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      pages.mockRestore();
      find.mockRestore();
    }
  });

  it("is nobody's but the owner's without a page, and nobody's at all when it was made in another way", async () => {
    const kept = (made: object) => ({ userId: ME, startedAt: new Date(start), endedAt: new Date(at(180)), made: gzipSync(JSON.stringify(made)), summary: gzipSync("{}"), team: null }) as KeptShiftReview;
    const given = (made: object, reader: "owner" | ReadonlySet<number>) => giveReview(null as unknown as Database, kept(made), { reader, at: start, now });
    const page = { id: 1, label: "one" };
    expect(await given({ making: 2, pages: [], salePageIds: [] }, new Set([1]))).toEqual({ moved: "pages" });
    expect(await given({ making: 2, pages: [page], salePageIds: [5] }, new Set([1]))).toEqual({ moved: "pages" });
    for (const reader of ["owner", new Set([1])] as const) expect(await given({ pages: [page], salePageIds: [] }, reader)).toEqual({ moved: "making" });
  });
});

describe("which reviews the job makes", () => {
  const review = { endedAt: new Date(at(180)), ruleHash: "a", beganAt: new Date(at(500)), computedAt: new Date(at(501)), recheckAt: new Date(at(1000)), staleAt: null };
  const shift = (over: Partial<NonNullable<ShiftToReview["review"]>> | null): ShiftToReview => ({
    userId: ME, startedAt: new Date(start), endedAt: new Date(at(180)), pages: [], review: over === null ? null : { ...review, ...over },
  });

  it("makes one that is not there, is old, is of other code or of another end; tries a failed one again later", () => {
    expect(reviewToMake(shift({}), "a", now)).toBe(false);
    for (const [one, code] of [[shift(null), "a"], [shift({}), "b"], [shift({ staleAt: now }), "a"], [shift({ endedAt: new Date(at(170)) }), "a"], [shift({ recheckAt: now }), "a"]] as const) {
      expect(reviewToMake(one, code, now)).toBe(true);
    }
    const failed = (began: number) => reviewToMake(shift({ beganAt: new Date(at(began)), staleAt: now }), "a", now);
    expect([failed(595), failed(589)]).toEqual([false, true]);
    expect(reviewToMake(shift({ beganAt: new Date(at(589)), computedAt: null, ruleHash: null, recheckAt: null }), "a", now)).toBe(true);
  });

  it("looks at a fresh shift every minute, at an old one every half an hour", () => {
    const looked = (from: number) => Array.from({ length: 60 }, (_, minute) => reviewToCheck(shift({}), new Date(at(from + minute)))).filter(Boolean).length;
    expect([looked(300), looked(5 * 24 * 60)]).toEqual([60, 2]);
  });
});
