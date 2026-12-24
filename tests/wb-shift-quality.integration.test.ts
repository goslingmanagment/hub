import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { workKeyOf, type WbShiftQualityDoc, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { refreshShiftNumbers } from "../apps/runtime/src/services/shift-numbers.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountShiftNumbersExactly } from "../apps/runtime/src/services/workboard-compare/rows/accountShiftNumbers.ts";
import { teamChatterNumbersExactly } from "../apps/runtime/src/services/workboard-compare/rows/teamChatterNumbers.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { personKind } from "../apps/runtime/src/workboard/kinds/person.ts";
import { shiftQualityKind } from "../apps/runtime/src/workboard/kinds/shiftQuality.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WorkFixture } from "./helpers/workboard-work.ts";

// The rows of what a shift came to. They say what the old reads count from the same messages; a closed shift is the
// job's stored one; a shift going on is counted anew every minute, and a minute nothing happened in changes no row.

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
const rowsOf = async (name: Name) => await bench.rows(await viewerOf(name), "shiftQuality") as WireRow<"shiftQuality">[];

describe("the rows of a shift's numbers", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    team = new WorkFixture(app, testDb.pool);
    await team.seedTeam();
    await team.seedChats();
    await team.seedWork();
    await setUserPassword(app, { userId: team.users.anna, password: "anna-password-for-tests" }, { source: "cli" });
    expect(await refreshShiftNumbers(app, { from: new Date(team.at(7, "00:00")), now: new Date(team.now) })).toMatchObject({ closed: 5, written: 5 });
    // What the job stored is what is shown: here it is not what a count now gives.
    await team.query(`update shift_numbers set numbers = replace(numbers::text, '"messages": 0,', '"messages": 9,')::jsonb`);
    bench = new RowsBench(testDb.pool, [personKind, workKind, shiftQualityKind]);
    bench.now = new Date(team.now);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    const alone = new RowsBench(testDb.pool, [workKind, shiftQualityKind]);
    alone.now = bench.now;
    // A hand-in tells of its new version; the numbers name nobody, and a note on them changes none.
    expect(await alone.touch("shiftQuality")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: ["review_notes", "shift_handin_versions", "users"], broken: [] });
    expect(await alone.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads count, to each reader", async (context) => {
    if (!testDb) return context.skip();
    await bench.settle();
    const boss = await reader("boss");
    for (const principal of [boss, await reader("lena"), await reader("anna"), await reader("bob"), await previewPrincipal(app, boss, team.users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 8, now: bench.now }), [teamChatterNumbersExactly, accountShiftNumbersExactly]);
      expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), principal.user.username)
        .toEqual(["teamChatterNumbers", "accountShiftNumbers"].map((operation) => ({ operation, unanswered: 0, differs: [], errors: [] })));
    }
    // The fixture's shift, by hand: four PPVs of which the offer, the payment and the order say three were bought; two answers
    // after three minutes; the fan welcomed by the page and the one whose answer was taken back wait on.
    const going = (await rowsOf("anna")).find((row) => row.i === workKeyOf(team.users.anna, team.minute - 90 * MINUTE))!;
    expect(going.x.byPage[team.pages.mia]).toMatchObject({
      messages: 8, massMessages: 1, ppvSent: 4, ppvBought: 3, abandonedPpv: 1, replyDelays: [180, 180], waitingAtEnd: 2, textMessages: 8, aiUnedited: 1,
      composed: { hand: 7, reply: 1, fix: 1, other: 0 },
    });
    // The fan who came to the other page after her slot is not hers.
    expect(going.x.byPage[team.pages.of]).toMatchObject({ messages: 1, ppvBought: 1, waitingAtEnd: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader their own pages' part and no others", async (context) => {
    if (!testDb) return context.skip();
    const fields = [
      "abandonedPpv", "aiUnedited", "boughtPrices[]", "composed.fix", "composed.hand", "composed.other", "composed.reply", "massMessages", "messages", "paceMessages",
      "paceMinutes", "paceSeries[]", "paidFans[]", "ppvBought", "ppvSent", "replyDelays[]", "sentPrices[]", "textMessages", "waitingAtEnd", "writtenFans[]",
    ].map((field) => `byPage.*.${field}`);
    const pagesOf = async (name: Name) => [...new Set((await rowsOf(name)).flatMap((row) => Object.keys(row.x.byPage).map(Number)))].sort();
    for (const name of ["boss", "lena", "anna", "bob"] as const) expect(wirePaths(await rowsOf(name)), name).toEqual(fields);
    const { mia, mia2, ada, of } = team.pages;
    expect([await pagesOf("boss"), await pagesOf("lena"), await pagesOf("anna"), await pagesOf("bob")]).toEqual([[mia, mia2, ada, of].sort(), [mia, mia2, of].sort(), [mia, mia2, of].sort(), [ada]]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("count a shift going on once a minute, write nothing for a quiet one, and take the job's numbers when it is over", async (context) => {
    if (!testDb) return context.skip();
    const key = workKeyOf(team.users.anna, team.minute - 90 * MINUTE);
    const at = async (minute: number) => {
      bench.now = new Date(team.now + minute * MINUTE);
      await bench.settle();
      const { rows } = await team.query("select rev, doc, due_at from wb_rows where kind = 'shiftQuality' and key = $1 and not deleted", [key]);
      const [{ rev, doc, due_at: dueAt }] = rows as [{ rev: string; doc: WbShiftQualityDoc; due_at: Date }];
      return { rev, messages: doc.byPage[team.pages.mia]!.messages, dueIn: dueAt.getTime() - bench.now.getTime() };
    };
    const counted = await at(0);
    expect(counted.dueIn).toBeLessThanOrEqual(MINUTE);
    // One more message: the shift's own minute has it, not the message.
    await team.said({ page: "mia", fan: 7, ago: -1, text: "sorry I am here now", by: "anna" });
    expect(await at(0)).toEqual(counted);
    const after = await at(2);
    expect(after).toMatchObject({ messages: counted.messages + 1 });
    expect((await at(3)).rev).toBe(after.rev);

    // Another hour of work, an hour of silence, and the shift is over: counted here until the job has come to it, ever seldomer.
    await team.works("anna", "mia", team.minute + MINUTE, team.minute + 60 * MINUTE);
    const closed = await at(130);
    expect(closed.messages).toBe(after.messages);
    expect(closed.dueIn).toBeGreaterThan(5 * MINUTE);
    expect(await refreshShiftNumbers(app, { from: new Date(team.now - 180 * MINUTE), now: bench.now })).toMatchObject({ closed: 1, written: 1 });
    await team.query("update shift_numbers set numbers = jsonb_set(numbers, array['byPage', $1::text, 'messages'], '99') where user_id = $2 and started_at = $3",
      [String(team.pages.mia), team.users.anna, new Date(team.minute - 90 * MINUTE)]);
    expect(await at(130)).toMatchObject({ messages: 99, dueIn: 24 * 60 * MINUTE });
    expect(await bench.stale("shiftQuality")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
