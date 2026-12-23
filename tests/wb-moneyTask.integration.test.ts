import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { reversalDeductionsQueueBuilder, saleDecisionsUnlinkedBuilder, saleNobodyBuilder } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { offPlatformPendingCheck } from "../apps/runtime/src/services/workboard-compare/rows/offPlatformPending.ts";
import { reversalDeductionsQueueCheck } from "../apps/runtime/src/services/workboard-compare/rows/reversalDeductionsQueue.ts";
import { saleDecisionsUnlinkedCheck } from "../apps/runtime/src/services/workboard-compare/rows/saleDecisionsUnlinked.ts";
import { saleNobodyCheck } from "../apps/runtime/src/services/workboard-compare/rows/saleNobody.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { reviseSales, SALES_NOW, seedSales, type SalesFixture } from "./helpers/sales-fixture.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// The rows of what the owner decides about money, and the four lists made of them.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every tracked column of the fixture is changed, one at a time: minutes, not seconds. */
const TOUCH_TIMEOUT_MS = 240_000;
const CHECKS = [offPlatformPendingCheck, reversalDeductionsQueueCheck, saleDecisionsUnlinkedCheck, saleNobodyCheck];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let made: SalesFixture;

const readerOf = async (name: keyof SalesFixture["users"]): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[name]))!, authSessionId: 1 });

describe("the rows of what the owner decides about money", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    made = await seedSales(testDb.pool);
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "moneyTask"));
    bench.now = SALES_NOW;
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.touch("moneyTask")).toMatchObject({
      missed: [], unseeded: [], unlisted: [], broken: [],
      idle: [
        // Read beside the sales and the deliveries, by the rules shared with the old screens; nothing of them is in a row.
        "page_fans",
        // No column of theirs changes by itself: the last example adds to them.
        "pot_distribution_parts", "pot_distributions", "reversal_deductions", "shift_handin_versions",
        "shifts",
      ],
    });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  const agree = async () => {
    const reports = await runRowsChecks(await rowsAskOf(app, await readerOf("boss"), { days: 1, now: SALES_NOW }), CHECKS);
    expect(reports.map(({ asked, unanswered, differs, errors }) => ({ asked, unanswered, differs: [...differs], errors })))
      .toEqual([2, 5, 1, 1].map((asked) => ({ asked, unanswered: 0, differs: [], errors: [] })));
  };

  it("say what the old reads say", async (context) => {
    if (!testDb) return context.skip();
    await agree();
  });

  it("are the owner's: to anybody else there are none", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.rows(await wbViewerOf(app, await readerOf("boss")), "moneyTask")).toHaveLength(12);
    for (const reader of ["lena", "anna", "bella"] as const) expect(await bench.rows(await wbViewerOf(app, await readerOf(reader)), "moneyTask")).toEqual([]);
    // What a row holds is not in its document either, whoever comes to read it.
    expect((await testDb.pool.query("select distinct doc from wb_rows where kind = 'moneyTask' and not deleted")).rows).toEqual([{ doc: {} }]);
  });

  it("are asked of the sales nobody holds, claims or was given, and of a decision from its own moment on", async (context) => {
    if (!testDb) return context.skip();
    const viewer = await wbViewerOf(app, await readerOf("boss"));
    const nobody = (await buildFromRows(app.db, saleNobodyBuilder, {}, viewer, SALES_NOW))!.value;
    // One more is claimed, one is counted by a report.
    expect(nobody!.sales.map((sale) => sale.transactionId)).toEqual([made.sales.undecided, made.sales.nobodys]);
    expect(nobody!.sales.map((sale) => sale.suggestion?.code)).toEqual([undefined, "anna"]);

    const asked = async (at: string) => (await buildFromRows(app.db, saleDecisionsUnlinkedBuilder, {}, viewer, new Date(at)))!.value!.decisions.map((decision) => decision.id);
    const { vague, quoted, ahead } = made.decisions;
    expect(await asked("2026-12-14T12:59:59.999Z")).toEqual([quoted, vague]);
    expect(await asked("2026-12-14T13:00:00.000Z")).toEqual([ahead, quoted, vague]);
  });

  // The last one: it changes what the others read.
  it("learn of a report's new version, of a deduction taken back and of a distribution reversed", async (context) => {
    if (!testDb) return context.skip();
    const viewer = await wbViewerOf(app, await readerOf("boss"));
    const pending = async () => (await buildFromRows(app.db, reversalDeductionsQueueBuilder, { state: "pending" }, viewer, SALES_NOW))!.value!.events.map((event) => event.reversalId);
    const nobodys = async () => (await buildFromRows(app.db, saleNobodyBuilder, {}, viewer, SALES_NOW))!.value!.sales.map((sale) => sale.transactionId);
    const { reversals, sales } = made;
    expect(await pending()).toEqual([reversals.pending, reversals.potPending]);
    await reviseSales(testDb.pool, made);
    await bench.settle();
    expect(await bench.stale("moneyTask")).toEqual([]);
    await agree();
    expect(await pending()).toEqual([reversals.person, reversals.pending, reversals.potPending]);
    // No report counts it any more.
    expect(await nobodys()).toEqual([sales.nobodysCounted, sales.undecided, sales.nobodys]);
  });
});
