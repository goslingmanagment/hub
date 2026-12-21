import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { clientMattersResponseSchema, isMatterInfoKind, mattersListResponseSchema, mattersWaitingResponseSchema } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow, openMatter, type MatterOpenInput } from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { issueDeviceTokenForUserId } from "./helpers/device-credentials.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// «Ждут вас» is what waits for the viewer THEMSELF (ecosystem K follow-up): the
// owner reads every matter, but his list's number, the menu, the Home row and the
// extension's icon count only his user's matters, the owner's role and — while
// nobody holds it — the team lead's role. A team lead's and a chatter's counts
// are what they read. «Кастомы» counts the custom orders paid and not given, the
// lead's line.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const PASSWORDS = { boss: "boss-secret", lead: "lead-secret", alice: "alice-secret" } as const;
let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const users: Record<string, number> = {};
const pages: Record<string, number> = {};
const cookies: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function loginCookie(username: keyof typeof PASSWORDS): Promise<string> {
  const login = await server!.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: PASSWORDS[username] } });
  expect(login.statusCode, login.body).toBe(200);
  const header = login.headers["set-cookie"];
  return (Array.isArray(header) ? header[0] : header)!.split(";")[0]!;
}
const asSession = (who: string, url: string) => server!.inject({ method: "GET", url, headers: { cookie: cookies[who]! } });

function matter(key: string, over: Partial<MatterOpenInput>): MatterOpenInput {
  return {
    key, kind: key.slice(0, key.indexOf(":")), source: "agent", title: `Дело ${key}`, object: null, pageIds: [],
    owner: { role: "owner" }, money: false, evidence: {}, link: null, ...over,
  };
}
const SYSTEM = { door: "system" } as const;

/** The «Другие дела» group's count of a session's «Ждут вас»: every matter here is of a kind no package's list names. */
async function otherCount(who: string): Promise<number> {
  const response = await asSession(who, "/api/v1/matters/waiting");
  expect(response.statusCode, response.body).toBe(200);
  return mattersWaitingResponseSchema.parse(response.json()).groups.find((group) => group.id === "other")?.count ?? 0;
}
async function list(who: string) {
  const response = await asSession(who, "/api/v1/matters?kind=own.test");
  expect(response.statusCode, response.body).toBe(200);
  return mattersListResponseSchema.parse(response.json()).matters.map((one) => [one.key, one.mine] as const).sort();
}
async function clientCount(who: string): Promise<number> {
  const response = await server!.inject({ method: "GET", url: "/api/v1/client/matters", headers: { authorization: `Bearer ${tokens[who]!}` } });
  expect(response.statusCode, response.body).toBe(200);
  return clientMattersResponseSchema.parse(response.json()).count;
}

describe("«Ждут вас»: what waits for the viewer themself", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: PASSWORDS.boss }, AUDIT);
    await createUserAccount(app, { username: "alice", role: "chatter" }, AUDIT);
    await setUserPassword(app, { userId: await fixtureUserId(app, "alice"), password: PASSWORDS.alice }, AUDIT);
    await createUserAccount(app, { username: "carol", role: "chatter" }, AUDIT);
    for (const name of ["boss", "alice", "carol"]) users[name] = await fixtureUserId(app, name);
    const model = await createModel(app.db, { slug: "lora", name: "Lora" });
    for (const label of ["lora-1", "lora-2"]) pages[label] = (await createFanslyPage(app.db, { modelId: model!.id, label }))!.id;
    await assignPageToUser(app, { userId: users.alice!, pageLabel: "lora-1" }, AUDIT);

    await openMatter(app.db, matter("own.test:owner-role", { owner: { role: "owner" } }), SYSTEM);
    await openMatter(app.db, matter("own.test:boss", { owner: { userId: users.boss! } }), SYSTEM);
    // Another person's: the one who leads customs.
    await openMatter(app.db, matter("own.test:carol", { owner: { userId: users.carol! } }), SYSTEM);
    await openMatter(app.db, matter("own.test:alice", { owner: { userId: users.alice! } }), SYSTEM);
    await openMatter(app.db, matter("own.test:alice-money", { owner: { userId: users.alice! }, money: true }), SYSTEM);
    await openMatter(app.db, matter("own.test:team-lead", { owner: { role: "team_lead" }, pageIds: [pages["lora-1"]!] }), SYSTEM);

    server = await buildApiServer(app);
    await server.ready();
    for (const name of ["boss", "alice"] as const) cookies[name] = await loginCookie(name);
    for (const name of ["boss", "alice"] as const) tokens[name] = (await issueDeviceTokenForUserId(app, { userId: users[name]!, label: `${name} client` })).token;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("the owner's count is his own, his role's and the team lead's while nobody holds that role; another person's is oversight", async (context) => {
    if (!testDb) return context.skip();
    // Nobody holds the team lead's role: the owner is the acting team lead.
    expect(await otherCount("boss")).toBe(3);
    // His number is the list's: the sum of the Home's chips (the groups), and these own matters are all in them.
    const answer = mattersWaitingResponseSchema.parse((await asSession("boss", "/api/v1/matters/waiting")).json());
    expect(answer.total).toBe(answer.groups.reduce((sum, group) => sum + group.count, 0));
    expect(answer.groups.find((group) => group.id === "other")?.count).toBe(3);
    expect(await clientCount("boss")).toBe(3);
    // He still reads every matter, each said whether it is his.
    expect(await list("boss")).toEqual([
      ["own.test:alice", false], ["own.test:alice-money", false], ["own.test:boss", true], ["own.test:carol", false],
      ["own.test:owner-role", true], ["own.test:team-lead", true],
    ]);
  });

  it("the customs count is the lead's line: the acting team lead's while nobody has «ведёт кастомы», nobody's once a person has it", async (context) => {
    if (!testDb) return context.skip();
    await testDb.pool.query("insert into custom_orders (page_id, state, origin) values ($1, 'paid', 'workboard')", [pages["lora-1"]]);
    const waiting = async () => mattersWaitingResponseSchema.parse((await asSession("boss", "/api/v1/matters/waiting")).json());
    // Nobody leads customs and nobody holds the team lead's role: the owner's line of «Кастомы», counted.
    const acting = await waiting();
    expect(acting.customOrders).toBe(1);
    expect(acting.groups.find((group) => group.id === "customs")).toMatchObject({ count: 1, to: "/waiting#customs", product: "workboard" });
    const withRow = acting.total;

    // A person leads customs: the count is nobody's — in no group and no number of the owner's.
    const person = await testDb.pool.query(
      "insert into people (code, display_name, kind, role, state, origin) values ('carol', 'Кэрол', 'human', 'chatter', 'working', 'owner') returning id",
    );
    await testDb.pool.query("insert into person_logins (user_id, person_id) values ($1, $2)", [users.carol, person.rows[0].id]);
    await testDb.pool.query("insert into person_rights (person_id, \"right\") values ($1, 'customs_lead')", [person.rows[0].id]);
    const led = await waiting();
    expect(led.customOrders).toBe(0);
    expect(led.groups.find((group) => group.id === "customs")?.count ?? 0).toBe(0);
    expect(led.total).toBe(withRow - 1);
    // The lead's matters are oversight for the owner, under the person's name.
    const lines = mattersListResponseSchema.parse((await asSession("boss", "/api/v1/matters?kind=own.test")).json()).matters;
    expect(lines.find((one) => one.key === "own.test:carol")?.owner).toMatchObject({ kind: "user", username: "carol", displayName: "Кэрол" });

    await testDb.pool.query("delete from person_rights where person_id = $1", [person.rows[0].id]);
    expect((await waiting()).groups.find((group) => group.id === "customs")).toMatchObject({ count: 1 });
  });

  it("once someone leads the model's team, its team lead matters leave the owner's count; a team lead's and a chatter's counts are what they read", async (context) => {
    if (!testDb) return context.skip();
    const aliceBefore = await clientCount("alice");
    await createUserAccount(app, { username: "lead", role: "team_lead", password: PASSWORDS.lead }, AUDIT);
    users.lead = await fixtureUserId(app, "lead");
    await assignPageToUser(app, { userId: users.lead, pageLabel: "lora-1" }, AUDIT);
    // Holding the role is a record (0415): the lead leads Lora's team, so Lora's team lead matters are theirs.
    const leadPerson = await insertPersonRow(app.db, {
      code: "lead", displayName: "Lead", kind: "human", role: "team_lead", state: "working", leftOn: null, telegramUserId: null,
      telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
    });
    await insertPersonLogin(app.db, { personId: leadPerson.id, userId: users.lead, linkedByUserId: null });
    await testDb.pool.query("insert into team_roles (person_id, model_id, kind) select $1, id, 'lead' from models where slug = 'lora'", [leadPerson.id]);
    cookies.lead = await loginCookie("lead");

    expect(await otherCount("boss")).toBe(2);
    expect(await clientCount("boss")).toBe(2);
    expect((await list("boss")).find(([key]) => key === "own.test:team-lead")).toEqual(["own.test:team-lead", false]);

    expect(await otherCount("lead")).toBe(1);
    // A team lead's own matter of a group the owner's rows were alone in: the list shows it, so the number counts it.
    await openMatter(app.db, matter("contentops.test:lead", { owner: { role: "team_lead" }, pageIds: [pages["lora-1"]!] }), SYSTEM);
    const lead = mattersWaitingResponseSchema.parse((await asSession("lead", "/api/v1/matters/waiting")).json());
    // «Кастомы» is the lead's line now — the order of lora-1 above, paid and not given, read from the orders themselves.
    // Held sends: «не проверено» (the mirror of package D has not run yet), never a zero.
    expect(lead.customOrders).toBe(1);
    expect(lead.groups.map((group) => [group.id, group.count, group.checked])).toEqual([
      ["customs", 1, true], ["held", 0, false], ["content", 1, true], ["other", 1, true],
    ]);
    expect(lead.failed).toEqual(["held"]);
    // A team lead's number is what their list shows: every own matter that waits, by the list's groups, and the one
    // line of the custom orders with its count.
    const leadList = mattersListResponseSchema.parse((await asSession("lead", "/api/v1/matters")).json()).matters;
    expect(lead.total).toBe(leadList.filter((one) => one.mine && !isMatterInfoKind(one.kind)).length + lead.customOrders);
    expect(lead.total).toBe(lead.groups.reduce((sum, group) => sum + group.count, 0));
    expect(await list("lead")).toEqual([["own.test:team-lead", true]]);
    expect(await list("alice")).toEqual([["own.test:alice", true]]);
    expect(await clientCount("alice")).toBe(1);
    expect(aliceBefore).toBe(1);
  });

  it("keeps a sale claim ahead of a backlog of possible customs without losing real orders", async (context) => {
    if (!testDb) return context.skip();
    const own = { owner: { userId: users.alice! }, source: "server" as const };
    const earlier = new Date(Date.now() - 3 * 86_400_000);
    await openMatter(app.db, matter("custom.finding:1", own), SYSTEM, earlier);
    await openMatter(app.db, matter("sale.claim:1", own), SYSTEM, new Date(earlier.getTime() + 1));
    await openMatter(app.db, matter("custom.give_on_shift:1", own), SYSTEM, new Date(earlier.getTime() + 2));

    const inbox = mattersListResponseSchema.parse((await asSession("alice", "/api/v1/matters?view=inbox&limit=2")).json());
    expect(inbox.matters.map((row) => row.key)).toEqual(["sale.claim:1", "custom.give_on_shift:1"]);
    expect(inbox.kinds.find((row) => row.kind === "custom.finding")?.open).toBe(1);
    const badge = mattersWaitingResponseSchema.parse((await asSession("alice", "/api/v1/matters/waiting?view=inbox")).json());
    const all = mattersWaitingResponseSchema.parse((await asSession("alice", "/api/v1/matters/waiting")).json());
    expect(badge.total).toBe(all.total - 1);
    expect(badge.groups.find((group) => group.id === "customs")?.count).toBe(1);
    expect(badge.groups.find((group) => group.id === "questions")?.count).toBe(1);
  });
});
