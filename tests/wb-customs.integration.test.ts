import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride } from "@agency_hub_core/db";
import {
  customOrderBuilder, customOrderCode, customOrdersBoardBuilder, type WbBuilder, type WbCustomOrdersBoard, type WbKindName, type WireRow,
} from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readCustomFindings, readCustomOrdersBoard, readCustomOrdersDone } from "../apps/runtime/src/services/custom-orders/board.ts";
import { readCustomOrder } from "../apps/runtime/src/services/custom-orders/index.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { customFindingsListCheck } from "../apps/runtime/src/services/workboard-compare/rows/customFindingsList.ts";
import { customOrderCheck } from "../apps/runtime/src/services/workboard-compare/rows/customOrder.ts";
import { customOrdersBoardCheck } from "../apps/runtime/src/services/workboard-compare/rows/customOrdersBoard.ts";
import { customOrdersDoneCheck } from "../apps/runtime/src/services/workboard-compare/rows/customOrdersDone.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { seedCustoms, type CustomsFixture } from "./helpers/workboard-customs.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of customs: the orders, their own pages, the board around them and the customs with no order
// (helpers/workboard-customs.ts says who is who).

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 300_000;
const KINDS: ReadonlySet<WbKindName> = new Set(["custom", "customBoard", "customDetail", "finding"]);
const CHECKS = [customFindingsListCheck, customOrderCheck, customOrdersBoardCheck, customOrdersDoneCheck];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let fixture: CustomsFixture;

const query = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const rowsOf = async <K extends WbKindName>(reader: HumanAuthPrincipal, kind: K) => await bench.rows(await wbViewerOf(app, reader), kind) as WireRow<K>[];
const build = async <Query, Answer>(builder: WbBuilder<Query, Answer>, asked: Query, reader: HumanAuthPrincipal): Promise<Answer> => {
  const viewer = await wbViewerOf(app, reader);
  return (await inWbSnapshot(app.db, (tx) => buildFromRows(tx, builder, asked, viewer, bench.now)))!.value;
};
const board = async (reader: HumanAuthPrincipal, pageLabel?: string) =>
  await build<{ pageLabel?: string | undefined }, WbCustomOrdersBoard | null>(customOrdersBoardBuilder, { pageLabel }, reader);
const codes = (answer: WbCustomOrdersBoard | null) => answer!.orders.map((order) => order.code).sort();
const code = (name: keyof CustomsFixture["orders"]) => customOrderCode(fixture.orders[name]);

async function expectNoDifference(readers: readonly HumanAuthPrincipal[], what = "") {
  for (const reader of readers) {
    const reports = await runRowsChecks(await rowsAskOf(app, reader, { days: 1, now: bench.now }), CHECKS);
    expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), `${reader.user.username} ${what}`)
      .toEqual(CHECKS.map(({ builder: { operation } }) => ({ operation, unanswered: 0, differs: [], errors: [] })));
  }
}

describe("the rows of customs", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => KINDS.has(kind.kind)));
    fixture = await seedCustoms(app, testDb, bench.now);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  // A message's files are always a list; the old reads count it too.
  const NOT_A_LIST = ["message_archive.media_metadata"];
  for (const [name, silent] of [
    ["custom", { idle: [], broken: [] }],
    ["customBoard", { idle: [], broken: [] }],
    // Read with the order and the team; nothing of them is on the order's own page.
    ["customDetail", { idle: ["client_send_attributions", "custom_order_cards", "models", "person_working_pages", "team_roles"], broken: NOT_A_LIST }],
    // The key is named by the board's row; a page's name and who works it are read with the team.
    ["finding", { idle: ["agent_keys", "models", "person_working_pages"], broken: NOT_A_LIST }],
  ] as const) it(`learn of every change: ${name}`, async (context) => {
    if (!testDb) return context.skip();
    // The kind alone: the others would be computed at every change too.
    const own = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === name));
    own.now = bench.now;
    expect(await own.touch(name)).toMatchObject({ missed: [], unseeded: [], unlisted: [], ...silent });
    await bench.settle();
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    const { boss, anna } = fixture.readers;
    await expectNoDifference([...Object.values(fixture.readers), await previewPrincipal(app, boss, anna.user.id)]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const { boss, lena, anna, kate } = fixture.readers;
    const under = (path: string, ...names: string[]) => names.map((name) => `${path}.${name}`);
    const fan = ["fan", ...under("fan", "displayName", "fanRef", "platform", "username")];
    const fields = {
      custom: [
        "acceptedBy", "acceptedByName", "acceptedByUserId", "buyer", "changes[]",
        ...under("changes[]", "agentKeyId", "applied", "at", "changes.reason", "changes.transactionId", "door", "event", "id"),
        "contentopsRef", "createdAt", "deadlineDefault", "deadlineOn",
        ...["atModel", "given", "paid", "shot"].flatMap((fact) => under(`facts.${fact}`, "note", "value")),
        ...fan, "fanAskedAt", "fanErased", "fanName", "firstPaidAt", "givenAt", "givenBy", "givenMessageRef", "holdReason",
        "issue", ...under("issue", "at", "by", "text"), "leader", ...under("leader", "name", "phase", "product"), "model", "modelSlug",
        "move", ...under("move", "giver", "onShift", "onShift.name", "onShift.userId", "userId", "what", "who", "whoKind"),
        "openRevisions", "origin", "pageLabel", "paidGrossMills", "paidNetMills", "paidWord", ...under("paidWord", "at", "by", "kind", "note"),
        "partsDone[]", "payments", "platform", "priceMills", "sentAt", "state", "stateAt", "stateNote", "stateRef", "telegramRefs[]", "updatedAt",
        "version", "volume", "what",
      ],
      customBoard: [
        "agents.*", "leads.check[]", "leads.shoot[]", "name", "nightlyAt", ...under("pages[]", "active", "check", "id", "label", "model", "modelId", "shoot"), "readerAt",
      ],
      customDetail: [
        ...under("card", "duration", "task"), "cardText", "deliverySuggestions[]", ...under("deliverySuggestions[]", "at", "mediaCount", "messageRef", "priceMills"),
        "history[]", ...under("history[]", "actor", "agentKeyId", "at", "changes.reason", "changes.transactionId", "door", "event", "id", "onBehalfOf"),
        "messages[]", ...under("messages[]", "at", "author", "complete", "doneAt", "eventRef", "excerpt", "kind", "ordinal", "part", "retractedAt", "telegramRef"),
        ...["paymentSuggestions[]", "payments[]"].flatMap((list) => [list, ...under(list, "at", "grossMills", "kind", "netMills", "note", "transactionRef")]), "sourceText",
      ],
      finding: [
        "amountMills", "createdAt", "dismissReason", ...fan, "happenedAt", "orderCode", "pageLabel", "quote", "ref", "resolvedAt", "resolvedByKeyId",
        "review.at", "review.code", "review.file.at", "review.file.caption", "review.proof", "review.proofAt", "review.verdict", "source", "status",
      ],
    } as const satisfies Partial<Record<WbKindName, readonly string[]>>;
    for (const [kind, known] of Object.entries(fields) as [keyof typeof fields, readonly string[]][]) {
      for (const reader of [boss, lena, anna]) {
        expect(wirePaths(await rowsOf(reader, kind)).filter((path) => !known.includes(path)), `${reader.user.username} ${kind}`).toEqual([]);
      }
    }

    // Whose rows: a chatter's of the model they work alone, and the customs with no order to nobody who does not resolve them.
    const { orders } = fixture;
    const ofPage = (name: keyof typeof orders) => String(orders[name]);
    const mia = (["shot", "reversed", "recorded", "closed", "cancelled", "atModel", "old"] as const).map(ofPage).sort();
    for (const kind of ["custom", "customDetail"] as const) {
      expect((await rowsOf(anna, kind)).map((row) => row.i).sort()).toEqual(mia);
      expect(await rowsOf(boss, kind)).toHaveLength(Object.keys(orders).length);
      expect((await rowsOf(lena, kind)).map((row) => row.i)).toContain(ofPage("nowhere"));
    }
    expect([await rowsOf(anna, "finding"), await rowsOf(kate, "finding")]).toEqual([[], []]);
    // Another person's name and what they lead are not told.
    const { rows: [stored] } = await query("select doc from wb_rows where kind = 'customBoard'");
    expect(Object.keys((stored as { doc: { names: object } }).doc.names).length).toBeGreaterThan(5);
    const [own] = await rowsOf(anna, "customBoard");
    expect(own!.x).toMatchObject({ name: "Anna P.", leads: { check: [], shoot: [] }, pages: [{ label: "mia-1" }, { label: "mia-of" }] });
  });

  it("show an order of no known page to whoever leads customs, and to nobody else", async (context) => {
    if (!testDb) return context.skip();
    const { boss, lena, rita, anna, kate } = fixture.readers;
    for (const reader of [boss, lena, rita]) expect(codes(await board(reader)), reader.user.username).toContain(code("nowhere"));
    for (const reader of [anna, kate]) {
      expect(codes(await board(reader)), reader.user.username).not.toContain(code("nowhere"));
      expect(await build(customOrderBuilder, { code: code("nowhere") }, reader)).toBeNull();
    }
    // It stands on every page's board of theirs.
    expect(codes(await board(lena, "mia-1"))).toContain(code("nowhere"));
    // A page not theirs is not found, and neither is one that is gone.
    expect(await board(anna, "ada-1")).toBeNull();
    await query("update pages set status = 'deleted' where id = $1", [fixture.pages.ada]);
    await bench.settle();
    expect(await board(boss, "ada-1")).toBeNull();
    await expectNoDifference([boss]);
    await query("update pages set status = 'active' where id = $1", [fixture.pages.ada]);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("bring a given order back to the board when its payment is taken back", async (context) => {
    if (!testDb) return context.skip();
    const { boss } = fixture.readers;
    const shown = async () => (await board(boss))!.orders.find((order) => order.code === code("reversed"));
    expect(await shown()).toMatchObject({ state: "given", burning: true });
    const { rows: [row] } = await query("delete from transactions where transaction_id = 's-2:reversal' returning to_jsonb(transactions) as was");
    await bench.settle();
    expect(await shown()).toBeUndefined();
    // The platform writes it as a sale of its own, which no order holds.
    await query("insert into transactions overriding system value select (jsonb_populate_record(null::transactions, $1::jsonb)).*", [JSON.stringify((row as { was: object }).was)]);
    await bench.settle();
    expect(await shown()).toMatchObject({ state: "given", burning: true });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answer the old addresses where the switch says, letter for letter", async (context) => {
    if (!testDb) return context.skip();
    const { anna } = fixture.readers;
    const password = "anna-password-for-tests";
    await setUserPassword(app, { userId: anna.user.id, password }, { source: "cli" });
    await bench.settle();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    try {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "anna", password } });
      const cookie = String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const get = (url: string) => server.inject({ method: "GET", url: `/api/v1/custom-orders${url}`, headers: { cookie } });
      const same = async (url: string, old: (now: Date) => Promise<object>) => {
        const body: { serverNow: string } = (await get(url)).json();
        expect(body, url).toEqual(JSON.parse(JSON.stringify(await old(new Date(body.serverNow)))));
      };
      await same("", (now) => readCustomOrdersBoard(app, anna, {}, now));
      await same("?pageLabel=mia-1", (now) => readCustomOrdersBoard(app, anna, { pageLabel: "mia-1" }, now));
      await same("/done?days=30", (now) => readCustomOrdersDone(app, anna, { days: 30 }, now));
      await same("/findings", (now) => readCustomFindings(app, anna, now));
      await same(`/${code("shot")}`, (now) => readCustomOrder(app, anna, code("shot"), now));
      for (const url of ["?pageLabel=ada-1", `/${code("held")}`, `/${code("nowhere")}`]) expect((await get(url)).statusCode, url).toBe(404);

      // It was the rows that answered.
      const says = (what: string) => query("update wb_rows set doc = jsonb_set(doc, '{what}', to_jsonb($2::text)) where kind = 'custom' and key = $1", [String(fixture.orders.shot), what]);
      const { order } = (await get(`/${code("shot")}`)).json();
      await says("of the row");
      expect((await get(`/${code("shot")}`)).json()).toMatchObject({ order: { ...order, what: "of the row" } });
      await says(order.what);
    } finally {
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("are still right as time goes, with nothing written", async (context) => {
    if (!testDb) return context.skip();
    const { boss, lena, anna } = fixture.readers;
    const start = bench.now;
    const at = async (ms: number) => {
      bench.now = new Date(start.getTime() + ms);
      await bench.settle();
      await expectNoDifference([boss, lena, anna], `after ${ms / HOUR} h`);
      return (await board(boss))!;
    };
    const shiftOf = (answer: WbCustomOrdersBoard) => answer.orders.find((order) => order.code === code("shot"))!.move!.onShift;
    const now = await at(0);
    expect(shiftOf(now)).toMatchObject({ name: "Zoe P." });
    expect(now).toMatchObject({ changes: { count: 2 }, findings: { agentDismissed: 1 }, done: { given: 1, closed: 1 } });
    // Nobody has been seen on the shift for half an hour.
    expect(shiftOf(await at(26 * MINUTE))).toBeNull();
    // The day of «изменилось само», two weeks of a dismissed finding, thirty days of a closed order and of a sale offered.
    expect((await at(22 * HOUR + 1)).changes.count).toBe(0);
    expect((await at(11 * DAY + 1)).findings.agentDismissed).toBe(0);
    expect((await at(20 * DAY + 1)).done.closed).toBe(0);
    await at(28 * DAY + 8 * HOUR + 1);
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);
});
