import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride } from "@agency_hub_core/db";
import { teamQuestionsBuilder, teamSwapsBuilder, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { teamQuestionsCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamQuestions.ts";
import { teamSwapsCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamSwaps.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WAITING_LOGINS, WaitingTeams, type WaitingLogin } from "./helpers/workboard-waiting.ts";

// The rows of questions to whoever decides. Who decides is the rule's NOW, not whom it was asked of; whoever covers a swap
// reads it; a team reads of a swap of its pages what «График» shows, and not a word of the question.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 240_000;
const DAY_MS = 86_400_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let teams: WaitingTeams;
let bench: RowsBench;
const asked = {} as Record<"standing" | "revoked" | "shared" | "discount" | "price" | "late" | "old", number>;

const rowsOf = async (login: WaitingLogin) => await bench.rows(await wbViewerOf(app, await teams.reader(login)), "question") as WireRow<"question">[];
const readsOf = async (login: WaitingLogin, id: number) => (await rowsOf(login)).find((row) => row.i === String(id))?.x;

/** Every row computed again: after the test has gone back in time, or has written into a row by hand. */
async function anew() {
  await teams.query("update wb_kinds set rule_hash = 'another'");
  await bench.settle();
}

async function answersFor(login: WaitingLogin) {
  await bench.settle();
  const viewer = await wbViewerOf(app, await teams.reader(login));
  return inWbSnapshot(app.db, async (tx) => ({
    questions: (await buildFromRows(tx, teamQuestionsBuilder, {}, viewer, bench.now))!.value!.questions,
    swaps: (await buildFromRows(tx, teamSwapsBuilder, {}, viewer, bench.now))!.value.swaps.map((swap) => swap.questionId),
  }));
}

async function fixture(): Promise<void> {
  const { pages } = teams;
  await teams.annaWorks();
  asked.standing = await teams.swap(2);
  await teams.answer("lena", asked.standing, "yes", "Fine");
  asked.revoked = await teams.swap(3);
  await teams.answer("lena", asked.revoked, "yes");
  await teams.revoke("lena", asked.revoked);
  // A swap over two teams' pages: neither «График» shows it.
  asked.shared = await teams.swap(4);
  await teams.answer("boss", asked.shared, "yes");
  await teams.query("update team_questions set swap = jsonb_set(swap, '{pageIds}', $2::jsonb) where id = $1", [asked.shared, JSON.stringify([pages["mia-1"], pages["ada-1"]])]);
  asked.discount = await teams.ask("anna", { pageLabel: "mia-1", kind: "discount_over_50", text: "Half off?", fanRef: "101", fanName: "A fan", door: "extension" });
  asked.price = await teams.ask("lena", { pageLabel: "mia-2", kind: "custom_price", text: "How much?" });
  asked.late = await teams.ask("boris", { pageLabel: "ada-1", kind: "late", text: "An hour late" });
  asked.old = await teams.ask("boris", { pageLabel: "ada-1", kind: "whale_terms", text: "What may I promise?" });
  await teams.answer("boss", asked.old, "no", "Nothing");
  await teams.query("update team_questions set asked_at = now() - interval '40 days', answered_at = now() - interval '35 days', seen_at = now() where id = $1", [asked.old]);
}

describe("the rows of questions", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    teams = await WaitingTeams.found(app);
    await fixture();
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "question"));
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const boss = await teams.reader("boss");
    // Mira cannot sign in yet.
    const readers = await Promise.all(WAITING_LOGINS.filter((login) => login !== "boss" && login !== "mira").map((login) => teams.reader(login)));
    for (const reader of [boss, ...readers, await previewPrincipal(app, boss, teams.users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, reader, { days: 1, now: bench.now }), [teamQuestionsCheck, teamSwapsCheck]);
      expect(reports.map(({ operation, asked: questions, unanswered, differs, errors }) => ({ operation, questions, unanswered, differs: [...differs], errors })), reader.user.username).toEqual([
        // The list, and each question by its number: another person's is «no such question» on both sides.
        { operation: "teamQuestions", questions: 1 + Object.keys(asked).length, unanswered: 0, differs: [], errors: [] },
        { operation: "teamSwaps", questions: 1, unanswered: 0, differs: [], errors: [] },
      ]);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const swap = ["swap", ...["absent.code", "absent.name", "approved", "cover.code", "cover.name", "date", "end", "pageIds[]", "pages[]", "revoked", "start"].map((path) => `swap.${path}`)];
    expect(wirePaths(await rowsOf("boss"))).toEqual([
      ...["answer", "answerText", "answeredAt", "answeredBy", "askedAt", "askedOf", "askedOf.name", "askedOf.userId", "asker.name", "asker.userId", "coverPersonId", "decider", "decider.name",
        "decider.personId", "door", "fan", "fan.fanRef", "fan.name", "kind", "pageLabel", "seen", "state", "text"].map((path) => `ask.${path}`),
      ...swap,
    ].sort());
    // Kate is of no team: neither a question nor a swap.
    expect(await rowsOf("kate")).toEqual([]);
    // Boris works a page of the shared swap: nothing of it is his.
    expect(await readsOf("boris", asked.shared)).toEqual({ ask: null, swap: null });
    expect(await readsOf("boris", asked.standing)).toBeUndefined();
  });

  it("a team reads the swap of its pages and not a word of the question", async (context) => {
    if (!testDb) return context.skip();
    // Kate is given Mia's page: of her team's swaps she sees the standing one, as «График» does.
    await teams.givePage("kate", "mia-1");
    expect((await rowsOf("kate")).filter((row) => row.x.swap !== null).map((row) => Number(row.i))).toEqual([asked.standing]);
    expect(await readsOf("kate", asked.standing)).toMatchObject({ ask: null, swap: { approved: true, pages: ["mia-1"] } });
    const { questions, swaps } = await answersFor("kate");
    expect([questions, swaps]).toEqual([[], [asked.standing]]);
    await teams.query("delete from user_page_assignments where user_id = $1", [teams.users.kate]);
  });

  it("the decider is the rule's now: a new lead reads and answers what the former one was asked", async (context) => {
    if (!testDb) return context.skip();
    const canAnswer = async (login: WaitingLogin) => (await answersFor(login)).questions.find((question) => question.id === asked.discount)?.canAnswer;
    expect([await canAnswer("lena"), await canAnswer("carl")]).toEqual([true, undefined]);
    await teams.query("update team_roles set revoked_at = now() where person_id = $1", [teams.people.lena]);
    await teams.query("insert into team_roles (person_id, model_id, kind) values ($1, $2, 'lead')", [teams.people.carl, teams.models.mia]);
    // Whom it was asked of still reads it, and does not answer it.
    expect([await canAnswer("lena"), await canAnswer("carl")]).toEqual([false, true]);
    await teams.query("delete from team_roles where person_id = $1", [teams.people.carl]);
    await teams.query("update team_roles set revoked_at = null where person_id = $1", [teams.people.lena]);
    await bench.settle();
  });

  it("a swap leaves «График» at the Moscow midnight its day ends, with nobody touching it", async (context) => {
    if (!testDb) return context.skip();
    const kept = bench.now;
    const ends = Date.parse(`${teams.day(2)}T00:00:00+03:00`) + DAY_MS;
    const pages = async () => (await testDb!.pool.query("select audience->'pages' as pages from wb_rows where kind = 'question' and key = $1", [String(asked.standing)])).rows[0].pages;
    try {
      bench.now = new Date(ends - 1);
      await bench.settle();
      expect(await pages()).toEqual([teams.pages["mia-1"]]);
      bench.now = new Date(ends);
      await bench.settle();
      expect(await pages()).toBeNull();
    } finally {
      bench.now = kept;
      await anew();
    }
  });

  it("answers the old addresses from the rows, and says «no such question» of another person's", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const get = async (login: WaitingLogin, url: string) => server.inject({ method: "GET", url, headers: { cookie: await teams.cookie(server, login) } });
      // The row says otherwise than the table: whoever answers, it is the row.
      await testDb.pool.query("update wb_rows set doc = jsonb_set(doc, '{ask,text}', '\"From the row\"') where kind = 'question' and key = $1", [String(asked.discount)]);
      const own = await get("anna", `/api/v1/team/questions?id=${asked.discount}`);
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json().questions).toMatchObject([{ id: asked.discount, text: "From the row", mine: true, canAnswer: false }]);
      expect((await get("anna", `/api/v1/team/questions?id=${asked.late}`)).statusCode).toBe(404);
      expect((await get("anna", "/api/v1/team/swaps")).json().swaps.map((swap: { questionId: number }) => swap.questionId)).toEqual([asked.standing]);
    } finally {
      await server.close();
      await anew();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // A swap of no day and no people cannot be: the service writes it whole (`swapOfBody`) and nobody edits it.
    expect(await bench.touch("question")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: ["team_questions.swap"] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);
});
