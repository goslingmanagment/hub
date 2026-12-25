import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  findShiftRowAt,
  insertPersonLogin,
  insertPersonRow,
  insertPersonScheduleSlot,
  listCurrentReportsOfSales,
  listSaleHomes,
  listShiftRows,
  readSaleRuleSwitch,
  setSaleRuleSwitch,
  syncShiftRows,
  upsertSaleHomes,
  type SaleHomeRow,
  type ShiftRowFacts,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { countedLinesOf, registrySlots, usersLeftAt } from "../apps/runtime/src/services/sale-homes.ts";
import { planShiftRows, reportDateOfShift } from "../apps/runtime/src/services/shift-rows.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The shadow tables of the one rule (0379–0381): a shift row keeps its id across syncs and its old address resolves; a
// sale's home is written only when it changed; the screens' switch is off until set. The rule's inputs from the people
// registry (0384): a person's slots for every login of theirs, and when a sender left the team.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let chatter = 0;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const msk = (at: string) => new Date(`${at.replace(" ", "T")}:00+03:00`);

function facts(from: string, to: string, state: ShiftRowFacts["state"] = "closed"): ShiftRowFacts {
  const startedAt = msk(from);
  const endedAt = msk(to);
  return {
    userId: chatter, state, startedAt, endedAt, workedMinutes: 200, messages: 90,
    reportDate: reportDateOfShift({ startedAt: startedAt.getTime(), endedAt: endedAt.getTime() }),
    pages: [{ pageLabel: "page-a", activeMinutes: 150, messages: 90, salesFrom: startedAt.toISOString() }], pauses: [],
  };
}

const sync = (computed: ShiftRowFacts[], now: string) => syncShiftRows(app.db, {
  endedAfter: msk("2026-11-09 00:00"),
  now: msk(now),
  plan: (existing) => planShiftRows({ existing, computed, from: msk("2026-11-10 00:00") }),
});

describe("the one rule's shadow tables", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "chatter-a", role: "chatter" }, { source: "cli" });
    chatter = await fixtureUserId(app, "chatter-a");
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("keeps a shift's id from the minute it is seen, through its close and a start that moved, with a trace", async (context) => {
    if (!testDb) return context.skip();
    expect(await sync([facts("2026-11-11 16:00", "2026-11-11 18:00", "going")], "2026-11-11 18:00")).toMatchObject({ opened: 1, traced: 1 });
    const [opened] = await listShiftRows(app.db, { from: msk("2026-11-11 00:00"), to: msk("2026-11-12 00:00") });
    expect(opened).toMatchObject({ state: "going", reportDate: "2026-11-11" });
    // The end moves while it goes: the same row, nothing traced.
    expect(await sync([facts("2026-11-11 16:00", "2026-11-11 19:00", "going")], "2026-11-11 19:00")).toMatchObject({ opened: 0, updated: 1, traced: 0 });
    // A look-in before it joined it, and it closed.
    expect(await sync([facts("2026-11-11 15:10", "2026-11-12 00:05")], "2026-11-12 01:30")).toMatchObject({ opened: 0, updated: 1, traced: 1 });
    const rows = await listShiftRows(app.db, { from: msk("2026-11-11 00:00"), to: msk("2026-11-12 00:00") });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: opened!.id, state: "closed", startedAt: msk("2026-11-11 15:10"), endedAt: msk("2026-11-12 00:05") });
    const trace = await q("select change, before ->> 'startedAt' as was from shift_changes where shift_id = $1 order by id", [opened!.id]);
    expect(trace.rows.map((row) => row.change)).toEqual(["opened", "closed"]);
    // The old address by person and start resolves, the start it had before too.
    expect((await findShiftRowAt(app.db, { userId: chatter, at: msk("2026-11-11 16:00") }))?.id).toBe(opened!.id);
    expect((await findShiftRowAt(app.db, { userId: chatter, at: msk("2026-11-11 15:10") }))?.id).toBe(opened!.id);
    // Nothing changed: nothing written.
    expect(await sync([facts("2026-11-11 15:10", "2026-11-12 00:05")], "2026-11-12 02:00")).toEqual({ opened: 0, updated: 0, traced: 0, merged: 0, dropped: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("merges two rows into the older id and resolves the merged one's address to it", async (context) => {
    if (!testDb) return context.skip();
    await sync([facts("2026-11-13 08:00", "2026-11-13 10:30"), facts("2026-11-13 11:40", "2026-11-13 16:00")], "2026-11-13 18:00");
    const [morning, noon] = await listShiftRows(app.db, { from: msk("2026-11-13 00:00"), to: msk("2026-11-14 00:00") });
    expect(await sync([facts("2026-11-13 08:00", "2026-11-13 16:00")], "2026-11-13 19:00")).toMatchObject({ merged: 1, updated: 1 });
    expect((await findShiftRowAt(app.db, { userId: chatter, at: msk("2026-11-13 11:40") }))?.id).toBe(morning!.id);
    const merged = await q("select state, merged_into from shifts where id = $1", [noon!.id]);
    expect({ state: merged.rows[0].state, into: Number(merged.rows[0].merged_into) }).toEqual({ state: "merged", into: morning!.id });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("writes a sale's home once, and again only when it changed", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "homes", name: "Homes" });
    const page = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "homes-of" }))!.id;
    const row: SaleHomeRow = {
      transactionId: 9_000_001, pageId: page, occurredAt: msk("2026-11-11 17:00"), netMills: 31_200, home: "waiting", reason: "ppv_sender_waiting",
      pot: null, waitsUntil: msk("2026-11-18 17:00"), shares: [], ruleVersion: "test",
    };
    expect(await upsertSaleHomes(app.db, [row], msk("2026-11-11 18:00"))).toBe(1);
    expect(await upsertSaleHomes(app.db, [row], msk("2026-11-11 19:00"))).toBe(0);
    const landed: SaleHomeRow = {
      ...row, home: "shift", reason: "ppv_sender_next_shift", waitsUntil: null,
      shares: [{ userId: chatter, workRef: `${chatter}:2026-11-12T05:00:00.000Z`, shiftId: null, percent: 100, mills: 31_200 }],
    };
    expect(await upsertSaleHomes(app.db, [landed], msk("2026-11-12 09:00"))).toBe(1);
    const [stored] = await listSaleHomes(app.db, { from: msk("2026-11-11 00:00"), to: msk("2026-11-12 00:00") });
    expect(stored).toMatchObject({ home: "shift", reason: "ppv_sender_next_shift", shares: landed.shares, computedAt: msk("2026-11-12 09:00") });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads the registry's slots for every login of a person, and leaving from the person beside the login", async (context) => {
    if (!testDb) return context.skip();
    const login = async (username: string) => {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      return fixtureUserId(app, username);
    };
    const [evening, eveningSecond, gone, goneUndated, disabled, stays] = [
      await login("evening-a"), await login("evening-b"), await login("gone"), await login("gone-undated"), await login("disabled"), await login("stays"),
    ];
    const person = (code: string, state: "working" | "left", leftOn: string | null) => insertPersonRow(app.db, {
      code, displayName: code, kind: "human", role: "chatter", state, leftOn, telegramUserId: null, telegramHandle: null, reportTag: null,
      onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
    });
    const working = await person("person-evening", "working", null);
    const left = await person("person-gone", "left", "2026-11-04");
    const leftUndated = await person("person-gone-undated", "left", null);
    const stayed = await person("person-stays", "working", null);
    for (const [personId, userId] of [[working.id, evening], [working.id, eveningSecond], [left.id, gone], [leftUndated.id, goneUndated], [stayed.id, stays]] as const) {
      await insertPersonLogin(app.db, { personId, userId, linkedByUserId: null });
    }
    await insertPersonScheduleSlot(app.db, {
      personId: working.id, pageId: null, startMinute: 1080, endMinute: 120, weekdays: ["mon", "tue", "wed", "thu", "fri"], validFrom: null, createdByUserId: null,
    });

    const slots = await registrySlots(app.db).slotsFor({ from: msk("2026-11-09 00:00"), to: msk("2026-11-16 00:00") });
    const evenings = { pageId: null, startMinute: 1080, endMinute: 120, weekdays: ["mon", "tue", "wed", "thu", "fri"], validFrom: null, validTo: null };
    expect(slots).toEqual([{ personId: evening, ...evenings }, { personId: eveningSecond, ...evenings }]);

    // The undated leaving: the first «left» since the person was last anything else, a later edit restating it aside.
    const audit = (state: string, at: string) => q(
      "insert into audit_events (source, event_type, metadata, created_at) values ('cli', 'person.updated', $1::jsonb, $2)",
      [JSON.stringify({ code: "person-gone-undated", changed: ["state"], state }), msk(at)],
    );
    await audit("left", "2026-11-02 10:00");
    await audit("working", "2026-11-03 10:00");
    await audit("left", "2026-11-07 10:00");
    await audit("left", "2026-11-09 10:00");
    await q("update users set disabled_at = $1 where id = $2", [msk("2026-11-06 12:00"), disabled]);
    // A login's own end beside its person's: the first.
    await q("update users set disabled_at = $1 where id = $2", [msk("2026-11-03 09:00"), gone]);

    expect(await usersLeftAt(app.db, [evening, gone, goneUndated, disabled, stays])).toEqual(new Map([
      [gone, msk("2026-11-03 09:00").getTime()],
      [goneUndated, msk("2026-11-07 10:00").getTime()],
      [disabled, msk("2026-11-06 12:00").getTime()],
    ]));
    await q("update users set disabled_at = null where id = $1", [gone]);
    expect((await usersLeftAt(app.db, [gone])).get(gone)).toBe(msk("2026-11-04 00:00").getTime());
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("hands the rule's inputs the reports holding a sale, and of them the one line that counts it", async (context) => {
    if (!testDb) return context.skip();
    const sale = 9_000_101;
    const line = (amountMills: number, alreadyIn: { shiftId: number; reportDate: string } | null) => ({
      transactionId: sale, offPlatformId: null, group: "mine", pageLabel: "page-a", kind: "tip", occurredAt: null, netMills: 24_000,
      rule: { home: "shift", reason: "holder", shareMills: 24_000, toUserId: null, senderUserId: null },
      alreadyIn, statement: null, shareWithUserId: null, note: null, amountMills, added: amountMills > 0,
    });
    const handIn = async (from: string, to: string, reportDate: string, lines: unknown[]) => {
      const shift = Number((await q(
        `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
         values ($1, 'closed', $2, $3, 300, 50, $4::date, '[]'::jsonb) returning id`,
        [chatter, msk(from), msk(to), reportDate],
      )).rows[0].id);
      const handin = Number((await q(
        `insert into shift_handins (shift_id, user_id, report_date, state, phase, current_version, submitted_at)
         values ($1, $2, $3::date, 'submitted', 'counted', 1, now()) returning id`,
        [shift, chatter, reportDate],
      )).rows[0].id);
      await q(
        `insert into shift_handin_versions (handin_id, version, door, actor_user_id, total_mills, pages, lines, off_platform, comment, rule_version, report_date, submitted_at)
         values ($1, 1, 'workboard', $2, 0, '[]'::jsonb, $3::jsonb, '[]'::jsonb, '', 'test', $4::date, now())`,
        [handin, chatter, JSON.stringify(lines), reportDate],
      );
      return shift;
    };
    // The sale's own shift handed it in at nothing; a later shift's report took it in («долёт»).
    const own = await handIn("2026-11-20 10:00", "2026-11-20 18:00", "2026-11-20", [line(0, null)]);
    const later = await handIn("2026-11-22 10:00", "2026-11-22 18:00", "2026-11-22", [line(24_000, null)]);
    const reports = await listCurrentReportsOfSales(app.db, [sale]);
    expect(reports.map((report) => report.shiftId).sort()).toEqual([own, later].sort());
    expect(countedLinesOf(reports).get(sale)).toEqual([{ userId: chatter, shiftId: later, reportDate: "2026-11-22" }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps the screens' switch off until a date is set", async (context) => {
    if (!testDb) return context.skip();
    expect((await readSaleRuleSwitch(app.db)).screensFrom).toBeNull();
    await setSaleRuleSwitch(app.db, { screensFrom: "2026-11-16", setBy: "owner", at: msk("2026-11-12 12:00") });
    expect(await readSaleRuleSwitch(app.db)).toMatchObject({ screensFrom: "2026-11-16", setBy: "owner" });
    await setSaleRuleSwitch(app.db, { screensFrom: null, setBy: "owner", at: msk("2026-11-12 12:05") });
    expect((await readSaleRuleSwitch(app.db)).screensFrom).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
