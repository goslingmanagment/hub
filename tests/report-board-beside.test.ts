import { describe, expect, it } from "vitest";

import { wbBuild, WbRowSet, type WbSourceHealthDoc, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { besideReportBuilder } from "../apps/workboard/src/screens/report/beside.ts";

// What the row of a report does not know is asked of Hub only while there is something to ask: a board that asked for nothing
// would hide a stopped page or let a paid day be cancelled, and one that always asked would be the old read again.

const NOW = new Date("2026-12-24T09:00:00Z");
const VIEWER = { userId: 4, role: "chatter", ownLogins: new Set([4]), personId: 7, owner: false } as unknown as WbViewer;

interface Case {
  access?: "own" | "read";
  copiedAt?: string | null;
  gone?: { canDecide: boolean; counts: boolean; kept: boolean; dayPaid: boolean | null };
  health?: WbSourceHealthDoc | null;
  /** What the ledger has of the report's day; undefined — its rows do not reach it. */
  ledger?: { source: "draft" | "post" | "both" }[] | undefined;
}

function beside({ access = "own", copiedAt = null, gone, health = { state: "live", reason: null, since: null }, ledger }: Case) {
  const row = (k: string, i: string, x: unknown, d?: string) => ({ k, i, r: 1, x, ...(d === undefined ? {} : { d }) }) as unknown as WireRow;
  const rows = new WbRowSet();
  rows.load((["report", "page", "sourceHealth", "ledgerPay", "ledgerReport"] as const).map((kind) => ({ kind })), [
    row("report", "50", {
      is: "report", postDay: "2026-12-23",
      report: { access, gone, shift: { id: 50, pages: ["mia-1"] }, board: { post: { copiedAt, seen: null } } },
    }),
    row("page", "10", { label: "mia-1" }),
    ...(health === null ? [] : [row("sourceHealth", "10", health)]),
    ...(ledger === undefined ? [] : [
      row("ledgerPay", "mirrored", { mirrored: { from: "2026-12-01", to: "2026-12-31" } }), row("ledgerReport", "2026-12-23:7", { own: ledger.map((one, id) => ({ ...one, id, reportDate: "2026-12-23", windowFrom: null })) }, "2026-12-23"),
    ]),
  ]);
  const built = wbBuild(besideReportBuilder, rows, { shiftId: 50 }, VIEWER, NOW);
  return built.ok ? built.value : built.needs;
}

describe("beside a board made of rows", () => {
  it("nothing is asked while its pages come and no post was copied", () => {
    expect(beside({})).toEqual({ seen: null, asks: false });
    expect(beside({ access: "read", copiedAt: "2026-12-23T20:00:00Z" })).toEqual({ seen: null, asks: false });
  });

  it("the ledger's rows say whether it has seen the post, and Hub is asked where they do not reach", () => {
    const copiedAt = "2026-12-23T20:00:00Z";
    expect(beside({ copiedAt, ledger: [{ source: "draft" }] })).toEqual({ seen: false, asks: false });
    expect(beside({ copiedAt, ledger: [{ source: "draft" }, { source: "both" }] })).toEqual({ seen: true, asks: false });
    expect(beside({ copiedAt })).toEqual({ seen: null, asks: true });
  });

  it("Hub is asked why a page's browser is off, and nothing of one that is only late", () => {
    const stopped = (reason: WbSourceHealthDoc["reason"]) => beside({ health: { state: "stopped", reason, since: null } });
    expect([stopped("browser_off"), stopped("hold"), stopped("of_paused"), beside({ health: null })].map((one) => (one as { asks: boolean }).asks)).toEqual([true, true, false, true]);
  });

  it("Hub is asked whether the day is paid only for whoever may still cancel the report of a gone shift", () => {
    const gone = { canDecide: true, counts: true, kept: false, dayPaid: null as boolean | null };
    const asks = (one: Partial<typeof gone>) => (beside({ access: "read", gone: { ...gone, ...one } }) as { asks: boolean }).asks;
    expect([asks({}), asks({ canDecide: false }), asks({ counts: false }), asks({ kept: true }), asks({ dayPaid: true })]).toEqual([true, false, false, false, false]);
  });
});
