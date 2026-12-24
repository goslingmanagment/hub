import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { workFromRows, workKeyOf, type ComputedWork, type WbBuilder, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readPeopleWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { syncShiftRowsSince } from "../apps/runtime/src/services/shift-rows.ts";
import { teamPagesFor } from "../apps/runtime/src/services/teams.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { pageKind } from "../apps/runtime/src/workboard/kinds/page.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WorkFixture } from "./helpers/workboard-work.ts";

// The rows of a person's work. They are what the minutes come to when they are read on the spot; a change made late moves the
// piece it is of, and no key of a piece that is no more stays; the clock alone writes nothing.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MINUTE = 60_000;
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 180_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let team: WorkFixture;

const reader = async (name: keyof WorkFixture["users"]): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, team.users[name]))!, authSessionId: 1 });
const viewerOf = async (name: keyof WorkFixture["users"]): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const rowsOf = async (name: keyof WorkFixture["users"]) => await bench.rows(await viewerOf(name), "work") as WireRow<"work">[];
/** The pieces of a login by their start, as minutes of `from`. */
const piecesOf = async (name: keyof WorkFixture["users"], from: number) => (await rowsOf("boss"))
  .filter((row) => row.u === team.users[name] && Date.parse(row.x.startedAt) >= from)
  .map((row) => [(Date.parse(row.x.startedAt) - from) / MINUTE, row.x.kind, row.x.endedAt === null ? null : (Date.parse(row.x.endedAt) - from) / MINUTE])
  .sort((left, right) => Number(left[0]) - Number(right[0]));

const DAY_MS = 86_400_000;
interface Piece { userId: number; username: string; work: ComputedWork }
/** A piece in words the order of its pages says nothing of. What it would come to closed now is the person's own to see. */
const wordsOf = ({ userId, username, work: { ifClosedNow: _own, ...work } }: Piece) =>
  ({ userId, username, ...work, pages: Object.fromEntries(work.pages), messages: Object.fromEntries(work.messages), salesSince: Object.fromEntries(work.salesSince) });
const ordered = (pieces: Piece[]) => pieces.sort((left, right) => left.userId - right.userId || left.work.startedAt - right.work.startedAt).map(wordsOf);

describe("the rows of work", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    team = new WorkFixture(app, testDb.pool);
    await team.seed();
    await setUserPassword(app, { userId: team.users.anna, password: "anna-password-for-tests" }, { source: "cli" });
    bench = new RowsBench(testDb.pool, [pageKind, workKind]);
    bench.now = new Date(team.now);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // A report's version is written once and never changed or taken away: the hand-in tells of a new one.
    expect(await bench.touch("work")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: ["shift_handin_versions"], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the minutes come to, to each reader", async (context) => {
    if (!testDb) return context.skip();
    await syncShiftRowsSince(app.db, { from: new Date(team.now - 2 * DAY_MS), now: bench.now });
    await bench.settle();
    const boss = await reader("boss");
    for (const principal of [boss, await reader("lena"), await reader("anna"), await reader("bob"), await previewPrincipal(app, boss, team.users.anna)]) {
      const window = { from: team.at(7, "00:00"), to: bench.now.getTime() };
      const pieces: WbBuilder<typeof window, Piece[]> = {
        operation: "work",
        build: (rows, asked, viewer, now) => workFromRows(rows, { ...asked, now: now.getTime(), pages: viewer.pages }).filter(({ work }) => work.startedAt >= asked.from),
      };
      const viewer = await wbViewerOf(app, principal);
      const built = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, pieces, window, viewer, bench.now));
      // A day more before it: a piece the window's start cuts is not the one compared.
      const people = await readPeopleWork(app.db, { from: new Date(window.from - DAY_MS), to: new Date(window.to), now: bench.now, pages: await teamPagesFor(app, principal) ?? "all" });
      const counted = [...people].flatMap(([userId, { username, work }]) => work.flatMap((one) => (one.startedAt >= window.from ? [{ userId, username, work: one }] : [])));
      expect(counted.length, principal.user.username).toBeGreaterThan(0);
      expect(ordered(built!.value), principal.user.username).toEqual(ordered(counted));
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const fields = [
      "endedAt", "holdsSales", "kind", "lastBeatAt", "lastInputAt", "name", "pages[].activeMinutes", "pages[].id", "pages[].label", "pages[].messages", "pages[].salesSince",
      "pauses[]", "pauses[].from", "pauses[].to", "personId", "silentFrom", "startedAt", "username", "workedMinutes",
    ];
    // Whether a shift's review has a note is told to whoever leads.
    for (const name of ["boss", "lena"] as const) expect(wirePaths(await rowsOf(name)), name).toEqual([...fields, "review"].sort());
    expect(wirePaths(await rowsOf("bob"))).toEqual(fields);
    expect((await rowsOf("boss")).filter((row) => row.u === team.users.bob && row.x.review === "noted").map((row) => row.i)).toEqual([workKeyOf(team.users.bob, team.at(1, "10:00"))]);
    const own = (row: WireRow<"work">) => row.u === team.users.anna;
    const annas = await rowsOf("anna");
    expect(wirePaths(annas.filter(own))).toEqual([...fields, "ifClosedNow.messages", "ifClosedNow.workedMinutes"].sort());
    expect(wirePaths(annas.filter((row) => !own(row)))).toEqual(fields.filter((path) => !path.startsWith("pauses[].")));
    // Another's page is no part of it, and a team sees none of a stranger's work.
    expect(annas.some((row) => row.u === team.users.bob || row.x.pages.some((page) => page.id === team.pages.ada))).toBe(false);
  });

  it("move with a change made late, and leave no key behind", async (context) => {
    if (!testDb) return context.skip();
    const day = team.at(2, "11:00");
    expect(await piecesOf("bob", day)).toMatchObject([[60, "shift", 360], [23 * 60, "shift", 23 * 60 + 40]]);

    // His slot turns out shorter: an hour away is an end again, and the morning is a look-in.
    await team.query("update person_schedule_slots set end_minute = $1 where valid_from = $2", [13 * 60, team.day(2)]);
    await bench.settle();
    expect(await piecesOf("bob", day)).toMatchObject([[60, "visit", 120], [220, "shift", 360], [23 * 60, "shift", 23 * 60 + 40]]);

    // Messages that came in late joined a look-in to the shift after it; minutes that did, moved its start.
    await team.active("bob", "ada", team.at(2, "11:50"), team.at(2, "12:00"));
    await bench.settle();
    expect(await piecesOf("bob", day)).toMatchObject([[50, "visit", 120], [220, "shift", 360], [23 * 60, "shift", 23 * 60 + 40]]);
    await team.active("bob", "ada", team.at(2, "13:00"), team.at(2, "13:20"));
    await bench.settle();
    expect(await piecesOf("bob", day)).toMatchObject([[50, "shift", 360], [23 * 60, "shift", 23 * 60 + 40]]);

    // Taken back, the report leaves forty minutes a look-in.
    await team.query("update shift_handins set state = 'open', current_version = null, submitted_at = null, phase = 'draft'");
    await bench.settle();
    expect(await piecesOf("bob", day)).toMatchObject([[50, "shift", 360], [23 * 60, "visit", 23 * 60 + 40]]);
    expect(await bench.stale("work")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("write nothing for the minutes that pass, and end a piece at its moment", async (context) => {
    if (!testDb) return context.skip();
    const key = workKeyOf(team.users.anna, team.minute - 90 * MINUTE);
    const at = async (minute: number) => {
      bench.now = new Date(team.now + minute * MINUTE);
      await bench.settle();
      const { rows } = await team.query("select rev, doc->>'endedAt' as ended, due_at from wb_rows where key = $1 and not deleted", [key]);
      return rows[0] as { rev: string; ended: string | null; due_at: Date | null };
    };
    // The extension beats on for a while after her last action, six minutes ago.
    await team.active("anna", "mia", team.minute + MINUTE, team.minute + 5 * MINUTE, false);
    const going = await at(5);
    expect(going).toMatchObject({ ended: null, due_at: new Date(team.minute + 54 * MINUTE) });
    expect([await at(30), await at(53)]).toEqual([going, going]);
    expect(await at(54)).toMatchObject({ ended: new Date(team.minute + 4 * MINUTE).toISOString(), due_at: null });
    expect(await bench.stale("work")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
