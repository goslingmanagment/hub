import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride } from "@agency_hub_core/db";
import { heldSendsBuilder } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { clientSendCustodyListCheck } from "../apps/runtime/src/services/workboard-compare/rows/clientSendCustodyList.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WaitingTeams, type WaitingLogin } from "./helpers/workboard-waiting.ts";

// The rows of held sends: a dispatch of the extension whose ticket ran out with no word of its outcome waits for the owner
// or a team lead of the page. While the ticket lives it is in flight: nobody is told of it, a chatter never is.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 240_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let teams: WaitingTeams;
let bench: RowsBench;
/** What the rows said before the first send was ever held. */
let none: unknown;
const sends = {} as Record<"greeted" | "again" | "desktop" | "flying", string>;

const rowsOf = async (login: WaitingLogin) => bench.rows(await wbViewerOf(app, await teams.reader(login)), "heldSend");
const keysOf = async (login: WaitingLogin) => (await rowsOf(login)).map((row) => row.i).sort();
const held = () => [sends.greeted, sends.again, sends.desktop].sort();

/** A dispatch of Anna's so many minutes ago, whose ticket runs out in so many. */
async function dispatched(fanRef: string, page: "mia-1" | "mia-2" | "ada-1", ago: number, ticket: number): Promise<string> {
  const id = randomUUID();
  await teams.query(`insert into client_send_custody (attempt_id, page_id, fan_ref, user_id, instance_id, purpose, origin, generation_ref, variant, part_count,
      part_index, text_revision, request_hash, state, ticket_hash, ticket_expires_at, created_at, updated_at)
    values ($1, $2, $3, $4, $5, 'greeting', 'preview-send', 'generation-1', 0, 2, 0, 1, decode(repeat('00', 32), 'hex'), 'dispatching',
      decode(repeat('00', 32), 'hex'), now() + make_interval(mins => $6), now() - make_interval(mins => $7), now() - make_interval(mins => $7))`,
  [id, teams.pages[page], fanRef, teams.users.anna, randomUUID(), ticket, ago]);
  return id;
}

async function fixture(): Promise<void> {
  const { pages, users } = teams;
  // The person sent this very part by hand while the send was held.
  sends.greeted = await dispatched("101", "mia-1", 30, -1);
  await teams.query("insert into client_greetings (page_id, fan_ref, confirmed_at, first_attempt_id, source) values ($1, '101', now(), $2, 'native-register')", [pages["mia-1"], sends.greeted]);
  // A fan who came back: the greeting this send confirmed is not the current one.
  sends.again = await dispatched("102", "ada-1", 10, -1);
  await teams.query("insert into client_greetings (page_id, fan_ref, confirmed_at, source) values ($1, '102', now(), 'resolve')", [pages["ada-1"]]);
  await teams.query("insert into client_greetings_superseded (page_id, fan_ref, confirmed_at, first_attempt_id, source) values ($1, '102', now() - interval '9 days', $2, 'preview-send')", [pages["ada-1"], sends.again]);
  // Greeted from the desktop, and never by the extension.
  sends.desktop = await dispatched("103", "mia-2", 20, -1);
  await teams.query(`insert into ofapi_commands (id, client_command_id, page_id, chatter_user_id, ofapi_account_id, conversation_id, kind, payload, payload_hash, state,
      attempt_count, dedupe_expires_at, outreach_purpose, attempt_finished_at)
    values ($1, $1, $2, $3, 'acct_x1', '103', 'send_text_message_v1', '{}', repeat('0', 64), 'confirmed', 1, now() + interval '1 day', 'new-follower', now())`,
  [randomUUID(), pages["mia-2"], users.anna]);
  sends.flying = await dispatched("104", "mia-1", 0, 60);
}

describe("the rows of held sends", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    teams = await WaitingTeams.found(app);
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "heldSend"));
    await bench.settle();
    const viewer = await wbViewerOf(app, await teams.reader("boss"));
    none = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, heldSendsBuilder, { limit: 100, offset: 0 }, viewer, bench.now));
    await fixture();
    bench.now = new Date();
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("say that there are none while there are none", (context) => {
    if (!testDb) return context.skip();
    expect(none).toMatchObject({ value: { items: [], total: 0 } });
  });

  it("say what the old read says, to whoever may ask it", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    for (const [login, asked] of [["boss", 2], ["lena", 2], ["anna", 0]] as const) {
      const reports = await runRowsChecks(await rowsAskOf(app, await teams.reader(login), { days: 1, now: bench.now }), [clientSendCustodyListCheck]);
      expect(reports.map(({ asked: questions, unanswered, differs, errors }) => ({ questions, unanswered, differs: [...differs], errors })), login)
        .toEqual([{ questions: asked, unanswered: 0, differs: [], errors: [] }]);
    }
  });

  it("give the owner and the pages' team lead these fields, and a chatter nothing", async (context) => {
    if (!testDb) return context.skip();
    expect(wirePaths(await rowsOf("boss"))).toEqual([
      "createdAt", "fanRef", "generationRef", "greeting.at", "greeting.firstPartIsThisAttempt", "greeting.source", "greeting.state", "instanceId", "pageLabel", "partCount",
      "partIndex", "purpose", "ticketExpiresAt", "updatedAt", "username", "variant",
    ]);
    expect(await keysOf("boss")).toEqual(held());
    expect(await keysOf("lena")).toEqual([sends.greeted, sends.desktop].sort());
    // Anna sent every one of them, and does not decide what became of it.
    expect(await keysOf("anna")).toEqual([]);
  });

  it("a send in flight is told of when its ticket runs out, and goes when its outcome comes", async (context) => {
    if (!testDb) return context.skip();
    const kept = bench.now;
    const { ticket } = (await teams.query("select ticket_expires_at as ticket from client_send_custody where attempt_id = $1", [sends.flying])).rows[0] as { ticket: Date };
    try {
      bench.now = new Date(ticket.getTime() - 1);
      await bench.settle();
      expect(await keysOf("boss")).toEqual(held());
      bench.now = ticket;
      await bench.settle();
      expect(await keysOf("boss")).toEqual([...held(), sends.flying].sort());
      // The client's late word.
      await teams.query("update client_send_custody set state = 'sent', platform_message_id = '777' where attempt_id = $1", [sends.flying]);
      await bench.settle();
      expect(await keysOf("boss")).toEqual(held());
    } finally {
      bench.now = kept;
    }
  });

  it("answers the old address from the rows to whoever may ask it", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const get = async (login: WaitingLogin, query: string) => server.inject({
        method: "GET", url: `/api/v1/client-send-custody${query}`, headers: { cookie: await teams.cookie(server, login) },
      });
      // The row says otherwise than the table: whoever answers, it is the row.
      await teams.query("update wb_rows set doc = jsonb_set(doc, '{username}', '\"from-the-row\"') where kind = 'heldSend' and key = $1", [sends.greeted]);
      const list = await get("lena", "?state=held");
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json()).toMatchObject({ total: 2, items: [{ attemptId: sends.greeted, state: "uncertain-held", username: "from-the-row", resolution: null }, { attemptId: sends.desktop }] });
      expect((await get("anna", "?state=held")).statusCode).toBe(403);
      // One page's list and the trail of the ended ones are the old read's.
      expect((await get("lena", "?state=held&pageLabel=mia-1")).json()).toMatchObject({ total: 1, items: [{ username: "anna" }] });
      expect((await get("lena", "?state=resolved")).json()).toMatchObject({ total: 0 });
    } finally {
      await server.close();
      await teams.query("update wb_kinds set rule_hash = 'another'");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.touch("heldSend")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);
});
