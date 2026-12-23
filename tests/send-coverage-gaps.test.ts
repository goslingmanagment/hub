import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";

const db = vi.hoisted(() => ({ listDirectSends: vi.fn(), listInputMinutes: vi.fn() }));
vi.mock("@agency_hub_core/db", async (importOriginal) => ({ ...(await importOriginal<typeof DbModule>()), ...db }));
vi.mock("../apps/runtime/src/services/automated-texts.ts", () => ({ readAutomatedSentTexts: vi.fn(async () => []) }));

const { saleGaps } = await import("../apps/runtime/src/services/send-coverage.ts");

// A gap holds a sale only when more than half of the page's direct sends in the two hours before it have no author.
const PAGE = 7;
const SALE_AT = Date.parse("2026-12-19T12:00:00Z");
const MINUTE = 60_000;
const send = (minutesBefore: number, authored: boolean, pageId = PAGE) => ({
  pageId, id: `m-${minutesBefore}-${authored}-${pageId}`, fan: "f", at: SALE_AT - minutesBefore * MINUTE, authored,
});
const gapsOf = async (sends: ReturnType<typeof send>[]) => {
  db.listDirectSends.mockResolvedValueOnce(sends);
  return saleGaps({} as never, [{ ref: "1", pageId: PAGE, occurredAt: SALE_AT }], new Set());
};

describe("saleGaps", () => {
  beforeEach(() => {
    db.listDirectSends.mockReset();
    db.listInputMinutes.mockReset().mockResolvedValue([]);
  });

  it("holds a sale when more than half of the window's sends have no author", async () => {
    const gaps = await gapsOf([send(90, false), send(30, false), send(10, true)]);
    expect(gaps.get(1)?.missing.map((m) => m.authored)).toEqual([false, false]);
    expect((await gapsOf([send(5, false)])).has(1)).toBe(true);
  });

  it("leaves a sale alone at half or less, with no sends, and counts only its page's window", async () => {
    expect((await gapsOf([send(30, false), send(10, true)])).has(1)).toBe(false);
    expect((await gapsOf([])).has(1)).toBe(false);
    // Unauthored sends before the two hours or on another page do not count.
    expect((await gapsOf([send(150, false), send(140, false), send(30, true), send(20, false, PAGE + 1)])).has(1)).toBe(false);
  });

  it("asks who was at the page once, for the gaps' pages and window alone, and never without a gap", async () => {
    await gapsOf([send(30, true)]);
    expect(db.listInputMinutes).not.toHaveBeenCalled();
    const sales = [
      { ref: "1", pageId: PAGE, occurredAt: SALE_AT },
      { ref: "2", pageId: PAGE, occurredAt: SALE_AT + 600 * MINUTE },
      { ref: "3", pageId: PAGE + 1, occurredAt: SALE_AT + 900 * MINUTE },
    ];
    db.listDirectSends.mockResolvedValueOnce([send(30, true), send(-590, false), send(-890, true, PAGE + 1)]);
    const gaps = await saleGaps({} as never, sales, new Set());
    expect([...gaps.keys()]).toEqual([2]);
    expect(db.listInputMinutes).toHaveBeenCalledExactlyOnceWith({}, {
      pages: [PAGE], from: new Date(SALE_AT + 480 * MINUTE), to: new Date(SALE_AT + 600 * MINUTE + 1),
    });
  });

  it("finds the same gaps, sends and people as a plain look through every row for every sale", async () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const people = (rows: Array<{ userId: number }>) => [...new Map(rows.map((m) => [-m.userId, m])).values()];
    for (let round = 0; round < 60; round += 1) {
      // Whole and half minutes over seven hours, so the window's both edges and equal moments come up.
      const moment = () => SALE_AT - random(840) * (MINUTE / 2);
      const sends = Array.from({ length: random(60) }, (_, id) => ({ pageId: random(3), id: `m-${id}`, fan: "f", at: moment(), authored: random(5) < 2 }))
        .sort((a, b) => a.at - b.at);
      const minutes = Array.from({ length: random(80) }, () => ({
        pageId: random(3), at: Math.floor(moment() / MINUTE) * MINUTE, userId: random(3) + 1, personId: null, code: null, name: "x",
      })).sort((a, b) => a.at - b.at || a.userId - b.userId);
      const sales = Array.from({ length: 12 }, (_, ref) => ({ ref: String(ref + 1), pageId: ref === 0 ? null : random(3), occurredAt: moment() }));
      const inWindow = (one: { pageId: number; at: number }, input: { pages: number[]; from: Date; to: Date }) =>
        input.pages.includes(one.pageId) && one.at >= Math.floor(input.from.getTime() / MINUTE) * MINUTE && one.at < input.to.getTime();
      const testIds = new Set([2]);
      db.listDirectSends.mockImplementation(async (_db, input) => sends.filter((m) => inWindow(m, input) && m.at >= input.from.getTime()));
      db.listInputMinutes.mockImplementation(async (_db, input) => minutes.filter((m) => inWindow(m, input)));

      const expected = [false, true].flatMap((test) => sales.flatMap(({ ref, pageId, occurredAt }) => {
        if (pageId === null || testIds.has(pageId) !== test) return [];
        const start = occurredAt - 120 * MINUTE;
        const sent = sends.filter((m) => m.pageId === pageId && m.at >= start && m.at <= occurredAt);
        const missing = sent.filter((m) => !m.authored);
        if (missing.length * 2 <= sent.length) return [];
        const active = minutes.filter((m) => m.pageId === pageId && m.at >= Math.floor(start / MINUTE) * MINUTE && m.at <= occurredAt);
        const candidates = people(active);
        return [[Number(ref), { missing, active, suggestion: candidates.length === 1 ? candidates[0] : null }]];
      }));
      expect([...await saleGaps({} as never, sales, testIds)]).toEqual(expected);
    }
  });
});
