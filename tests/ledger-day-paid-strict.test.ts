import { describe, expect, it, vi } from "vitest";

// Whether the ledger paid a day, for a chatters' move (PR-H2): a ledger that does not answer refuses the move (503
// `ledger_unavailable`), never lets it write into a day that may be paid; elsewhere it stays «не известно». A person
// the ledger has nothing of is still «не известно» either way. Synthetic person code, made-up day.

const ledger = vi.hoisted(() => ({ fail: true }));
vi.mock("../apps/runtime/src/services/ledger-payouts.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readLedgerPayouts: async () => {
    if (ledger.fail) throw new Error("ledger timed out");
    return { people: [] };
  },
}));
vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findPersonRowByCode: async () => ({ isTest: false }),
}));

const { ledgerDayPaid } = await import("../apps/runtime/src/services/shift-report-draft.ts");

const app = {
  db: {}, config: { ledgerPayoutsKey: "key" }, logger: { warn: () => undefined },
} as unknown as Parameters<typeof ledgerDayPaid>[0];
const day = { personCode: "anna", reportDate: "2026-11-20" };

describe("the ledger's word on a paid day", () => {
  it("refuses a strict ask when the ledger does not answer, and says «не известно» to any other", async () => {
    ledger.fail = true;
    await expect(ledgerDayPaid(app, day, { strict: true })).rejects.toMatchObject({ statusCode: 503, reason: "ledger_unavailable" });
    await expect(ledgerDayPaid(app, day)).resolves.toBeNull();
  });

  it("refuses a strict ask on a production hub with no ledger key (fail-closed); a stand with no ledger says «не известно»", async () => {
    const bare = (isProduction: boolean) => ({ db: {}, config: { ledgerPayoutsKey: null, isProduction }, logger: { warn: () => undefined } }) as unknown as Parameters<typeof ledgerDayPaid>[0];
    await expect(ledgerDayPaid(bare(true), day, { strict: true })).rejects.toMatchObject({ statusCode: 503, reason: "ledger_unavailable" });
    await expect(ledgerDayPaid(bare(true), day)).resolves.toBeNull();
    await expect(ledgerDayPaid(bare(false), day, { strict: true })).resolves.toBeNull();
  });

  it("is «не известно» for a person the ledger has nothing of, strict or not", async () => {
    ledger.fail = false;
    await expect(ledgerDayPaid(app, day, { strict: true })).resolves.toBeNull();
  });
});
