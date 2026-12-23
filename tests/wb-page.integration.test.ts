import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, setConfigOverride } from "@agency_hub_core/db";
import { pagesBuilder } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { pagesCheck } from "../apps/runtime/src/services/workboard-compare/rows/pages.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { fromRows } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of pages, and the pattern for the test of any kind: it learns of every change of what it is made of, its answer
// is the old read's, and each reader gets the fields meant for them.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
const readers = {} as Record<"boss" | "anna", HumanAuthPrincipal>;

describe("the rows of pages", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const [ada, mia] = [await createModel(app.db, { slug: "ada", name: "Ada" }), await createModel(app.db, { slug: "mia", name: "Mia" })];
    await testDb.pool.query("update models set sort_order = case slug when 'ada' then 2 else 1 end");
    await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-2" });
    const first = await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" });
    await createFanslyPage(app.db, { modelId: ada!.id, label: "ada-1" });
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, { source: "cli" });
    await createUserAccount(app, { username: "anna", role: "chatter" }, { source: "cli" });
    for (const name of ["boss", "anna"] as const) readers[name] = { ...(await principalOfLogin(app, await fixtureUserId(app, name)))!, authSessionId: 1 };
    readers.anna = { ...readers.anna, assignedPageIds: [first!.id] };
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "page"));
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.touch("page")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("say what the old read says, to each reader", async (context) => {
    if (!testDb) return context.skip();
    for (const reader of [readers.boss, readers.anna]) {
      const reports = await runRowsChecks(await rowsAskOf(app, reader, { days: 1, now: new Date() }), [pagesCheck]);
      expect(reports.map(({ asked, unanswered, differs, errors }) => ({ asked, unanswered, differs: [...differs], errors })))
        .toEqual([{ asked: 1, unanswered: 0, differs: [], errors: [] }]);
    }
  });

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const fields = ["displayName", "label", "model.id", "model.name", "model.order", "model.slug", "platform", "username"];
    expect(wirePaths(await bench.rows(await wbViewerOf(app, readers.boss), "page"))).toEqual(fields);
    expect(await bench.rows(await wbViewerOf(app, readers.anna), "page")).toHaveLength(1);
  });

  it("answer the old read only where the switch says, and only when all of them are there", async (context) => {
    if (!testDb) return context.skip();
    const ask = async (reader: HumanAuthPrincipal) => (await fromRows(app, reader, pagesBuilder, {}, async () => [])).map((page) => page.label);
    const serving = async (mode: string) => {
      await setConfigOverride(app.db, { key: "workboardRows", value: mode, userId: null, groupId: randomUUID() });
      vi.setSystemTime(Date.now() + 10_000);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await serving("shadow");
      expect(await ask(readers.boss)).toEqual([]);
      await serving("serve:owner");
      expect([await ask(readers.boss), await ask(readers.anna)]).toEqual([["mia-1", "mia-2", "ada-1"], []]);
      await serving("serve");
      expect(await ask(readers.anna)).toEqual(["mia-1"]);
      // The kind is not computed whole: the old read answers.
      await testDb.pool.query("update wb_kinds set filled_from = null where kind = 'page'");
      expect(await ask(readers.boss)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
