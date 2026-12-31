import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { listReportSalesOutside, readWbKeys, readWbRows } from "@agency_hub_core/db";
import type { WbSaleDoc, WireRow } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin } from "../apps/runtime/src/services/auth.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { wireOf } from "../apps/runtime/src/workboard/wire.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { reviseSales, SALES_NOW, seedSales, type SalesFixture } from "./helpers/sales-fixture.ts";
import { INTEGRATION_TEST_TIMEOUT_MS, TOUCH_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of sales: whose each is, what is said of it, and to whom.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));


let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let made: SalesFixture;

type Reader = keyof SalesFixture["users"];
type Sale = keyof SalesFixture["sales"];

async function salesOf(reader: Reader): Promise<Map<Sale, WbSaleDoc>> {
  const principal = (await principalOfLogin(app, made.users[reader]))!;
  const rows = await bench.rows(await wbViewerOf(app, principal), "sale") as WireRow<"sale">[];
  const names = new Map(Object.entries(made.sales).map(([name, id]) => [String(id), name as Sale]));
  return new Map(rows.map((row) => {
    if (!("claims" in row.x)) throw new Error("The unabridged reader must get the full sale");
    return [names.get(row.i)!, row.x];
  }));
}
const fieldsOf = async (reader: Reader) => wirePaths([...(await salesOf(reader)).values()].map((x) => ({ x })));

describe("the rows of sales", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    made = await seedSales(testDb.pool);
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "sale"));
    bench.now = SALES_NOW;
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.touch("sale")).toMatchObject({
      missed: [], unseeded: [], unlisted: [], broken: [],
      idle: [
        // Read beside what a sale is made of, by the rules it shares with the old screens; nothing of them is in it.
        "custom_order_payments", "custom_orders", "models",
        // No column of theirs changes by itself: the last example adds to them.
        "pot_distribution_parts", "pot_distributions", "reversal_deductions", "shift_handin_versions",
        "users",
      ],
    });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("are seen by the sale's page and by whoever has a share; nobody's, by the owner", async (context) => {
    if (!testDb) return context.skip();
    const ofThePage: Sale[] = ["takenBack", "givenToTwo", "pots", "potsDonor", "undecided", "secondLogins", "potsGone", "waiting"];
    const seen = async (reader: Reader) => [...(await salesOf(reader)).keys()].sort();
    expect(await seen("boss")).toEqual((Object.keys(made.sales) as Sale[]).sort());
    for (const reader of ["lena", "anna", "cora"] as const) expect(await seen(reader)).toEqual([...ofThePage].sort());
    expect(await seen("bella")).toEqual(["givenToTwo"]);
    expect(await seen("dora")).toEqual([]);
  });

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const everybody = [
      "at", "claims[]", "claims[].side", "claims[].state", "decision", "decision.kind", "decision.pot", "decision.saidBy", "decision.shares[].percent",
      "decision.shares[].userId", "decision.source", "fan.alias", "fan.displayName", "fan.ref", "fan.username", "home.kind", "home.pot", "home.reason", "home.shares[]",
      "home.shares[].counted", "home.shares[].day", "home.shares[].mills", "home.shares[].percent", "home.shares[].shiftId", "home.shares[].userId", "home.shares[].workRef",
      "home.waitsUntil", "kind", "netMills", "pageLabel", "platform", "reports[]", "reports[].alreadyIn", "reports[].disputed",
      "reports[].handinId", "reports[].reportDate", "reports[].shiftId", "reports[].submittedAt", "reports[].userId", "reports[].version", "reversal",
      // Always null but for the owner.
      "decision.note", "pot",
    ];
    const partOfIt = [
      ...["answer", "arbiterUntil", "claimant", "claimedAt", "decisionId", "escalatedWhy", "id", "kind", "shareWith", "silenceAt", "statement"].map((field) => `claims[].inside.${field}`),
      ...["decidedAt", "decidedBy", "id", "line", "movedBy", "outcome", "replaces"].map((field) => `decision.inside.${field}`),
      ...["ownerSince", "reportDate", "shiftId", "shiftReportDate", "state", "userId"].map((field) => `decision.inside.deliveries[].${field}`),
      ...["amountMills", "claimedMills", "statement"].map((field) => `reports[].inside.${field}`),
      ...["deductedBaseMills", "fanName", "kind", "reversalId", "status"].map((field) => `reversal.${field}`),
    ];
    expect(await fieldsOf("boss")).toEqual([...everybody, ...partOfIt, "home", "pot.absorbedMills", "pot.distributedMills", "pot.held"].sort());
    expect(await fieldsOf("lena")).toEqual([...everybody, ...partOfIt].sort());
    // Both sales of the fixture that say more are hers.
    expect(await fieldsOf("anna")).toEqual([...everybody, ...partOfIt].sort());
    // Of the page, and with no part in any.
    expect(await fieldsOf("cora")).toEqual([...everybody, "claims[].inside", "decision.inside", "reports[].inside"].sort());

    const [boss, lena] = [await salesOf("boss"), await salesOf("lena")];
    expect([boss.get("givenToTwo")!.decision!.note, lena.get("givenToTwo")!.decision!.note]).toEqual(["Both wrote to him", null]);
    expect([boss.get("potsDonor")!.pot, lena.get("potsDonor")!.pot]).toEqual([{ distributedMills: 0, absorbedMills: 24_000, held: true }, null]);
  });

  it("tell of a chargeback to each their own part", async (context) => {
    if (!testDb) return context.skip();
    const of = async (reader: Reader) => (await salesOf(reader)).get("takenBack")!.reversal;
    const taken = { reversalId: made.reversals.person, kind: "chargeback", status: "deducted", fanName: "Fan one", deductedBaseMills: 40_000 };
    expect([await of("boss"), await of("lena"), await of("anna"), await of("cora")]).toEqual([taken, taken, taken, null]);
    // Half of the other is Bella's, and nothing is taken back of her.
    expect((await salesOf("bella")).get("givenToTwo")!.reversal).toMatchObject({ status: "pending", deductedBaseMills: 0 });
  });

  it("date a share by the report that counts it, under whichever login it was handed in", async (context) => {
    if (!testDb) return context.skip();
    const sales = await salesOf("boss");
    const sharesOf = (sale: Sale) => sales.get(sale)!.home!.shares.map(({ userId, day, counted }) => ({ userId, day, counted }));
    const { anna, annaSecond, bella } = made.users;
    // Held on the 12th under her other login, counted by the report of the 13th.
    expect(sharesOf("secondLogins")).toEqual([{ userId: annaSecond, day: "2026-12-13", counted: undefined }]);
    // Anna's half is in the holding shift's own report; Bella's waits in the shift she is on now.
    expect(sharesOf("givenToTwo")).toEqual([{ userId: anna, day: undefined, counted: "2026-12-13" }, { userId: bella, day: "2026-12-13", counted: undefined }]);
  });

  it("finds split sales and a second login by share without repeating the sale or exposing the decision", async (context) => {
    if (!testDb) return context.skip();
    const { anna, annaSecond, bella } = made.users;
    const split = String(made.sales.givenToTwo);
    const second = String(made.sales.secondLogins);
    const need = { kind: "sale" as const, keys: [split, second, String(made.sales.pots)], users: [anna, annaSecond, bella] };
    const seen = await readWbKeys(app.db, need, null, 10);
    expect(seen.map(({ key }) => key).sort()).toEqual([split, second].sort());
    expect((await readWbKeys(app.db, { ...need, users: [bella] }, null, 10)).map(({ key }) => key)).toEqual([split]);
    const next = { ...need, days: { from: "2026-12-13", to: "2026-12-13" } };
    expect((await readWbRows(app.db, [next])).map(({ key }) => key).sort()).toEqual([split, second].sort());
    expect((await readWbKeys(app.db, next, null, 10)).map(({ key }) => key).sort()).toEqual([split, second].sort());
    const late = { since: new Date("2026-12-12T00:00Z"), from: new Date("2026-12-13T00:00Z"), to: new Date("2026-12-14T00:00Z"),
      now: new Date("2026-12-15T00:00Z"), fromDay: next.days.from, toDay: next.days.to };
    const counted = await listReportSalesOutside(app.db, { ...late, pageIds: "all" });
    expect(counted.map((s) => String(s.transactionId))).toEqual(expect.arrayContaining([split, second]));
    expect(new Set(counted.map((s) => s.transactionId)).size).toBe(counted.length);
    const own = (users: number[]) => listReportSalesOutside(app.db, { ...late, pageIds: "all", users }).then((items) => items.map((s) => String(s.transactionId)));
    expect(await own([anna, annaSecond])).toEqual(expect.arrayContaining([split, second]));
    expect(await own([bella])).not.toContain(second);
    expect(await own([])).toEqual([]);
    const later = await listReportSalesOutside(app.db, { ...late, from: late.since, to: late.since, pageIds: "all" });
    expect(later.map((s) => String(s.transactionId))).toEqual(expect.arrayContaining([split, second]));
    const normal = await listReportSalesOutside(app.db, { ...late, from: late.since, pageIds: "all" });
    expect(normal.map((s) => String(s.transactionId))).not.toContain(split);
    expect(await listReportSalesOutside(app.db, { ...late, pageIds: [0] })).toEqual([]);
    const rows = await readWbRows(app.db, [need]);
    expect(rows.map(({ key }) => key).sort()).toEqual([split, second].sort());
    const viewer = await wbViewerOf(app, (await principalOfLogin(app, anna))!);
    const full = await salesOf("anna");
    for (const row of rows) {
      const shown = wireOf(row, viewer, true) as WireRow<"sale">;
      const home = full.get(row.key === split ? "givenToTwo" : "secondLogins")!.home!;
      expect(shown.x.home?.shares).toEqual(home.shares.map(({ userId, workRef, mills, day, counted }) => ({ userId, workRef, mills, day, counted })));
      expect(shown.x).not.toHaveProperty("decision");
      expect(shown.x).not.toHaveProperty("claims");
    }
  });

  // The last one: it changes what the others read.
  it("learn of a report's new version, of a deduction taken back and of a distribution reversed", async (context) => {
    if (!testDb) return context.skip();
    await reviseSales(testDb.pool, made);
    await bench.settle();
    expect(await bench.stale("sale")).toEqual([]);
    const sales = await salesOf("boss");
    expect(sales.get("secondLogins")).toMatchObject({ reports: [] });
    expect(sales.get("secondLogins")!.home!.shares[0]).not.toHaveProperty("day");
    expect(sales.get("takenBack")!.reversal).toMatchObject({ status: "pending", deductedBaseMills: 0 });
    expect(sales.get("pots")!.pot).toBeNull();
  });
});
