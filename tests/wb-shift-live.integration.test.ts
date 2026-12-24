import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { workKeyOf, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountShiftLiveExactly } from "../apps/runtime/src/services/workboard-compare/rows/accountShiftLive.ts";
import { rowsCheck } from "../apps/runtime/src/services/workboard-compare/rows/check.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { shiftLiveKind } from "../apps/runtime/src/workboard/kinds/shiftLive.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WorkFixture } from "./helpers/workboard-work.ts";

// The rows of who waits in a shift going on. They say what «Моя смена» counts, to the person alone; they are counted once a
// minute, and a page taken from the person takes its fans off at once.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MINUTE = 60_000;
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 420_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let team: WorkFixture;

type Name = keyof WorkFixture["users"];
const reader = async (name: Name): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, team.users[name]))!, authSessionId: 1 });
const viewerOf = async (name: Name): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const rowsOf = async (name: Name) => await bench.rows(await viewerOf(name), "shiftLive") as WireRow<"shiftLive">[];

/** Beside the chats of the shift (`seedChats`): a fan at the screen, a tip that waits for no word, a page whose events are late. */
async function fixture(): Promise<void> {
  const { pages, minute } = team;
  const ago = (minutes: number) => new Date(minute - minutes * MINUTE);
  const { rows: [fan] } = await team.query("insert into fans (platform, platform_user_id, username, display_name) values ('fansly', '79503', 'tom', 'Tom') returning id::int");
  await team.query("insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id, partner_username, fan_id) values ($1, '8879503', '79503', 'partner', $2)", [pages.mia, (fan as { id: number }).id]);
  await team.query("insert into page_fans (fan_id, platform_account_id, external_presence_at) values ($1, $2, $3)", [(fan as { id: number }).id, pages.mia, ago(1)]);
  await team.query(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
      source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, created_at)
    select $1, id, 'post-tip', 'tip', 'tip', 'posted', 'ok', 10000, 10000, 8000, $2, 'fansly:rest', $2 from fans where platform_user_id = '79501'`, [pages.mia, ago(25)]);
  await team.query(`insert into creator_post_tips (account_id, platform, platform_post_id, platform_tip_id, tip_sender_platform_user_id, post_tip_amount_mills, occurred_at,
      first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
    values ($1, 'fansly', 'post-1', 'tip-1', '79501', 10000, $2, $2, $2, $3, 1, 1, 1)`, [pages.mia, ago(25), "e".repeat(64)]);
  await team.query(`insert into page_browsers (profile_id, page_id, container, encrypted_engine_token, encrypted_api_token, encrypted_vnc_password, key_version, step, events_gap_since)
    values ($1, $2, 'mia-1', 'x', 'x', 'x', 1, 'ready', $3)`, [randomUUID(), pages.mia, ago(40)]);
}

describe("the rows of who waits in a shift going on", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    team = new WorkFixture(app, testDb.pool);
    await team.seedTeam();
    await team.seedChats();
    await team.seedWork();
    await fixture();
    await setUserPassword(app, { userId: team.users.anna, password: "anna-password-for-tests" }, { source: "cli" });
    bench = new RowsBench(testDb.pool, [workKind, shiftLiveKind]);
    bench.now = new Date(team.now);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // Of three rows of each table: the logins and pages of others, the slots and hand-ins of days gone by. A page taken from
    // whoever is on the shift is below. A purchase the page's own messages know of is on a page handed over.
    expect(await bench.touch("shiftLive")).toMatchObject({ missed: [], unseeded: [], unlisted: [], broken: [], idle: [
      "models", "page_dm_messages", "person_schedule_leaves", "person_schedule_slots", "person_working_pages", "review_notes", "shift_handins", "shift_handin_versions", "shifts", "team_roles",
      "user_page_assignments", "users",
    ] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("name who waits for the person on the shift, to them alone", async (context) => {
    if (!testDb) return context.skip();
    await bench.settle();
    const ago = (minutes: number) => new Date(team.minute - minutes * MINUTE).toISOString();
    const { x: anna } = (await rowsOf("anna"))[0]!;
    // The first fan bought and tipped and got no word; a tip under a post asks for none. The other's PPV lies unopened, and he is
    // at the screen.
    expect(anna.paid.map(({ chat, kind, at }) => [chat, kind, at])).toEqual([["mia-1:8879501", "ppv", ago(70)], ["mia-1:8879501", "tip", ago(60)]]);
    expect(anna.ppvs).toEqual([{ chat: "mia-1:8879503", at: ago(60), fanWrote: false, twoInRow: false }]);
    expect(anna.chats["mia-1:8879503"]).toEqual({ pageLabel: "mia-1", platform: "fansly", conversationRef: "8879503", fanName: "Tom", online: true });
    // The page's welcome answered nobody, and what was taken back answers nothing.
    expect(anna.waits.map(({ chat, since }) => [chat, since])).toEqual([["mia-1:8879504", ago(55)], ["mia-1:8879507", ago(32)]]);
    expect(anna.pace).toEqual({ hourMedianSeconds: 180, hourReplies: 1, shiftMedianSeconds: 180, shiftReplies: 2 });
    expect(anna.late).toEqual([{ pageLabel: "mia-1", since: ago(40) }]);
    // The OnlyFans page is lena's by the slot: its fan and its late archive are hers.
    const lena = await rowsOf("lena");
    expect(lena.map((row) => row.x.waits.map((wait) => wait.chat))).toEqual([["mia-of:79502"]]);
    expect(lena[0]!.x.late.map((page) => page.pageLabel)).toEqual(["mia-of"]);
    expect([await rowsOf("boss"), await rowsOf("bob")]).toEqual([[], []]);
    expect((await rowsOf("anna")).map((row) => row.i)).toEqual([workKeyOf(team.users.anna, team.minute - 90 * MINUTE)]);
    const chat = ["conversationRef", "fanName", "pageLabel", "platform"];
    expect(wirePaths(await rowsOf("anna")).map((path) => path.replace(/^chats\.[^.]+/, "chats.*")).filter((path, index, all) => all.indexOf(path) === index).sort()).toEqual([
      ...[...chat, "online"].map((field) => `chats.*.${field}`), "late[].pageLabel", "late[].since",
      "pace.hourMedianSeconds", "pace.hourReplies", "pace.shiftMedianSeconds", "pace.shiftReplies", "paid[].at", "paid[].chat", "paid[].kind", "paid[].knownAt",
      "ppvs[].at", "ppvs[].chat", "ppvs[].fanWrote", "ppvs[].twoInRow", "waits[].cameBack", "waits[].chat", "waits[].since",
    ].sort());
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("name no fan of a page taken away, from the moment it is", async (context) => {
    if (!testDb) return context.skip();
    const held = { anna: await rowsOf("anna"), lena: await rowsOf("lena") };
    const taken = async (name: "anna" | "lena", page: number) => {
      await team.query("delete from user_page_assignments where user_id = $1 and platform_account_id = $2", [team.users[name], page]);
      await bench.settle();
      return Object.keys((await rowsOf(name))[0]!.x.chats);
    };
    const given = async (name: "anna" | "lena", page: number) => {
      await team.query("insert into user_page_assignments (user_id, platform_account_id) values ($1, $2)", [team.users[name], page]);
      await bench.settle();
      expect((await rowsOf(name))[0]!.x).toEqual(held[name][0]!.x);
    };
    expect(await taken("anna", team.pages.mia)).toEqual([]);
    await given("anna", team.pages.mia);
    // Whoever leads the model sees its pages with no assignment, and no longer than they lead it.
    expect(await taken("lena", team.pages.of)).toEqual(["mia-of:79502"]);
    const { rows: [role] } = await team.query("select to_jsonb(r) as row from team_roles r where person_id = $1", [team.people.lena]);
    await team.query("delete from team_roles where person_id = $1", [team.people.lena]);
    await bench.settle();
    expect((await rowsOf("lena"))[0]!.x).toMatchObject({ chats: {}, waits: [], late: [] });
    await team.query("insert into team_roles overriding system value select * from jsonb_populate_record(null::team_roles, $1::jsonb)", [JSON.stringify((role as { row: unknown }).row)]);
    await given("lena", team.pages.of);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("say what the old read counts, to each reader", async (context) => {
    if (!testDb) return context.skip();
    const boss = await reader("boss");
    // Ten minutes on, the row is counted anew; between two counts what waits grows old by itself.
    for (const minute of [0, 10]) {
      bench.now = new Date(team.now + minute * MINUTE);
      await bench.settle();
      for (const principal of [boss, await reader("lena"), await reader("anna"), await reader("bob"), await previewPrincipal(app, boss, team.users.anna)]) {
        const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 1, now: bench.now }), [rowsCheck(accountShiftLiveExactly)]);
        expect(reports.map(({ unanswered, differs, errors }) => ({ unanswered, differs: [...differs], errors })), principal.user.username).toEqual([{ unanswered: 0, differs: [], errors: [] }]);
      }
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);


  it("write nothing for a quiet minute, and go with the shift", async (context) => {
    if (!testDb) return context.skip();
    const at = async (minute: number) => {
      bench.now = new Date(team.now + minute * MINUTE);
      await bench.settle();
      const { rows } = await team.query("select rev::text, due_at from wb_rows where kind = 'shiftLive' and user_id = $1 and not deleted", [team.users.anna]);
      return (rows as { rev: string; due_at: Date }[]).map((row) => ({ rev: row.rev, soon: row.due_at.getTime() - bench.now.getTime() <= MINUTE }));
    };
    const quiet = await at(20);
    expect(quiet).toEqual([{ rev: expect.any(String), soon: true }]);
    expect([await at(21), await at(22)]).toEqual([quiet, quiet]);
    // The answer comes, and within the minute the fan waits no more.
    await team.said({ page: "mia", fan: 7, ago: -22, text: "sorry I am here now", by: "anna" });
    expect(await at(23)).not.toEqual(quiet);
    expect((await rowsOf("anna"))[0]!.x.waits.map((wait) => wait.chat)).toEqual(["mia-1:8879504"]);
    expect(await at(150)).toEqual([]);
    expect(await bench.stale("shiftLive")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
