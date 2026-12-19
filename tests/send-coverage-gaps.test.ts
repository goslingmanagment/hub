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
});
