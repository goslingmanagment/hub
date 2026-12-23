import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  cancelReversalDeductions, closePotRow, createFanslyPage, createModel, grantTeamRole, holdPotAutoPost, insertPaymentReversal, insertPersonLogin,
  insertPersonRow, insertPersonScheduleSlot, insertPot, insertPotChargeAbsorption, insertPotDistribution, insertReversalDeduction, replacePersonWorkingPages,
  reversePotDistributionRow, setConfigOverride, setPotsSwitch, setStaffingDay, writeScheduleLeave, type Database, type PotInsert,
} from "@agency_hub_core/db";
import { moscowDayOfMs, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { postPotDistribution, reversePotDistribution } from "../apps/runtime/src/services/pots.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountPotsCheck } from "../apps/runtime/src/services/workboard-compare/rows/accountPots.ts";
import { potDetailCheck } from "../apps/runtime/src/services/workboard-compare/rows/potDetail.ts";
import { potsListCheck } from "../apps/runtime/src/services/workboard-compare/rows/potsList.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { potKind } from "../apps/runtime/src/workboard/kinds/pot.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of the pots: Mia's (posts by itself), «hand» on the same page (posted by hand, by weights), Ada's, which owes for a
// chargeback, and a closed one. The owner sees all of it; a person — their own lines, their part of what is to come and the
// balance of a pot they are in today, and no word of anybody else.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const CHECKS = [accountPotsCheck, potDetailCheck, potsListCheck];
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 240_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;

const DAY = 86_400_000;
const day = (shift: number) => moscowDayOfMs(Date.now() + shift * DAY);
const noon = (of: string) => new Date(`${of}T12:00:00+03:00`);

const users = {} as Record<"boss" | "lena" | "anna" | "nina" | "vera" | "bob" | "guest", number>;
const people = {} as Record<"boss" | "lena" | "anna" | "nina" | "vera" | "bob" | "gone", number>;
const pages = {} as Record<"mia" | "mia2" | "ada", number>;
const pots = {} as Record<"mia" | "hand" | "ada" | "old", number>;
const sales = {} as Record<"given" | "byHand" | "reversed" | "moved" | "coming" | "disputed" | "early" | "charged" | "donor" | "worked", number>;

const query = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

async function sale(name: keyof typeof sales, pageId: number, of: string, netMills: number, pot: string | null = "obshak", reason = "post_tip") {
  const { rows } = await query(`insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
      gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency, fan_id)
    values ($1, $2, 'tip', 'tip', 'posted', 'ok', $3, $3, $3, 0, $4, 'fansly:rest', 'USD', (select min(id) from fans)) returning id`, [pageId, `tip-${name}`, netMills, noon(of)]);
  sales[name] = Number(rows[0].id);
  await query(`insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, rule_version, computed_at)
    values ($1, $2, $3, $4, $5, $6, $7, 'v1', now())`, [sales[name], pageId, noon(of), netMills, pot === null ? "shift" : "pot", pot === null ? "shift" : reason, pot]);
}

const give = (potId: number, of: string, lines: Record<string, number>, transactionId: number, pageId: number, postedByUserId: number | null = null, formula: "equal" | "manual" = "equal") => {
  const baseMills = Object.values(lines).reduce((sum, mills) => sum + mills, 0);
  return insertPotDistribution(app.db, {
    potId, day: of, formula: { kind: formula, params: formula === "manual" ? { shares: lines } : {} }, baseMills,
    lines: Object.entries(lines).map(([personCode, mills]) => ({ personCode, baseMills: mills, basis: formula === "manual" ? "вручную" : `поровну на ${Object.keys(lines).length}` })),
    parts: [{ transactionId, pageId, baseMills }], postedByUserId, postedAt: noon(of),
  });
};

const reversal = async (name: keyof typeof sales, pageId: number, netMills: number) => (await insertPaymentReversal(app.db, {
  pageId, platform: "fansly", kind: "chargeback", eventKey: `reversal-${name}`, providerEventRef: null, state: "linked", matchTier: "exact_id", isHistorical: false,
  fanId: null, originalRowId: sales[name], reversalRowId: null, grossMills: BigInt(netMills), netMills: BigInt(netMills), saleAt: noon(day(-8)),
  reversedAt: noon(day(-1)), reversedAtBasis: "platform", firstSeenAt: noon(day(-1)), source: "fansly", proofObservationId: null, resolveReason: null,
  nextResolveAt: null, telegramState: "sent", telegramNextAttemptAt: null, metadata: {},
})).id;

const charge = (reversalId: number, name: keyof typeof sales, pageId: number, potId: number | null, baseMills: number) => insertReversalDeduction(app.db, {
  reversalId, transactionId: sales[name], pageId, target: potId === null ? "agency" : "pot", personId: null, reportDate: null, potId,
  countedBaseMills: baseMills, baseMills, decidedByUserId: users.boss, decidedAt: noon(day(-1)),
});

async function fixture(): Promise<void> {
  const [mia, ada] = [(await createModel(app.db, { slug: "mia", name: "Mia" }))!.id, (await createModel(app.db, { slug: "ada", name: "Ada" }))!.id];
  pages.mia = (await createFanslyPage(app.db, { modelId: mia, label: "mia-1" }))!.id;
  pages.mia2 = (await createFanslyPage(app.db, { modelId: mia, label: "mia-2" }))!.id;
  pages.ada = (await createFanslyPage(app.db, { modelId: ada, label: "ada-1" }))!.id;
  for (const [name, role] of [["guest", "chatter"], ["boss", "owner"], ["lena", "team_lead"], ["anna", "chatter"], ["nina", "chatter"], ["vera", "chatter"], ["bob", "chatter"]] as const) {
    await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password: `${name}-password-for-tests` }) }, { source: "cli" });
    users[name] = await fixtureUserId(app, name);
    if (role === "chatter" && name !== "guest") await setUserPassword(app, { userId: users[name], password: `${name}-password-for-tests` }, { source: "cli" });
  }
  await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await setStaffingDay(tx, day(-30));
    for (const [code, role, working] of [
      ["boss", "owner", []], ["lena", "team_lead", ["mia"]], ["anna", "chatter", ["mia"]], ["nina", "chatter", ["mia2"]],
      ["vera", "chatter", ["ada"]], ["bob", "chatter", ["ada"]], ["gone", "chatter", ["mia"]],
    ] as const) {
      people[code] = (await insertPersonRow(tx, {
        code, displayName: code === "boss" ? "Владелец" : code, role, state: "working", kind: "human", leftOn: null, telegramUserId: null, telegramHandle: null,
        reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
      })).id;
      if (code !== "gone") await insertPersonLogin(tx, { personId: people[code], userId: users[code], linkedByUserId: null });
      await replacePersonWorkingPages(tx, people[code], working.map((page) => pages[page]));
    }
  });
  await query("update people set state = 'left', left_on = $1::date from (select set_config('agency_hub.staffing_day', $1::text, true)) as staffing where id = $2", [day(-5), people.gone]);
  await grantTeamRole(app.db, { personId: people.lena, modelId: mia, kind: "lead", grantedByUserId: users.boss });
  // Bob and Vera work Ada and have a line of the schedule on Mia's page; Vera is off today.
  for (const personId of [people.bob, people.vera]) {
    await insertPersonScheduleSlot(app.db, { personId, pageId: pages.mia, startMinute: 600, endMinute: 1_080, weekdays: null, validFrom: null, createdByUserId: users.boss });
  }
  await writeScheduleLeave(app.db, people.vera, users.boss, { from: day(0), to: day(1) });

  await setPotsSwitch(app.db, { potsFrom: day(-10), setBy: "test", at: noon(day(-10)) });
  const pot = async (name: keyof typeof pots, modelId: number, input: Partial<PotInsert>) => {
    pots[name] = (await insertPot(app.db, {
      code: name, name: `Общак ${name}`, modelId, pageIds: [], intakeReasons: ["campaign", "post_tip"], opensOn: day(-10), closesOn: null,
      participantsMode: "page_workers", participants: [], formula: { kind: "equal", params: {} }, autoPost: true, createdByUserId: users.boss, ...input,
    }, noon(day(-10)))).id;
  };
  await pot("mia", mia, { pageIds: [pages.mia, pages.mia2] });
  await pot("hand", mia, {
    pageIds: [pages.mia], intakeReasons: [], autoPost: false, formula: { kind: "weights", params: { weights: { anna: 1, gone: 1 } } }, participantsMode: "listed",
    participants: [{ personCode: "anna", fromDay: day(-10), toDay: null }, { personCode: "gone", fromDay: day(-10), toDay: day(-5) }], closesOn: day(5),
  });
  await pot("ada", ada, { pageIds: [pages.ada], opensOn: day(-3) });
  await pot("old", ada, { pageIds: [pages.ada], participantsMode: "listed", participants: [{ personCode: "bob", fromDay: day(-10), toDay: null }] });
  await closePotRow(app.db, pots.old, noon(day(-4)));

  await query("insert into fans (platform, platform_user_id, username, display_name) values ('fansly', '700700', 'demo_fan', 'DemoFan')");
  await sale("given", pages.mia, day(-8), 9_001);
  await sale("byHand", pages.mia, day(-7), 8_000, "hand");
  await sale("reversed", pages.mia, day(-6), 6_000);
  await sale("moved", pages.mia, day(-6), 5_000, "hand");
  await sale("coming", pages.mia2, day(-2), 10_001);
  await sale("disputed", pages.mia2, day(-1), 7_000);
  await sale("early", pages.ada, day(-8), 4_000);
  await sale("charged", pages.ada, day(-2), 5_000);
  await sale("donor", pages.ada, day(-1), 3_000);
  await sale("worked", pages.mia, day(-1), 2_000, null);

  await give(pots.mia, day(-8), { anna: 3_001, gone: 3_000, lena: 3_000 }, sales.given, pages.mia);
  await give(pots.hand, day(-6), { anna: 5_000, gone: 1_000 }, sales.byHand, pages.mia, users.boss, "manual");
  const back = await give(pots.mia, day(-6), { anna: 6_000 }, sales.reversed, pages.mia);
  await reversePotDistributionRow(app.db, { distributionId: back.id, reversedByUserId: users.guest, reason: "проверка", at: noon(day(-5)) });
  await holdPotAutoPost(app.db, sales.reversed, pots.mia, ["anna"]);
  await give(pots.mia, day(-6), { anna: 1_000, lena: 1_000 }, sales.moved, pages.mia);

  await reversal("disputed", pages.mia2, 7_000);
  const charged = await charge(await reversal("charged", pages.ada, 5_000), "charged", pages.ada, pots.ada, 5_000);
  await insertPotChargeAbsorption(app.db, { deductionId: charged.id, potId: pots.ada, donorTransactionId: sales.donor, donorSaleDay: day(-1), baseMills: 1_000, at: noon(day(0)) });
  await charge(await reversal("byHand", pages.mia, 8_000), "byHand", pages.mia, null, 0);
  const cancelled = await charge(await reversal("given", pages.mia, 9_001), "given", pages.mia, pots.mia, 2_000);
  await cancelReversalDeductions(app.db, { ids: [cancelled.id], reason: "redecided", at: noon(day(0)) });

  await query(`insert into wb_ledger_raw (feed, scope, body, body_hash, instance, rev, fetched_at)
    values ('pots', '', $1, '\\x01', 'ledger', 1, now())`, [JSON.stringify({ pots: [{
    slug: "mia-old", name: "Mia", model: "mia", pages: ["mia-1"], starts_at: "2026-09-01", ends_at: "2026-11-01", status: "closed", sales: 2, net_micros: 12_345_678,
    participants: [{ person: "anna", from: "2026-09-01", to: null }],
  }] })]);
}

const reader = async (name: keyof typeof users): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, users[name]))!, authSessionId: 1 });
const viewerOf = async (name: keyof typeof users): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const rowsOf = async (name: keyof typeof users) => await bench.rows(await viewerOf(name), "pot") as WireRow<"pot">[];
const rowOf = async (name: keyof typeof users, key: string) => (await rowsOf(name)).find((row) => row.i === key)?.x;
const headOf = async (name: keyof typeof users, pot: keyof typeof pots) => {
  const doc = await rowOf(name, String(pots[pot]));
  return doc?.part === "pot" ? doc : undefined;
};
const dayOf = async (name: keyof typeof users, pot: keyof typeof pots, of: string) => {
  const doc = await rowOf(name, `${pots[pot]}:${of}`);
  return doc?.part === "day" ? doc : undefined;
};
async function same(...principals: HumanAuthPrincipal[]): Promise<void> {
  for (const principal of principals) {
    const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 12, now: bench.now }), CHECKS);
    expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), principal.user.username)
      .toEqual(["accountPots", "potDetail", "potsList"].map((operation) => ({ operation, unanswered: 0, differs: [], errors: [] })));
  }
}

describe("the rows of the pots", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await fixture();
    bench = new RowsBench(testDb.pool, [potKind]);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // What was given and charged is never changed by hand (0443, 0456). Here it is, so that a column nobody hears of shows.
    const immutable = ["pot_distributions", "pot_distribution_parts", "reversal_deductions"];
    for (const table of immutable) await query(`alter table ${table} disable trigger ${table}_immutable`);
    // Two lists are not lists there: nothing writes such a value, and a pot without its people or its lines is no pot to show.
    expect(await bench.touch("pot")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: ["pot_distributions.lines", "pots.participants"] });
    expect(await bench.failed()).toEqual([]);
    for (const table of immutable) await query(`alter table ${table} enable trigger ${table}_immutable`);
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    const boss = await reader("boss");
    await same(boss, await reader("lena"), await reader("anna"), await reader("nina"), await reader("vera"), await reader("bob"), await reader("guest"), await previewPrincipal(app, boss, users.anna));
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const own = [
      "balanceMills", "chargeOutstandingMills", "code", "ids[]", "mine", "name", "pageLabels[]", "part", "potId", "potsFrom",
      ...["today", "pendingMills", "mineMills", "distributedMills", "distributions", "lastSplit", "lastFormula"].map((field) => `mine.${field}`),
    ];
    const foreign = (rows: WireRow<"pot">[]) => wirePaths(rows).filter((path) => !own.includes(path));
    for (const name of ["lena", "anna", "nina", "vera", "bob", "guest"] as const) expect(foreign(await rowsOf(name)), name).toEqual([]);
    expect(new Set(foreign(await rowsOf("boss")).map((path) => path.split(/[.[]/).slice(0, 2).join(".")))).toEqual(new Set([
      "charges", "days", "distributions", "legacyArchive", "models", "participants", "people", "pot", "sales", "unrouted",
    ].map((field) => `owner.${field}`)));

    // Which rows: the list of the pots, the ones they have something in, and the days of their own lines.
    const keysOf = async (name: keyof typeof users) => (await rowsOf(name)).map((row) => row.i).sort();
    expect(await keysOf("anna")).toEqual(["all", String(pots.mia), String(pots.hand), `${pots.mia}:${day(-8)}`, `${pots.mia}:${day(-6)}`, `${pots.hand}:${day(-6)}`].sort());
    expect(await keysOf("nina")).toEqual(["all", String(pots.mia)].sort());
    expect(await keysOf("guest")).toEqual(["all"]);
    expect(JSON.stringify(await rowsOf("anna"))).not.toMatch(/gone|lena|nina|DemoFan/);
  });

  it("give a person their lines when a pot is given out, and take them back with the distribution", async (context) => {
    if (!testDb) return context.skip();
    const boss = await reader("boss");
    // The sale of two days ago waits for the pot to post it: among Anna, Bob, Lena, Nina and Vera, as that day's workers.
    expect((await headOf("nina", "mia"))?.mine).toEqual({ today: true, pendingMills: 2_000 });
    const { distribution } = await postPotDistribution(app, boss, pots.mia, { day: day(-2), parts: [{ transactionId: sales.coming, baseMills: 10_001 }] });
    await bench.settle();
    expect((await headOf("nina", "mia"))?.mine).toEqual({ today: true, pendingMills: 0 });
    expect(await dayOf("nina", "mia", day(-2))).toEqual({
      part: "day", potId: pots.mia, mine: { mineMills: 2_000, distributedMills: 10_001, distributions: 1, lastSplit: 5, lastFormula: "equal" },
    });
    await same(boss, await reader("nina"));

    await reversePotDistribution(app, boss, distribution.id, { reason: "проверка" });
    await bench.settle();
    expect(await dayOf("nina", "mia", day(-2))).toBeUndefined();
    // Taken back by hand it waits for a post by hand: nothing is promised.
    expect((await headOf("nina", "mia"))?.mine).toEqual({ today: true, pendingMills: 0 });
    expect((await dayOf("boss", "mia", day(-2)))?.owner).toMatchObject({ sales: [{ remainingBaseMills: 10_001 }], distributions: [{ id: distribution.id, reversedReason: "проверка" }] });
    await same(boss, await reader("nina"));
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("move a sale with its page's pots, and drop a day that has none left", async (context) => {
    if (!testDb) return context.skip();
    expect((await dayOf("boss", "mia", day(-1)))?.owner?.sales).toMatchObject([{ transactionId: sales.disputed, chargebackHeld: true }]);
    await query("update sale_homes set home = 'shift', reason = 'shift', pot = null where transaction_id = $1", [sales.disputed]);
    // Ada's pot opens earlier, and the sale no pot took is its.
    const unrouted = async () => {
      const all = await rowOf("boss", "all");
      return all?.part === "all" ? all.owner?.unrouted.map((sale) => sale.transactionId) : undefined;
    };
    expect(await unrouted()).toEqual([sales.early]);
    await query("update pots set opens_on = $2 where id = $1", [pots.ada, day(-9)]);
    await bench.settle();
    expect(await dayOf("boss", "mia", day(-1))).toBeUndefined();
    expect(await unrouted()).toEqual([]);
    expect((await dayOf("boss", "ada", day(-8)))?.owner?.sales).toMatchObject([{ transactionId: sales.early }]);
    await same(await reader("boss"), await reader("anna"));
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("are served, and what they do not hold is read the old way", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    try {
      const cookieOf = async (username: string) => {
        const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: `${username}-password-for-tests` } });
        return String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      };
      const [boss, anna] = [await cookieOf("boss"), await cookieOf("anna")];
      const get = (cookie: string, url: string) => server.inject({ method: "GET", url: `/api/v1/${url}`, headers: { cookie } });
      // The ledger is not connected here: its old pots can only be the mirror's.
      expect((await get(boss, "pots")).json()).toMatchObject({ legacyArchive: { available: true, pots: [{ slug: "mia-old", netMills: 12_345 }] } });
      expect((await get(boss, `pots/${pots.hand}`)).json().activeParticipants).toEqual(["anna"]);
      expect((await get(boss, `pots/${pots.mia}?day=${day(-20)}`)).json().activeParticipants).toEqual(["anna", "bob", "gone", "lena", "nina", "vera"]);
      expect((await get(boss, "pots/999999")).statusCode).toBe(404);
      expect((await get(anna, `pots/${pots.hand}`)).statusCode).toBe(403);
      expect((await get(anna, `account/pots?from=${day(-7)}&to=${day(0)}`)).json()).toMatchObject({ on: true, totalMills: 6_000, distributedMills: 8_000 });
      expect((await get(anna, `account/pots?from=${day(-90)}&to=${day(0)}`)).statusCode).toBe(400);
    } finally {
      await server.close();
      await setConfigOverride(app.db, { key: "workboardRows", value: "off", userId: null, groupId: randomUUID() });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("turn at the Moscow midnight a pot ends on, and with the pots switched off", async (context) => {
    if (!testDb) return context.skip();
    await query("update pots set closes_on = $2 where id = $1", [pots.hand, moscowDayOfMs(bench.now.getTime())]);
    await bench.settle();
    expect(await headOf("anna", "hand")).toMatchObject({ balanceMills: 5_000, mine: { today: true } });
    bench.now = new Date(Date.parse(`${moscowDayOfMs(bench.now.getTime())}T00:00:00+03:00`) + DAY);
    await bench.settle();
    expect(await headOf("anna", "hand")).toMatchObject({ balanceMills: null, mine: null });
    await same(await reader("anna"));
    await query("update pots_switch set pots_from = null");
    await bench.settle();
    await same(await reader("boss"), await reader("anna"));
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
