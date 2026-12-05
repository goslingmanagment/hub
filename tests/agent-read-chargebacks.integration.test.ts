// 0454: chargebacks and refunds on the Agent Read Plane, through the real server. The `chargebacks` dataset serves
// `payment_reversals` and answers `refundState` from the page's refunds receipts with its store read (no
// `plane_not_read`); a person's money carries the fan's events; an OnlyFans page walked by OFAPI is `observed_empty`
// or `present` honestly, a stale one `unknown`, and a Fansly page with no statistics receipt stays `not_captured`.
// Synthetic pages, fans and sums only.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  createUser,
  insertAgentKey,
  insertPaymentReversal,
  upsertCaptureCoverage,
  type InsertPaymentReversalInput,
} from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import { AGENT_KEY_TOKEN_PREFIX } from "../apps/runtime/src/services/auth.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN = `${AGENT_KEY_TOKEN_PREFIX}chargebacks-suite-token`;
const OF_FAN = "700100";
const FANSLY_FAN = "900200300400500600";

let testDb: StartedTestDatabase | null = null;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let ofPage = 0;
let fanslyPage = 0;
let ofFan = 0;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 180_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  const app = createTestAppContext(testDb);
  const model = await createModel(testDb.db, { slug: "demo", name: "Demo" });
  ofPage = (await createOnlyFansPage(testDb.db, { modelId: model!.id, label: "demo-of" }))!.id;
  fanslyPage = (await createFanslyPage(testDb.db, { modelId: model!.id, label: "demo-1" }))!.id;
  const owner = await createUser(testDb.db, { username: "owner", role: "owner", passwordHash: null });
  await insertAgentKey(testDb.db, {
    name: "chargebacks", keyPrefix: TOKEN.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(TOKEN),
    capabilities: ["read:money", "read:datasets"], pageIds: [ofPage, fanslyPage],
    expiresAt: new Date(Date.now() + 30 * DAY_MS), createdBy: owner?.id ?? null,
  });
  ofFan = Number((await testDb.pool.query("insert into fans (platform, platform_user_id, username) values ('onlyfans', $1, 'synthetic_of') returning id", [OF_FAN])).rows[0].id);
  await testDb.pool.query("insert into fans (platform, platform_user_id, username) values ('fansly', $1, 'synthetic_fansly')", [FANSLY_FAN]);
  await testDb.pool.query("insert into page_fans (fan_id, platform_account_id, last_seen_at) values ($1, $2, now())", [ofFan, ofPage]);
  await server?.close();
  server = await buildApiServer(app);
  await server.ready();
});

const agentGet = (url: string) => server!.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
const agentPost = (url: string, payload: Record<string, unknown>) =>
  server!.inject({ method: "POST", url, headers: { authorization: `Bearer ${TOKEN}` }, payload });

let nextEvent = 1;
async function reversal(pageId: number, over: Partial<InsertPaymentReversalInput> = {}) {
  const id = nextEvent++;
  return insertPaymentReversal(testDb!.db, {
    pageId, platform: "onlyfans", kind: "chargeback", eventKey: `test:${id}`, providerEventRef: `pay-${id}`, state: "linked",
    matchTier: "exact_id", isHistorical: false, fanId: ofFan, originalRowId: null, reversalRowId: null, grossMills: 60_000n, netMills: 48_000n,
    saleAt: new Date(Date.now() - 5 * DAY_MS), reversedAt: new Date(Date.now() - 2 * DAY_MS), reversedAtBasis: "platform",
    firstSeenAt: new Date(Date.now() - DAY_MS), source: "ofapi", proofObservationId: null, resolveReason: null, nextResolveAt: null,
    telegramState: "sent", telegramNextAttemptAt: null, metadata: {}, ...over,
  });
}

/** OFAPI walked the page's chargebacks whole, `hoursAgo` ago. */
async function walked(pageId: number, hoursAgo: number) {
  await upsertCaptureCoverage(testDb!.db, {
    pageId, platform: "onlyfans", plane: "refunds", scopeRef: "ofapi_chargebacks", status: "provider_exhausted",
    acquisitionMode: "retroactive", proof: "none", newestCapturedAt: new Date(Date.now() - hoursAgo * 3_600_000),
    replaceWindowBounds: true,
  });
}

const window = () => ({ from: new Date(Date.now() - 30 * DAY_MS).toISOString(), to: new Date().toISOString() });
type Answer = {
  items: Array<{ fields: Record<string, unknown> }>;
  capture: { planes: Array<{ plane: string; state: string }>; gaps: Array<{ kind: string }>; scopeFieldStates: Record<string, { state: string }> };
  conclusion: { blockers: string[] };
};
const chargebacks = async (label: string) => {
  const response = await agentPost(`/api/v1/agent/pages/${label}/datasets/chargebacks/query`, {
    ...window(), claim: { fields: ["refundState"], targets: "all_in_scope" },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<Answer>();
};

describe("the chargebacks dataset", () => {
  it("serves the page's events and answers refundState with its store read", async () => {
    await walked(ofPage, 2);
    await reversal(ofPage);
    const answer = await chargebacks("demo-of");
    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]!.fields).toMatchObject({ platform: "onlyfans", kind: "chargeback", state: "linked", fanRef: OF_FAN, grossMills: 60_000, sources: ["ofapi"], isHistorical: false });
    expect(answer.capture.planes.find((plane) => plane.plane === "payment_reversals")?.state).toBe("read");
    expect(answer.capture.scopeFieldStates.refundState?.state).toBe("present");
    expect(answer.conclusion.blockers).not.toContain("plane_not_read");
    expect(answer.conclusion.blockers).not.toContain("field_state_insufficient");
  });

  it("says observed_empty over an OnlyFans window walked fresh, unknown once the walk is stale", async () => {
    await walked(ofPage, 2);
    const empty = await chargebacks("demo-of");
    expect(empty.items).toEqual([]);
    expect(empty.capture.scopeFieldStates.refundState?.state).toBe("observed_empty");
    expect(empty.conclusion.blockers).not.toContain("plane_not_read");
    expect(empty.conclusion.blockers).not.toContain("field_state_insufficient");

    await walked(ofPage, 30);
    const stale = await chargebacks("demo-of");
    expect(stale.capture.scopeFieldStates.refundState?.state).toBe("unknown");
    expect(stale.capture.gaps.map((gap) => gap.kind)).toContain("after_capture_ceiling");
    expect(stale.conclusion.blockers).toContain("field_state_insufficient");
  });

  it("keeps a Fansly page with no statistics receipt not_captured, never a false observed_empty", async () => {
    const answer = await chargebacks("demo-1");
    expect(answer.capture.scopeFieldStates.refundState?.state).toBe("not_captured");
    expect(answer.conclusion.blockers).not.toContain("plane_not_read");
    expect(answer.conclusion.blockers).toContain("field_state_insufficient");
  });
});

describe("a person's chargebacks", () => {
  it("rides the person's money with its store read, and refundState over the window the lanes cover", async () => {
    await walked(ofPage, 2);
    await reversal(ofPage, { kind: "chargeback" });
    await reversal(ofPage, { state: "sale_not_counted", grossMills: 5_000n, netMills: 4_000n, isHistorical: true });
    const response = await agentGet(`/api/v1/agent/people/onlyfans/${OF_FAN}?claimFields=refundState&claimTargets=all_in_scope`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<Answer & { money: { reversals: { count: number; items: Array<{ state: string; pageLabel: string }> } } }>();
    expect(body.money.reversals.count).toBe(2);
    expect(body.money.reversals.items.map((item) => item.state).sort()).toEqual(["linked", "sale_not_counted"]);
    expect(body.capture.planes.find((plane) => plane.plane === "payment_reversals")?.state).toBe("read");
    expect(body.capture.scopeFieldStates.refundState?.state).toBe("present");
    expect(body.conclusion.blockers).not.toContain("plane_not_read");
    expect(body.conclusion.blockers).not.toContain("field_state_insufficient");
  });

  it("says observed_empty for a fan with none on a walked page", async () => {
    await walked(ofPage, 2);
    const of = (await agentGet(`/api/v1/agent/people/onlyfans/${OF_FAN}?claimFields=refundState&claimTargets=all_in_scope`)).json<Answer & { money: { reversals: { count: number } } }>();
    expect(of.money.reversals.count).toBe(0);
    expect(of.capture.scopeFieldStates.refundState?.state).toBe("observed_empty");
    expect(of.conclusion.blockers).not.toContain("plane_not_read");
  });
});
