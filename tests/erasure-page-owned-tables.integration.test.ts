// R2 — page-erasure schema ratchet.
//
// A page erasure preserves the `pages` catalog row, so neither RESTRICT nor
// CASCADE FKs can make page-owned rows disappear for it. Every direct child of
// `pages` therefore needs a named hot-plan target. Discover the real schema so
// a later lane cannot add a table and forget the static erasure inventory.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFanslyPage, createModel } from "@agency_hub_core/db";

import {
  PAGE_ERASURE_TABLE_EXCLUSIONS,
  planErasure,
} from "../apps/runtime/src/services/erasure/index.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("page erasure schema inventory (R2)", () => {
  it("targets every table with a direct FK to pages, including all 30 endpoints-cover tables", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    await resetIntegrationDatabase(testDb.pool);

    const model = await createModel(testDb.db, {
      slug: "page-erasure-ratchet",
      name: "Page erasure ratchet",
    });
    const page = model
      ? await createFanslyPage(testDb.db, {
        modelId: model.id,
        label: "page-erasure-ratchet-page",
      })
      : undefined;
    if (!page) {
      throw new Error("Expected the page-erasure ratchet page to be created");
    }

    const children = (await testDb.pool.query<{ table_name: string }>(
      `select distinct con.conrelid::regclass::text as table_name
         from pg_constraint con
        where con.contype = 'f'
          and con.confrelid = 'pages'::regclass
        order by table_name`,
    )).rows.map((row) => row.table_name);

    const plan = await planErasure(
      { db: testDb.db, pool: testDb.pool, config: {}, logger: {} } as never,
      { scopeType: "page", pageLabel: page.label },
    );
    const targets = new Set(
      plan.targets.filter((target) => target.plane === "hot").map((target) => target.target),
    );
    const exclusions = new Map(
      PAGE_ERASURE_TABLE_EXCLUSIONS.map((entry) => [entry.table, entry.reason]),
    );

    // Non-vacuous pins for the initiative and the pre-existing post projection.
    expect(children).toContain("creator_media");
    expect(children).toContain("creator_raw_media");
    expect(children).toContain("creator_vault_album_scans");
    expect(children).toContain("capture_coverage");
    expect(children).toContain("page_payout_methods");
    expect(children).toContain("creator_posts");
    expect(children).toContain("follower_outreach_attempts");
    expect(children).toContain("client_send_custody");
    expect(children).toContain("client_greetings");
    expect(children).toContain("client_greetings_superseded");
    expect(children).toContain("client_fan_leases");

    for (const [table, reason] of exclusions) {
      expect(children, `${table}: excluded but it has no direct pages FK`).toContain(table);
      expect(reason.trim(), `${table}: an exclusion needs its reason`).not.toBe("");
    }
    const untargeted = children.filter((table) => !targets.has(table) && !exclusions.has(table));
    expect(
      untargeted,
      "A table references pages but page erasure does not reach it (the pages row survives, so no FK cascade "
        + "runs): add a target for it in pageHotTargets, or an entry with the reason to "
        + "PAGE_ERASURE_TABLE_EXCLUSIONS — both in apps/runtime/src/services/erasure/index.ts.",
    ).toEqual([]);
  });
});
