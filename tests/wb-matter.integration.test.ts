import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeMatter } from "@agency_hub_core/db";
import { mattersListBuilder, mattersWaitingBuilder } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { mattersListCheck } from "../apps/runtime/src/services/workboard-compare/rows/mattersList.ts";
import { mattersWaitingCheck } from "../apps/runtime/src/services/workboard-compare/rows/mattersWaiting.ts";
import { workboardNavCheck } from "../apps/runtime/src/services/workboard-compare/rows/workboardNav.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WaitingTeams, type WaitingLogin } from "./helpers/workboard-waiting.ts";

// The rows «Ждут вас» is counted of: open matters, whether each kind's source answered, and the custom orders nobody has
// given yet. A matter's money and what it saw of it are the owner's alone; everyone else reads what waits for them.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 240_000;
const KINDS = ["matter", "matterCheck", "waitingOrders"] as const;
/** What the menu is made of beside them: whose it is, their sources, the pages of «Пульс». */
const MENU = [...KINDS, "page", "person", "burst", "presence", "pulse", "pulsePage", "sourceSync", "sourceFan", "sourceTexts", "sourceView", "sourceHealth", "source"];
const HOUR = 3_600_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let teams: WaitingTeams;
let bench: RowsBench;

const viewerOf = async (login: WaitingLogin) => wbViewerOf(app, await teams.reader(login));
const pathsOf = async (login: WaitingLogin, kind: (typeof KINDS)[number]) => wirePaths(await bench.rows(await viewerOf(login), kind));

/** «Ждут вас» of a reader, made of the rows: the titles of what waits for them, what they read besides, the number. */
async function waitingFor(login: WaitingLogin) {
  await bench.settle();
  const viewer = await viewerOf(login);
  return inWbSnapshot(app.db, async (tx) => {
    const list = (await buildFromRows(tx, mattersListBuilder, { limit: 500 }, viewer, bench.now))!.value;
    const count = (await buildFromRows(tx, mattersWaitingBuilder, {}, viewer, bench.now))!.value;
    const titles = (mine: boolean) => list.matters.filter((matter) => matter.mine === mine).map((matter) => matter.title.replace("A matter ", ""));
    return { own: titles(true), others: titles(false), total: count.total, customOrders: count.customOrders };
  });
}

async function fixture(): Promise<void> {
  const { pages, users } = teams;
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
  const lead = { owner: { role: "team_lead" as const }, pageIds: [pages["mia-1"]] };
  await teams.matter("own.lead:both-teams", { ...lead, pageIds: [pages["mia-1"], pages["ada-1"]], object: { type: "client_send", id: "7" }, evidence: { sentAt: ago(9).toISOString() } }, ago(5));
  await teams.matter("own.anna:1", { owner: { userId: users.anna }, pageIds: [pages["mia-2"], pages["mia-1"]], link: "/workboard/reports" }, ago(4));
  await teams.matter("own.money:1", { money: true, evidence: { grossMills: 5_000 } }, ago(3));
  await teams.matter("own.lead:no-page", { owner: { role: "team_lead" } });
  await teams.matter("own.lead:money", { ...lead, money: true });
  await teams.matter("own.anna:money", { owner: { userId: users.anna }, money: true });
  await teams.matter("own.anna2:1", { owner: { userId: users.anna2 } });
  await teams.matter("own.boss:1", { owner: { userId: users.boss } });
  await teams.matter("own.chatter:1", { owner: { role: "chatter" }, pageIds: [pages["mia-1"]] });
  await teams.matter("customs.finding:1", lead);
  await teams.matter("people.access_idle:1");
  await teams.matter("send.held:1", lead);
  await teams.matter("own.closed:1");
  await closeMatter(app.db, { key: "own.closed:1", how: "resolved" }, { door: "system" });
  // One source answers, one failed, one is silent, one is off; an agent's kinds have a line of their own.
  await teams.query(`insert into matter_checks (kind, attempted_at, answered_at, error, applicable) values
    ('publication.draft', now(), now(), null, true), ('send.held', now(), now() - interval '1 hour', 'timeout', true),
    ('page.login_needed', now() - interval '1 hour', now() - interval '1 hour', null, true), ('history.request', now(), now(), null, false),
    ('own.anna', now(), null, 'refused', true), ('own.lead', now(), now() - interval '1 hour', 'refused', true)`);
  // Paid and not given: by its payment, by its state, one of no page; and one nobody has paid.
  await teams.query(`insert into custom_orders (page_id, state, origin) values
    ($1, 'checked', 'workboard'), ($2, 'shot', 'workboard'), (null, 'paid', 'agent'), ($1, 'recorded', 'workboard')`, [pages["mia-1"], pages["ada-1"]]);
  await teams.query(`insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
      gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
    values ($1, 'tx-1', 'tip', 'tip', 'posted', 'ok', 5000, 5000, 4000, now(), 'fansly:rest')`, [pages["mia-1"]]);
  await teams.query("insert into custom_order_payments (transaction_id, order_id) select t.id, o.id from transactions t, custom_orders o where o.state = 'checked'");
  await teams.query(`insert into person_rights (person_id, "right") values ($1, 'submits_shift')`, [teams.people.anna]);
}

describe("the rows of «Ждут вас»", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    teams = await WaitingTeams.found(app);
    await fixture();
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => (KINDS as readonly string[]).includes(kind.kind)));
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const boss = await teams.reader("boss");
    const readers = await Promise.all((["lena", "anna", "anna2", "boris"] as const).map((login) => teams.reader(login)));
    for (const reader of [boss, ...readers, await previewPrincipal(app, boss, teams.users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, reader, { days: 1, now: bench.now }), [mattersListCheck, mattersWaitingCheck]);
      expect(reports.map(({ operation, asked, unanswered, differs, errors }) => ({ operation, asked, unanswered, differs: [...differs], errors })), reader.user.username).toEqual([
        { operation: "mattersList", asked: 3, unanswered: 0, differs: [], errors: [] },
        { operation: "mattersWaiting", asked: 2, unanswered: 0, differs: [], errors: [] },
      ]);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give the menu its number", async (context) => {
    if (!testDb) return context.skip();
    const wide = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => MENU.includes(kind.kind)));
    await wide.settle();
    const boss = await teams.reader("boss");
    const readers = await Promise.all((["lena", "anna", "anna2", "carl", "boris"] as const).map((login) => teams.reader(login)));
    const asked: number[] = [];
    for (const reader of [boss, ...readers, await previewPrincipal(app, boss, teams.users.anna)]) {
      const [report] = await runRowsChecks(await rowsAskOf(app, reader, { days: 1, now: wide.now }), [workboardNavCheck]);
      expect({ unanswered: report!.unanswered, differs: [...report!.differs], errors: report!.errors }, reader.user.username).toEqual({ unanswered: 0, differs: [], errors: [] });
      asked.push(report!.asked);
    }
    // This owner is nobody in the registry: their menu is the old read's.
    expect(asked).toEqual([0, 1, 1, 1, 1, 1, 1]);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const matter = ["evidence.sentAt", "kind", "link", "money", "object", "object.id", "object.type", "openedAt", "owner.kind", "pages[].id", "pages[].label", "title", "unled"];
    const login = ["owner.displayName", "owner.userId", "owner.username"];
    expect(await pathsOf("boss", "matter")).toEqual([...matter, ...login, "evidence.grossMills", "owner.role", "pages[]"].sort());
    expect(await pathsOf("lena", "matter")).toEqual([...matter, "owner.role"].sort());
    expect(await pathsOf("anna", "matter")).toEqual([...matter.filter((path) => !/^(evidence|object)\./.test(path)), ...login, "pages[]"].sort());
    expect(await pathsOf("boris", "matter")).toEqual([]);

    // Of the sources, whoever leads is told of the team lead's, a chatter of those their own matters are of.
    const checks = async (reader: WaitingLogin) => (await bench.rows(await viewerOf(reader), "matterCheck")).map((row) => row.i).sort();
    expect(await pathsOf("boss", "matterCheck")).toEqual(["applicable", "checked", "role"]);
    expect(await checks("boss")).toEqual(expect.arrayContaining(["history.request", "own.anna", "page.login_needed", "people.off_team"]));
    expect(await checks("lena")).toEqual(["own.lead", "send.held"]);
    expect(await checks("anna")).toEqual(["own.anna"]);
    expect(await checks("boris")).toEqual([]);

    const orders = async (reader: WaitingLogin) => (await bench.rows(await viewerOf(reader), "waitingOrders")).map((row) => [row.i, row.x]);
    expect(await orders("boss")).toHaveLength(3);
    expect(await orders("lena")).toEqual([[String(teams.pages["mia-1"]), { orders: 1 }]]);
    expect(await orders("anna")).toEqual([]);
  });

  it("a matter with money reaches nobody but the owner, in no row of theirs", async (context) => {
    if (!testDb) return context.skip();
    const { rows } = await testDb.pool.query("select doc, owner_doc, audience from wb_rows where kind = 'matter' and (doc->>'money')::boolean and not deleted");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.audience).toEqual({ owner: true });
      expect(row.doc).not.toHaveProperty("evidence");
      expect(row.owner_doc).toHaveProperty("evidence");
    }
    expect((await waitingFor("anna")).own).toEqual(["own.anna:1"]);
    expect((await waitingFor("lena")).own).toEqual(["own.lead:both-teams", "customs.finding:1", "send.held:1"]);
  });

  it("the lead who has not signed in yet leads nobody: her team's matters are the owner's until she does", async (context) => {
    if (!testDb) return context.skip();
    const before = await waitingFor("boss");
    await teams.matter("own.lead:nova", { owner: { role: "team_lead" }, pageIds: [teams.pages["nova-1"]] });
    const invited = await waitingFor("boss");
    expect(invited.own).toContain("own.lead:nova");
    expect(invited.total).toBe(before.total + 1);

    // The invitation is opened: the only thing that changes is that her login has a password.
    await teams.query("update users set password_hash = (select password_hash from users where username = 'anna') where username = 'mira'");
    const led = await waitingFor("boss");
    expect(led.others).toContain("own.lead:nova");
    expect(led.total).toBe(before.total);
    expect((await waitingFor("mira")).own).toEqual(["own.lead:nova"]);
  });

  it("the customs line is the acting lead's, and nobody's once a person leads customs", async (context) => {
    if (!testDb) return context.skip();
    const acting = await waitingFor("boss");
    expect([acting.customOrders, (await waitingFor("lena")).customOrders, (await waitingFor("anna")).customOrders]).toEqual([3, 1, 0]);
    await teams.query(`insert into person_rights (person_id, "right") values ($1, 'customs_lead')`, [teams.people.kate]);
    const led = await waitingFor("boss");
    expect([led.customOrders, led.total]).toEqual([0, acting.total - 3]);
    // Kate cannot sign in any more: the line is the acting lead's again.
    await teams.query("update users set disabled_at = now() where id = $1", [teams.users.kate]);
    expect(await waitingFor("boss")).toEqual(acting);
  });

  it("a source that answers again is known at once, and one that falls silent is not known in its time", async (context) => {
    if (!testDb) return context.skip();
    const checkedOf = async (kind: string) => {
      await bench.settle();
      return (await bench.rows(await viewerOf("boss"), "matterCheck")).find((row) => row.i === kind)!.x;
    };
    expect(await checkedOf("send.held")).toMatchObject({ checked: false });
    await teams.query("update matter_checks set attempted_at = $1, answered_at = $1, error = null where kind = 'send.held'", [bench.now]);
    expect(await checkedOf("send.held")).toMatchObject({ checked: true });
    const kept = bench.now;
    try {
      // Asked every minute: three of them and one more, and it is «не проверено».
      bench.now = new Date(kept.getTime() + 4 * 60_000);
      expect(await checkedOf("send.held")).toMatchObject({ checked: true });
      bench.now = new Date(kept.getTime() + 4 * 60_000 + 1);
      expect(await checkedOf("send.held")).toMatchObject({ checked: false });
    } finally {
      bench.now = kept;
      // Every row computed again: the test has gone back in time.
      await teams.query("update wb_kinds set rule_hash = 'another'");
      await bench.settle();
    }
  });

  it.each(["matter", "matterCheck"] as const)("%s: learns of every change", async (kind) => {
    if (!testDb) return;
    expect(await bench.touch(kind)).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("waitingOrders: learns of every change", async (context) => {
    if (!testDb) return context.skip();
    // Nobody the bench tries has the right to lead customs, so their logins move nothing…
    expect(await bench.touch("waitingOrders")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: ["person_logins", "users"], broken: [] });
    // …until one of them has it.
    await teams.query(`insert into person_rights (person_id, "right") values ($1, 'customs_lead')`, [teams.people.lena]);
    expect(await bench.touch("waitingOrders", { only: ["person_logins", "users"] })).toMatchObject({ missed: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);
});
