// 0456, manual chargeback/refund clawbacks across Hub:
//  - batch decision, state-idempotent retry, smart re-decision without noise, 409 targets_changed, 409 needs_decision on ack;
//  - chargeback.review matter with needsDecision: true (no $50 floor, isHistorical included, no fanRef in link/evidence);
//  - voidPaymentReversal TX1/TX2 cleanup and pot_charge_absorptions release + donor day refresh enqueue;
//  - owner-agent-door `chargeback.decide`;
//  - Ledger snapshot `GET /api/v1/agent/reversal-deductions` (ETag/304, heldPages, pending without fanName, test-realm wall);
//  - Workboard pot holds, negative balance, donor absorption, donor_left_pot, and closePot debt forgiveness;
//  - a re-decision «Вычесть» keeps a closed pot's debt, «На агентство» with the report line gone, and heldPages only
//    for live person deductions.
// Synthetic people, pages, fans, and round amounts only.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  findMatterByKey,
  insertPaymentReversal,
  insertPersonLogin,
  insertPersonRow,
  insertPot,
  listActivePotChargeAbsorptions,
  listReversalDeductions,
  setPotsSwitch,
  upsertTransaction,
  type Database,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { issueAgentKey, issueOwnerAgentKey } from "../apps/runtime/src/services/agent-keys.ts";
import { createUserAccount, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { reconcilePaymentReversalMatters } from "../apps/runtime/src/services/payment-reversal-matters.ts";
import { voidPaymentReversal } from "../apps/runtime/src/services/payment-reversals.ts";
import { closePot, postPotDistribution, readPotDetail, reconcilePotsOfDay } from "../apps/runtime/src/services/pots.ts";
import { decideReversalsAs } from "../apps/runtime/src/services/reversal-deductions.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const NOW = new Date("2026-12-06T12:00:00.000Z");

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let ownerCookie = "";
let ownerKey = "";
let ledgerKey = "";
let partialKey = "";
let bossId = 0;
let chatterId = 0;
let chatterPersonId = 0;
let modelId = 0;
let livePageId = 0;
let livePage2Id = 0;
let testPageId = 0;
let fanId = 0;
let nextTxRef = 9_100_000_000;
let nextShiftSeq = 1;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

function ownerPrincipal(): HumanAuthPrincipal {
  return {
    authMethod: "session",
    user: { id: bossId, username: "boss", role: "owner", assignedPages: [], mustChangePassword: false },
    assignedPageIds: [],
    authSessionId: 1,
  };
}

async function createSale(pageId: number, gross: bigint, net: bigint, occurredAt: Date): Promise<number> {
  const row = await upsertTransaction(app.db, {
    platformAccountId: pageId,
    source: "chatspace:ws",
    transactionId: String(nextTxRef++),
    rawType: "message",
    canonicalType: "message_purchase",
    transactionState: "posted",
    rawStatus: "done",
    grossAmountMills: gross,
    sourceDestinationAmountMills: gross,
    creatorNetAmountMills: net,
    fanId,
    senderId: "700700",
    correlationAccountId: "700700",
    occurredAt,
  });
  return row!.id;
}

async function createSubmittedReport(input: {
  reportDate: string;
  pageLabel: string;
  sales: Array<{ txId: number; amountMills: number; occurredAt: Date }>;
}): Promise<number> {
  const shiftSeq = nextShiftSeq++;
  const startedAt = new Date(`${input.reportDate}T08:00:00+03:00`);
  const endedAt = new Date(`${input.reportDate}T16:00:00+03:00`);
  const shiftId = Number((await q(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2, $3, 480, 120, $4::date, $5::jsonb) returning id`,
    [
      chatterId,
      startedAt,
      endedAt,
      input.reportDate,
      JSON.stringify([{ pageLabel: input.pageLabel, activeMinutes: 480, messages: 120, salesFrom: startedAt.toISOString() }]),
    ],
  )).rows[0].id);
  const handinId = Number((await q(
    `insert into shift_handins (shift_id, user_id, person_id, report_date, state, current_version, submitted_at, comment)
     values ($1, $2, $3, $4::date, 'submitted', 1, $5, $6) returning id`,
    [shiftId, chatterId, chatterPersonId, input.reportDate, endedAt, `Смена #${shiftSeq}`],
  )).rows[0].id);
  const lines = input.sales.map((s) => ({
    transactionId: s.txId,
    pageLabel: input.pageLabel,
    kind: "message_purchase",
    occurredAt: s.occurredAt.toISOString(),
    netMills: s.amountMills,
    amountMills: s.amountMills,
    group: "mine",
    statement: "mine",
    disputed: false,
    alreadyIn: null,
    note: null,
    rule: { home: "shift", reason: "shift", shareMills: s.amountMills, toUserId: chatterId, senderUserId: chatterId },
  }));
  const total = input.sales.reduce((sum, s) => sum + s.amountMills, 0);
  await q(
    `insert into shift_handin_versions (handin_id, version, door, actor_user_id, submitted_at, lines, pages, off_platform, comment, total_mills, rule_version)
     values ($1, 1, 'workboard', $2, $3, $4::jsonb, $5::jsonb, '[]'::jsonb, $6, $7, 'v1')`,
    [handinId, chatterId, endedAt, JSON.stringify(lines), JSON.stringify([{ pageLabel: input.pageLabel, amountMills: total }]), `Смена #${shiftSeq}`, total],
  );
  return handinId;
}

async function createLinkedReversal(input: {
  pageId: number;
  txId: number;
  gross: bigint;
  net: bigint;
  isHistorical?: boolean;
}): Promise<number> {
  const row = await insertPaymentReversal(app.db, {
    pageId: input.pageId,
    platform: "onlyfans",
    kind: "chargeback",
    eventKey: `rev:${input.txId}:${nextTxRef++}`,
    providerEventRef: null,
    state: "linked",
    matchTier: "exact_id",
    isHistorical: input.isHistorical ?? false,
    fanId,
    originalRowId: input.txId,
    reversalRowId: null,
    grossMills: input.gross,
    netMills: input.net,
    saleAt: new Date("2026-12-03T10:00:00Z"),
    reversedAt: new Date("2026-12-05T10:00:00Z"),
    reversedAtBasis: "platform",
    firstSeenAt: new Date("2026-12-05T11:00:00Z"),
    source: "ofapi",
    proofObservationId: null,
    resolveReason: null,
    nextResolveAt: null,
    telegramState: "sent",
    telegramNextAttemptAt: null,
    metadata: {},
  });
  return row.id;
}

describe("manual chargeback/refund clawbacks (0456)", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
    await createUserAccount(app, { username: "alex", role: "chatter" }, AUDIT);
    bossId = await fixtureUserId(app, "boss");
    chatterId = await fixtureUserId(app, "alex");
    await setUserPassword(app, { userId: chatterId, password: "alex-password-for-tests" }, AUDIT);

    const pRow = await insertPersonRow(app.db, {
      code: "alex", displayName: "Алекс", kind: "human", role: "chatter", state: "working", leftOn: null,
      telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: bossId,
    });
    chatterPersonId = pRow.id;
    await insertPersonLogin(app.db, { personId: chatterPersonId, userId: chatterId, linkedByUserId: bossId });

    const model = await createModel(app.db, { slug: "mia", name: "Mia" });
    modelId = model!.id;
    livePageId = (await createOnlyFansPage(app.db, { modelId, label: "mia-1" }))!.id;
    livePage2Id = (await createOnlyFansPage(app.db, { modelId, label: "mia-2" }))!.id;
    await q("insert into person_working_pages (person_id, page_id, position) values ($1, $2, 0), ($1, $3, 1)", [chatterPersonId, livePageId, livePage2Id]);

    const testModel = Number((await q("insert into models (slug, name, is_test) values ('t-mia', 'T Mia', true) returning id")).rows[0].id);
    testPageId = (await createOnlyFansPage(app.db, { modelId: testModel, label: "t-mia-1" }))!.id;

    fanId = Number((await q(
      "insert into fans (platform, platform_user_id, username, display_name) values ('onlyfans', '700700', 'demo_fan', 'DemoFan') returning id",
    )).rows[0].id);

    server = await buildApiServer(app);
    await server.ready();
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "boss", password: "boss-password-for-tests" } });
    ownerCookie = String(Array.isArray(login.headers["set-cookie"]) ? login.headers["set-cookie"][0] : login.headers["set-cookie"]).split(";")[0]!;
    ownerKey = (await issueOwnerAgentKey(app, { name: "owner-desk-cb", ownerLogin: "boss", expiresInDays: 30 }, { source: "cli", actorUserId: bossId })).token;
    await insertPersonRow(app.db, {
      code: "ledger-cb-agent", displayName: "Ledger CB Agent", kind: "agent", role: "agent", state: "working", leftOn: null,
      telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: bossId,
    });
    await insertPersonRow(app.db, {
      code: "partial-cb-agent", displayName: "Partial CB Agent", kind: "agent", role: "agent", state: "working", leftOn: null,
      telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: bossId,
    });
    ledgerKey = (await issueAgentKey(app, {
      name: "ledger-cb-full", agentCode: "ledger-cb-agent", capabilities: ["read:money"], pageLabels: ["mia-1", "mia-2"], expiresInDays: 30,
    }, { source: "cli", actorUserId: bossId })).token;
    partialKey = (await issueAgentKey(app, {
      name: "ledger-cb-partial", agentCode: "partial-cb-agent", capabilities: ["read:money"], pageLabels: ["mia-2"], expiresInDays: 30,
    }, { source: "cli", actorUserId: bossId })).token;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("handles batch decision, idempotent repeat, 409 guards, smart re-decision, void TX2, owner-agent door, and ETag snapshot", async (context) => {
    if (!testDb || !server) return context.skip();

    // Create 3 sales (including one small $15 < $50 historical reversal) in a submitted shift report on 2026-12-03.
    const t1 = await createSale(livePageId, 50_000n, 40_000n, new Date("2026-12-03T10:00:00Z"));
    const t2 = await createSale(livePageId, 25_000n, 20_000n, new Date("2026-12-03T10:05:00Z"));
    const t3 = await createSale(livePageId, 15_000n, 12_000n, new Date("2026-12-03T10:10:00Z"));
    await createSubmittedReport({
      reportDate: "2026-12-03",
      pageLabel: "mia-1",
      sales: [
        { txId: t1, amountMills: 40_000, occurredAt: new Date("2026-12-03T10:00:00Z") },
        { txId: t2, amountMills: 20_000, occurredAt: new Date("2026-12-03T10:05:00Z") },
        { txId: t3, amountMills: 12_000, occurredAt: new Date("2026-12-03T10:10:00Z") },
      ],
    });
    const r1 = await createLinkedReversal({ pageId: livePageId, txId: t1, gross: 50_000n, net: 40_000n });
    const r2 = await createLinkedReversal({ pageId: livePageId, txId: t2, gross: 25_000n, net: 20_000n });
    const r3 = await createLinkedReversal({ pageId: livePageId, txId: t3, gross: 15_000n, net: 12_000n, isHistorical: true });

    // Matters open for all 3 (including small $15 historical), with needsDecision=true and no fanRef.
    await reconcilePaymentReversalMatters(app, NOW);
    for (const rid of [r1, r2, r3]) {
      const m = await findMatterByKey(app.db, `chargeback.review:${rid}`);
      expect(m).toMatchObject({ state: "open", link: "/workboard/waiting#chargebacks" });
      expect(m!.evidence.needsDecision).toBe(true);
      expect("fanRef" in m!.evidence).toBe(false);
    }

    // Ack is refused with 409 needs_decision on in-scope reversal.
    const ackRes = await server.inject({ method: "POST", url: `/api/v1/payment-reversals/${r1}/ack`, headers: { cookie: ownerCookie } });
    expect(ackRes.statusCode).toBe(409);
    expect(ackRes.json().reason).toBe("needs_decision");

    // Test-realm reversal never appears in the live snapshot.
    const testSale = await createSale(testPageId, 50_000n, 40_000n, new Date("2026-12-03T10:00:00Z"));
    await createLinkedReversal({ pageId: testPageId, txId: testSale, gross: 50_000n, net: 40_000n });

    // Snapshot before decisions shows 3 pending items (with NO fanName!), and partial key sees mia-1 in heldPages.
    const snap1 = await server.inject({ method: "GET", url: "/api/v1/agent/reversal-deductions", headers: { authorization: `Bearer ${ledgerKey}` } });
    expect(snap1.statusCode, snap1.body).toBe(200);
    const etag1 = String(snap1.headers.etag);
    expect(etag1).toMatch(/^"[0-9a-f]{64}"$/);
    expect(snap1.json().pending).toHaveLength(3);
    expect("fanName" in snap1.json().pending[0]).toBe(false);
    expect(snap1.json().heldPages).toEqual([]);

    // Matching If-None-Match (strong or nginx-weakened W/) returns RFC-compliant 304 with no body/Content-Length.
    for (const candidate of [etag1, `W/${etag1}`]) {
      const snap304 = await server.inject({
        method: "GET", url: "/api/v1/agent/reversal-deductions",
        headers: { authorization: `Bearer ${ledgerKey}`, "if-none-match": candidate },
      });
      expect(snap304.statusCode).toBe(304);
      expect(snap304.body).toBe("");
      expect(snap304.headers["content-length"]).toBeUndefined();
      expect(snap304.headers["content-type"]).toBeUndefined();
      expect(snap304.headers.etag).toBe(etag1);
    }

    // Partial key reports mia-1 in heldPages and omits its rows.
    const snapPartial = await server.inject({ method: "GET", url: "/api/v1/agent/reversal-deductions", headers: { authorization: `Bearer ${partialKey}` } });
    expect(snapPartial.statusCode).toBe(200);
    expect(snapPartial.json().heldPages).toEqual(["mia-1"]);
    expect(snapPartial.json().pending).toEqual([]);

    // Stale expectedCountedBaseMills -> 409 targets_changed.
    const staleRes = await server.inject({
      method: "POST",
      url: "/api/v1/reversal-deductions/decide",
      headers: { cookie: ownerCookie },
      payload: {
        decisions: [{
          reversalId: r1, mode: "deduct",
          targets: [{ target: "person", personCode: "alex", baseMills: 40_000, expectedCountedBaseMills: 99_000 }],
        }],
      },
    });
    expect(staleRes.statusCode).toBe(409);
    expect(staleRes.json().reason).toBe("targets_changed");

    // Batch decide r1 + r2 as 100% deduct, r3 as agency.
    const batch = await server.inject({
      method: "POST",
      url: "/api/v1/reversal-deductions/decide",
      headers: { cookie: ownerCookie },
      payload: {
        decisions: [
          { reversalId: r1, mode: "deduct" },
          { reversalId: r2, mode: "deduct" },
          { reversalId: r3, mode: "agency" },
        ],
        note: "Пакетное решение",
      },
    });
    expect(batch.statusCode, batch.body).toBe(200);
    expect(batch.json().changed).toBe(true);
    expect(batch.json().deductions).toHaveLength(3);
    const r1DedId = batch.json().deductions.find((d: { reversalId: number }) => d.reversalId === r1).id;

    // Exact repeat is idempotent (changed: false, same id).
    const repeat = await server.inject({
      method: "POST",
      url: "/api/v1/reversal-deductions/decide",
      headers: { cookie: ownerCookie },
      payload: {
        decisions: [
          { reversalId: r1, mode: "deduct" },
          { reversalId: r2, mode: "deduct" },
          { reversalId: r3, mode: "agency" },
        ],
      },
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().changed).toBe(false);
    expect(repeat.json().deductions.find((d: { reversalId: number }) => d.reversalId === r1).id).toBe(r1DedId);

    // Matters for r1, r2, r3 are closed!
    for (const rid of [r1, r2, r3]) {
      expect((await findMatterByKey(app.db, `chargeback.review:${rid}`))?.state).toBe("closed");
    }

    // Owner-agent door `chargeback.decide` changes r2 to partial (10_000) while leaving r1 untouched.
    const doorRes = await server.inject({
      method: "POST",
      url: "/api/v1/owner-agent/call",
      headers: { authorization: `Bearer ${ownerKey}`, "x-hub-owner-reason": encodeURIComponent("половина на чаттера") },
      payload: {
        op: "chargeback.decide",
        args: {
          decisions: [
            { reversalId: r1, mode: "deduct" },
            { reversalId: r2, mode: "deduct", targets: [{ target: "person", personCode: "alex", baseMills: 10_000 }] },
          ],
        },
      },
    });
    expect(doorRes.statusCode, doorRes.body).toBe(200);
    expect(doorRes.json().result.deductions.find((d: { reversalId: number }) => d.reversalId === r1).id).toBe(r1DedId);
    expect(doorRes.json().result.deductions.find((d: { reversalId: number }) => d.reversalId === r2).baseMills).toBe(10_000);

    // Snapshot now has 0 pending and includes both active & cancelled deductions with live fanName.
    const snap2 = await server.inject({ method: "GET", url: "/api/v1/agent/reversal-deductions", headers: { authorization: `Bearer ${ledgerKey}` } });
    expect(snap2.statusCode).toBe(200);
    expect(snap2.headers.etag).not.toBe(etag1);
    expect(snap2.json().pending).toEqual([]);
    expect(snap2.json().deductions.some((d: { reversalId: number; fanName: string; state: string }) => d.reversalId === r1 && d.fanName === "DemoFan" && d.state === "active")).toBe(true);
    expect(snap2.json().deductions.some((d: { reversalId: number; target: string; baseMills: number }) => d.reversalId === r3 && d.target === "agency" && d.baseMills === 0)).toBe(true);

    // Voiding r1 cancels its active deduction in TX2.
    await voidPaymentReversal(app, { id: r1, reason: "спор выигран", now: NOW });
    const r1Rows = await listReversalDeductions(app.db, { reversalIds: [r1] });
    expect(r1Rows).toHaveLength(1);
    expect(r1Rows[0]).toMatchObject({ state: "cancelled", cancelledReason: "reversal_voided" });

    // Direct SQL DELETE of live reversal_deductions is rejected by immutability trigger.
    await expect(q("delete from reversal_deductions where id = $1", [r1DedId])).rejects.toThrow(/immutable/i);
  });

  it("handles Workboard pot holds, negative balance, donor absorption, donor_left_pot, void release, and closePot", async (context) => {
    if (!testDb || !server) return context.skip();

    const db = app.db as Database;
    await setPotsSwitch(db, { potsFrom: "2026-11-28", setBy: "test", at: NOW });
    const pot = await insertPot(db, {
      code: "page-mia-2",
      name: "Общак mia-2",
      modelId,
      pageIds: [livePage2Id],
      intakeReasons: ["post_tip", "campaign"],
      opensOn: "2026-11-28",
      closesOn: null,
      participantsMode: "listed",
      participants: [{ personCode: "alex", fromDay: "2026-11-28", toDay: null }],
      formula: { kind: "equal", params: {} },
      autoPost: true,
      createdByUserId: bossId,
    }, NOW);

    const potSale = async (day: string, netMills: number) => {
      const occurredAt = new Date(`${day}T12:00:00+03:00`);
      const txId = await createSale(livePage2Id, BigInt(netMills), BigInt(netMills), occurredAt);
      await q(
        `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, shares, rule_version, computed_at)
         values ($1, $2, $3, $4, 'pot', 'post_tip', 'obshak', '[]'::jsonb, 'v1', now())`,
        [txId, livePage2Id, occurredAt, netMills],
      );
      return txId;
    };

    // 1. Undistributed pot sale with pending chargeback is held from auto-post and manual post.
    const s1 = await potSale("2026-12-02", 40_000);
    const rev1 = await createLinkedReversal({ pageId: livePage2Id, txId: s1, gross: 50_000n, net: 40_000n });
    await db.transaction((tx) => reconcilePotsOfDay(tx as unknown as Database, "2026-12-02", NOW));
    const detailHeld = await readPotDetail(app, ownerPrincipal(), pot.id, NOW);
    expect(detailHeld.distributions).toHaveLength(0);
    expect(detailHeld.sales.find((s) => s.transactionId === s1)?.chargebackHeld).toBe(true);
    await expect(postPotDistribution(app, ownerPrincipal(), pot.id, {
      day: "2026-12-02", parts: [{ transactionId: s1, baseMills: 40_000 }],
    }, NOW)).rejects.toMatchObject({ statusCode: 409 });

    // Deciding deduct on undistributed s1 self-absorbs all 40_000 -> 0 remaining, 0 outstanding!
    await decideReversalsAs(app, ownerPrincipal(), { decisions: [{ reversalId: rev1, mode: "deduct" }] }, {
      actor: { door: "workboard", userId: bossId }, now: NOW, pingLedger: false,
    });
    const detailSelfAbs = await readPotDetail(app, ownerPrincipal(), pot.id, NOW);
    expect(detailSelfAbs.pot.balanceMills).toBe(0);
    expect(detailSelfAbs.pot.outstandingChargeMills).toBe(0);
    expect(detailSelfAbs.sales.find((s) => s.transactionId === s1)?.remainingBaseMills).toBe(0);

    // 2. Distributed sale gets charged back -> negative balance -> donor absorbs -> void releases donor & enqueues day.
    const s2 = await potSale("2026-12-03", 50_000);
    await db.transaction((tx) => reconcilePotsOfDay(tx as unknown as Database, "2026-12-03", NOW));
    const rev2 = await createLinkedReversal({ pageId: livePage2Id, txId: s2, gross: 62_500n, net: 50_000n });
    await decideReversalsAs(app, ownerPrincipal(), { decisions: [{ reversalId: rev2, mode: "deduct" }] }, {
      actor: { door: "workboard", userId: bossId }, now: NOW, pingLedger: false,
    });
    const detailNeg = await readPotDetail(app, ownerPrincipal(), pot.id, NOW);
    expect(detailNeg.pot.balanceMills).toBe(-50_000);
    expect(detailNeg.pot.outstandingChargeMills).toBe(50_000);

    // Incoming donor sale of 30_000 absorbs 30_000 of the 50_000 debt (zero auto-post!).
    const s3 = await potSale("2026-12-04", 30_000);
    await db.transaction((tx) => reconcilePotsOfDay(tx as unknown as Database, "2026-12-04", NOW));
    const detailAfterDonor = await readPotDetail(app, ownerPrincipal(), pot.id, NOW);
    expect(detailAfterDonor.pot.balanceMills).toBe(-20_000);
    expect(detailAfterDonor.pot.outstandingChargeMills).toBe(20_000);
    expect(detailAfterDonor.distributions).toHaveLength(1); // Only s2 was distributed; s3 went to debt!

    // Voiding rev2 cancels deduction, releases absorption on s3, and enqueues 2026-12-04!
    await voidPaymentReversal(app, { id: rev2, reason: "спор выигран", now: NOW });
    expect(await listActivePotChargeAbsorptions(db, { donorTransactionIds: [s3] })).toEqual([]);
    const dueDays = (await q("select to_char(day, 'YYYY-MM-DD') as day from sale_home_refresh_due")).rows.map((r: { day: string }) => r.day);
    expect(dueDays).toContain("2026-12-04");

    // Reconciling 2026-12-04 now auto-posts s3!
    await db.transaction((tx) => reconcilePotsOfDay(tx as unknown as Database, "2026-12-04", NOW));
    const detailAfterVoid = await readPotDetail(app, ownerPrincipal(), pot.id, NOW);
    expect(detailAfterVoid.distributions).toHaveLength(2);

    // 3. Closing pot with remaining negative balance zeroes outstanding without reopening matter.
    const rev3 = await createLinkedReversal({ pageId: livePage2Id, txId: s3, gross: 37_500n, net: 30_000n });
    await reconcilePaymentReversalMatters(app, NOW);
    expect((await findMatterByKey(db, `chargeback.review:${rev3}`))?.state).toBe("open");
    await decideReversalsAs(app, ownerPrincipal(), { decisions: [{ reversalId: rev3, mode: "deduct" }] }, {
      actor: { door: "workboard", userId: bossId }, now: NOW, pingLedger: false,
    });
    expect((await findMatterByKey(db, `chargeback.review:${rev3}`))?.state).toBe("closed");
    expect((await readPotDetail(app, ownerPrincipal(), pot.id, NOW)).pot.balanceMills).toBe(-30_000);
    const closed = await closePot(app, ownerPrincipal(), pot.id, NOW);
    expect(closed.pot.state).toBe("closed");
    expect(closed.pot.outstandingChargeMills).toBe(0);
    expect(closed.pot.balanceMills).toBe(0);
    await reconcilePaymentReversalMatters(app, NOW);
    expect((await findMatterByKey(db, `chargeback.review:${rev3}`))?.state).toBe("closed");
  });

  it("keeps a closed pot's debt on a re-decision «Вычесть» and lets it go on «На агентство»", async (context) => {
    if (!testDb || !server) return context.skip();

    const db = app.db as Database;
    await setPotsSwitch(db, { potsFrom: "2026-11-28", setBy: "test", at: NOW });
    const page3Id = (await createOnlyFansPage(db, { modelId, label: "mia-3" }))!.id;
    const pot = await insertPot(db, {
      code: "page-mia-3",
      name: "Общак mia-3",
      modelId,
      pageIds: [page3Id],
      intakeReasons: ["post_tip"],
      opensOn: "2026-11-28",
      closesOn: null,
      participantsMode: "listed",
      participants: [{ personCode: "alex", fromDay: "2026-11-28", toDay: null }],
      formula: { kind: "equal", params: {} },
      autoPost: false,
      createdByUserId: bossId,
    }, NOW);

    // One sale both in alex's report and in the pot: two targets, person and pot.
    const occurredAt = new Date("2026-12-02T12:00:00+03:00");
    const sale = await createSale(page3Id, 40_000n, 40_000n, occurredAt);
    await q(
      `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, shares, rule_version, computed_at)
       values ($1, $2, $3, 40000, 'pot', 'post_tip', 'obshak', '[]'::jsonb, 'v1', now())`,
      [sale, page3Id, occurredAt],
    );
    await createSubmittedReport({ reportDate: "2026-12-02", pageLabel: "mia-3", sales: [{ txId: sale, amountMills: 40_000, occurredAt }] });
    const rev = await createLinkedReversal({ pageId: page3Id, txId: sale, gross: 40_000n, net: 40_000n });
    const decide = (decision: Parameters<typeof decideReversalsAs>[2]["decisions"][number]) =>
      decideReversalsAs(app, ownerPrincipal(), { decisions: [decision] }, { actor: { door: "workboard", userId: bossId }, now: NOW, pingLedger: false });
    const absorptionsOf = async (deductionId: number) => (await q(
      "select released_at, released_reason from pot_charge_absorptions where deduction_id = $1 order by id",
      [deductionId],
    )).rows as Array<{ released_at: Date | null; released_reason: string | null }>;

    await decide({
      reversalId: rev,
      mode: "deduct",
      targets: [
        { target: "person", personCode: "alex", baseMills: 20_000 },
        { target: "pot", potCode: "page-mia-3", baseMills: 20_000 },
      ],
    });
    const potRow = (await listReversalDeductions(db, { reversalIds: [rev], states: ["active"] })).find((row) => row.target === "pot")!;
    expect(potRow).toMatchObject({ potId: pot.id, baseMills: 20_000 });
    expect((await absorptionsOf(potRow.id)).length).toBeGreaterThan(0);

    await closePot(app, ownerPrincipal(), pot.id, NOW);

    // «Вычесть» again with another base for alex: the closed pot's row and its absorptions stay as they were.
    const redecided = await decide({ reversalId: rev, mode: "deduct", targets: [{ target: "person", personCode: "alex", baseMills: 10_000 }] });
    expect(redecided.changed).toBe(true);
    const afterDeduct = await listReversalDeductions(db, { reversalIds: [rev], states: ["active"] });
    expect(afterDeduct.find((row) => row.target === "pot")).toMatchObject({ id: potRow.id, state: "active", baseMills: 20_000 });
    expect(afterDeduct.find((row) => row.target === "person")).toMatchObject({ baseMills: 10_000 });
    const keptAbsorptions = await absorptionsOf(potRow.id);
    expect(keptAbsorptions.length).toBeGreaterThan(0);
    expect(keptAbsorptions.every((row) => row.released_at === null)).toBe(true);

    // «На агентство»: the agency takes the loss, the closed pot's debt goes with its absorptions.
    await decide({ reversalId: rev, mode: "agency" });
    const allRows = await listReversalDeductions(db, { reversalIds: [rev] });
    expect(allRows.find((row) => row.id === potRow.id)).toMatchObject({ state: "cancelled", cancelledReason: "redecided" });
    expect(allRows.filter((row) => row.state === "active").map((row) => row.target)).toEqual(["agency"]);
    const releasedAbsorptions = await absorptionsOf(potRow.id);
    expect(releasedAbsorptions.every((row) => row.released_reason === "superseded")).toBe(true);
  });

  it("takes a deduction onto the agency when its report line is gone, and holds pages only for live person deductions", async (context) => {
    if (!testDb || !server) return context.skip();

    const db = app.db as Database;
    const page4Id = (await createOnlyFansPage(db, { modelId, label: "mia-4" }))!.id;
    await insertPersonRow(db, {
      code: "held-cb-agent", displayName: "Held CB Agent", kind: "agent", role: "agent", state: "working", leftOn: null,
      telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: bossId,
    });
    // Every live page but mia-4.
    const heldKey = (await issueAgentKey(app, {
      name: "ledger-cb-held", agentCode: "held-cb-agent", capabilities: ["read:money"], pageLabels: ["mia-1", "mia-2", "mia-3"], expiresInDays: 30,
    }, { source: "cli", actorUserId: bossId })).token;
    const heldPages = async () => {
      const res = await server!.inject({ method: "GET", url: "/api/v1/agent/reversal-deductions", headers: { authorization: `Bearer ${heldKey}` } });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().heldPages as string[];
    };
    const decideHttp = (decision: Record<string, unknown>) => server!.inject({
      method: "POST", url: "/api/v1/reversal-deductions/decide", headers: { cookie: ownerCookie }, payload: { decisions: [decision] },
    });

    const occurredAt = new Date("2026-12-04T12:00:00+03:00");
    const sale = await createSale(page4Id, 30_000n, 30_000n, occurredAt);
    const handinId = await createSubmittedReport({ reportDate: "2026-12-04", pageLabel: "mia-4", sales: [{ txId: sale, amountMills: 30_000, occurredAt }] });
    const rev = await createLinkedReversal({ pageId: page4Id, txId: sale, gross: 30_000n, net: 30_000n });
    expect(await heldPages()).toEqual(["mia-4"]);

    const deducted = await decideHttp({ reversalId: rev, mode: "deduct" });
    expect(deducted.statusCode, deducted.body).toBe(200);
    expect(await heldPages()).toEqual(["mia-4"]);

    // The report's next version no longer names the sale: the event has no targets.
    await q(
      `insert into shift_handin_versions (handin_id, version, door, actor_user_id, submitted_at, lines, pages, off_platform, comment, total_mills, rule_version)
       values ($1, 2, 'workboard', $2, $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '', 0, 'v1')`,
      [handinId, chatterId, NOW],
    );
    await q("update shift_handins set current_version = 2 where id = $1", [handinId]);
    const deductAgain = await decideHttp({ reversalId: rev, mode: "deduct" });
    expect(deductAgain.statusCode).toBe(409);
    expect(deductAgain.json().reason).toBe("not_in_scope");

    const agency = await decideHttp({ reversalId: rev, mode: "agency" });
    expect(agency.statusCode, agency.body).toBe(200);
    expect(agency.json().changed).toBe(true);
    const rows = await listReversalDeductions(db, { reversalIds: [rev] });
    expect(rows.find((row) => row.target === "person")).toMatchObject({ state: "cancelled", cancelledReason: "redecided" });
    expect(rows.filter((row) => row.state === "active").map((row) => row.target)).toEqual(["agency"]);

    // Only a cancelled person row and an agency row stand on mia-4: nothing there moves money, nothing is held.
    expect(await heldPages()).toEqual([]);
  });
});
