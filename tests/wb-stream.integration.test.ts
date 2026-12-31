import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { WORKBOARD_LIVE_TOPICS, type WorkboardLiveResponse } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow } from "@agency_hub_core/db";
import { parseWbCursor, type WbEvent, type WbRowsAnswer, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, issueDeviceTokenWithPassword, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { PREVIEW_HEADER } from "../apps/runtime/src/services/workboard-preview.ts";
import { streamWorkboard } from "../packages/contracts/src/sdk-runtime.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// The door of Workboard's rows over real sockets: who gets which rows, that what changed after a cursor comes once and in
// order whatever breaks on the way, and that whoever lost a right is told at once. The projector steps by hand here.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "stream-of-rows-secret-1";
const ROWS = "/api/v1/workboard/rows";
const STREAM = "/api/v1/workboard/stream";

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>>;
let bench: RowsBench;
let base = "";
const cookies: Record<string, string> = {};
const users: Record<string, number> = {};
let device = "";
let closed = false;
let names = 0;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const get = (who: string, path: string, headers: Record<string, string> = {}) => server.inject({ method: "GET", url: path, headers: { cookie: cookies[who]!, ...headers } });
const asChatGoose = (path: string) => server.inject({ method: "GET", url: path, headers: { authorization: `Bearer ${device}` } });
const labels = (answer: { rows: { k: string; x: unknown }[] }) => answer.rows.flatMap((row) => (row.k === "page" ? [(row.x as { label: string }).label] : [])).sort();

async function signIn(username: string) {
  const response = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: PASSWORD } });
  expect(response.statusCode, response.body).toBe(200);
  cookies[username] = String([response.headers["set-cookie"]].flat()[0]).split(";")[0]!;
}

/** The rows a person holds, and the place their stream goes on from. */
async function held(who: string, headers: Record<string, string> = {}) {
  const response = await get(who, `${ROWS}?tier=1`, headers);
  expect(response.statusCode, response.body).toBe(200);
  const answer = response.json<WbRowsAnswer>();
  const { cursor, epoch, rights, schema, build, cut } = answer;
  return { answer, from: { cursor, epoch, rights, schema, build, cut } };
}

type From = Awaited<ReturnType<typeof held>>["from"];
const query = (from: Partial<From>) => new URLSearchParams(Object.entries(from).map(([name, value]) => [name, String(value)])).toString();
/** The stream's JSON form. */
const asked = async (who: string, from: Partial<From>, wait = 0) => (await get(who, `${STREAM}?wait=${wait}&${query(from)}`)).json<{ events: WbEvent[] }>().events;

/** A tab's stream, over a socket. */
const listen = (who: string, from: Partial<From> = {}, headers: Record<string, string> = {}) => listenWith({ cookie: cookies[who]!, ...headers }, from);
async function listenWith(headers: Record<string, string>, from: Partial<From> & { scope?: "narrow" }) {
  const events: WbEvent[] = [];
  let over = false;
  const handle = streamWorkboard({ baseUrl: base, headers }, { query: from, onEvent: (event) => { events.push(event); } });
  void handle.done.catch(() => undefined).finally(() => { over = true; });
  const until = async <T extends WbEvent["t"]>(t: T, test: (event: Extract<WbEvent, { t: T }>) => boolean = () => true, timeout = 5_000) =>
    vi.waitFor(() => {
      const found = events.find((event): event is Extract<WbEvent, { t: T }> => event.t === t && test(event as never));
      if (found === undefined) throw new Error(`No ${t} among ${JSON.stringify(events)}`);
      return found;
    }, { timeout, interval: 10 });
  await vi.waitFor(() => { if (events.length === 0) throw new Error("The stream says nothing"); }, { timeout: 5_000, interval: 10 });
  return { events, until, close: handle.close, over: () => vi.waitFor(() => { expect(over).toBe(true); }, { timeout: 2_000, interval: 10 }) };
}

const framesOf = (events: readonly WbEvent[]) => events.filter((event) => event.t === "rows");
/** Of the pages, by revision: within one frame the order says nothing, and a person's row moves with the quarter of an hour. */
const changesOf = (events: readonly WbEvent[]) =>
  framesOf(events).flatMap((frame) => frame.changes.filter((change) => change.k === "page")).sort((left, right) => left.r - right.r);
const nameOf = (change: unknown) => (change as { x?: { displayName?: string } }).x?.displayName;
const named = (name: string) => (frame: { changes: readonly unknown[] }) => frame.changes.some((change) => nameOf(change) === name);
const workOf = (cursor: unknown) => parseWbCursor(String(cursor))!.work;

/** Somebody renames a page; the name. */
async function rename(label: string): Promise<string> {
  const name = `Name ${names += 1}`;
  await q("update pages set display_name = $1 where label = $2", [name, label]);
  await bench.settle();
  return name;
}

describe("Workboard's rows on the wire", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb, { databaseUrl: testDb.connectionString });
    const [ada, mia] = [await createModel(app.db, { slug: "ada", name: "Ada" }), await createModel(app.db, { slug: "mia", name: "Mia" })];
    await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" });
    await createFanslyPage(app.db, { modelId: ada!.id, label: "ada-1" });
    await createUserAccount(app, { username: "boss", role: "owner", password: PASSWORD }, { source: "cli" });
    for (const username of ["anna", "bella"]) {
      users[username] = (await createUserAccount(app, { username, role: "chatter" }, { source: "cli" })).id;
      await setUserPassword(app, { userId: users[username], password: PASSWORD }, { source: "cli" });
      await assignPageToUser(app, { userId: users[username], pageLabel: "mia-1" }, { source: "cli" });
      const person = await insertPersonRow(app.db, {
        code: `p-${username}`, displayName: username, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
        telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
      });
      await insertPersonLogin(app.db, { personId: person.id, userId: users[username], linkedByUserId: null });
    }
    server = await buildApiServer(app);
    await server.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    for (const username of ["boss", "anna", "bella"]) await signIn(username);
    device = (await issueDeviceTokenWithPassword(app, { username: "anna", password: PASSWORD, label: "Firefox", clientVersion: null, clientProfile: "chat-extension" })).token;
    bench = new RowsBench(testDb.pool);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (!closed) await server?.close();
    await testDb?.stop();
  });

  it("are absent until they are computed", async (context) => {
    if (!testDb) return context.skip();
    expect((await get("boss", `${ROWS}?tier=1`)).statusCode).toBe(200);
    // Nothing is computed yet: the part is named as one Hub does not have.
    expect((await get("boss", `${ROWS}?need=page`)).json()).toMatchObject({ rows: [], sets: [], absent: [{ kind: "page" }], more: null });
    await bench.settle();
    expect((await get("boss", `${ROWS}?need=page`)).json()).toMatchObject({ sets: [{ kind: "page" }], absent: [], more: null });
  });

  it("are each reader's own", async (context) => {
    if (!testDb) return context.skip();
    const [boss, anna] = [await held("boss"), await held("anna")];
    expect([labels(boss.answer), labels(anna.answer)]).toEqual([["ada-1", "mia-1"], ["mia-1"]]);
    expect(boss.from.rights).not.toBe(anna.from.rights);
    // «Глазами чаттера» is the chatter's own answer, rows and stream.
    const eyes = { [PREVIEW_HEADER]: String(users.anna) };
    const preview = await held("boss", eyes);
    expect([preview.answer.rows, preview.answer.viewer, preview.from.rights]).toEqual([anna.answer.rows, anna.answer.viewer, anna.from.rights]);
    const seen = await listen("boss", preview.from, eyes);
    const [theirs, hers] = [await rename("ada-1"), await rename("mia-1")];
    await seen.until("rows", named(hers));
    expect(JSON.stringify(seen.events)).not.toContain(theirs);
    seen.close();
    for (const bad of ["", "?need=nonsense", "?need=page;days=x", "?more=x"]) expect((await get("boss", `${ROWS}${bad}`)).statusCode, bad).toBe(400);
  });

  it("give ChatGoose what its frame is made of, and nothing else", async (context) => {
    if (!testDb) return context.skip();
    for (const path of [`${ROWS}?tier=1`, `${ROWS}?need=page`, STREAM]) expect((await asChatGoose(path)).statusCode, path).toBe(403);
    const narrow = await asChatGoose(`${ROWS}?scope=narrow`);
    expect(narrow.statusCode, narrow.body).toBe(200);
    // With no order and no report yet: her one page and the «Кастомы» of it, not a row more.
    const rows = narrow.json<{ rows: WireRow[] }>().rows.filter(({ k }) => k !== "sourceHealth");
    expect(narrow.json()).toMatchObject({ viewer: { owner: false } });
    expect(rows).toMatchObject([{ k: "page", x: { label: "mia-1" } }, { k: "customBoard", x: { name: "anna", pages: [{ label: "mia-1" }] } }]);
    expect((await asChatGoose(`${STREAM}?scope=narrow`)).statusCode).toBe(200);
  });

  it("go on from the cursor of the answer: every change once, in order, in both forms", async (context) => {
    if (!testDb) return context.skip();
    const { from } = await held("boss");
    // Changed between the answer and the stream: told first.
    const before = await rename("mia-1");
    const tab = await listen("boss", from);
    expect(tab.events[0]).toMatchObject({ t: "hello", cursor: from.cursor, epoch: from.epoch });
    await tab.until("rows", named(before));
    const after = [await rename("mia-1"), await rename("ada-1")];
    await tab.until("rows", named(after[1]!));
    // A notification says «look», whatever is in it: with nothing new nobody is told anything.
    const said = tab.events.length;
    for (let again = 0; again < 3; again += 1) await q("select pg_notify('wb_rows', 'work:1')");
    await sleep(200);
    expect(tab.events.slice(said).filter((event) => event.t !== "beat")).toEqual([]);

    const frames = framesOf(tab.events);
    expect(frames.map((frame) => frame.prev)).toEqual([from.cursor, ...frames.slice(0, -1).map((frame) => frame.cursor)]);
    expect(changesOf(tab.events).map(nameOf)).toEqual([before, ...after]);
    const events = await asked("boss", from);
    // The same rows at the same revisions; of two changes of one row nobody was told of between, the last one.
    expect(changesOf(events)).toEqual(changesOf(tab.events).filter((change) => nameOf(change) !== before));
    expect([events[0], framesOf(events).at(-1)!.cursor, events.at(-1)]).toMatchObject([{ t: "hello", cursor: from.cursor }, frames.at(-1)!.cursor, { t: "beat", cursor: frames.at(-1)!.cursor }]);

    // A question that waits is answered by the change, not by the clock and not before it.
    const { from: now } = await held("boss");
    const waiting = asked("boss", now, 20);
    await sleep(300);
    const later = await rename("mia-1");
    expect(framesOf(await waiting).some(named(later))).toBe(true);
    tab.close();
  });

  it("say which topics changed to a page and an extension that know of no stream", async (context) => {
    if (!testDb) return context.skip();
    const told = async (answer: ReturnType<typeof get>) => {
      const response = await answer;
      expect(response.statusCode, response.body).toBe(200);
      return response.json<WorkboardLiveResponse>();
    };
    const tab = (who: string, since?: string, wait = 0) =>
      told(get(who, `/api/v1/workboard/live?wait=${wait}${since === undefined ? "" : `&since=${encodeURIComponent(since)}`}`));
    const goose = (since: string) => told(asChatGoose(`/api/v1/shift-reports/live?since=${encodeURIComponent(since)}`));

    const [boss, anna] = [await tab("boss"), await tab("anna")];
    expect([boss.changed, anna.changed]).toEqual([[], []]);
    // Another's rights, and the cursor of the print of the database: nobody knows what changed since.
    for (const since of [boss.cursor, "a.b.c.d.e.f.g.h"]) expect((await goose(since)).changed).toEqual(WORKBOARD_LIVE_TOPICS);
    const chat = (await goose("x")).cursor;
    expect((await goose(chat)).changed).toEqual([]);
    await rename("ada-1");
    const [bossNow, annaNow] = [await tab("boss", boss.cursor), await tab("anna", anna.cursor)];
    expect([bossNow.changed, annaNow.changed, (await goose(chat)).changed]).toEqual([["people"], [], []]);
    const waiting = tab("anna", annaNow.cursor, 20);
    await sleep(300);
    await rename("mia-1");
    expect((await waiting).changed).toEqual(["people"]);
    expect((await goose(chat)).changed).toEqual(["people"]);
  });

  it("lose nothing when a connection breaks: the tab's, the one that hears, the database's", async (context) => {
    if (!testDb) return context.skip();
    const { from } = await held("boss");
    const first = await listen("boss", from);
    const one = await rename("mia-1");
    await first.until("rows", named(one));
    const { cursor } = framesOf(first.events).at(-1)!;
    first.close();
    const two = await rename("ada-1");
    const second = await listen("boss", { ...from, cursor });
    await second.until("rows", named(two));
    expect(changesOf(second.events)).toHaveLength(1);

    await q("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'agency-hub-workboard-stream' and datname = current_database()");
    const three = await rename("mia-1");
    await second.until("rows", named(three), 10_000);

    // The lanes are not running here: that alone is not to be the silence the beats speak of.
    await q("update wb_state set beat_at = now() + interval '1 day'");
    const broken = vi.spyOn(app.db, "transaction").mockRejectedValue(new Error("the database is away"));
    const four = await rename("mia-1");
    const told = second.events.length;
    // The beats go on, and say that nothing is known.
    await second.until("beat", (beat) => second.events.indexOf(beat) >= told && beat.dirtyMs.work > 4_000, 15_000);
    expect(framesOf(second.events).some(named(four))).toBe(false);
    broken.mockRestore();
    await second.until("rows", named(four));
    const frames = framesOf(second.events);
    expect(frames.map((frame) => frame.prev)).toEqual([cursor, ...frames.slice(0, -1).map((frame) => frame.cursor)]);
    second.close();
  }, 60_000);

  it("are asked for anew when they cannot be gone on from", async (context) => {
    if (!testDb) return context.skip();
    const { from } = await held("boss");
    const said = async (other: Partial<From>) => (await asked("boss", { ...from, ...other })).slice(1).filter((event) => event.t !== "beat");
    expect(await said({})).toEqual([]);
    expect(await said({ epoch: "another" })).toEqual([{ t: "resync", why: "epoch" }]);
    // Of a database that was put back to an earlier moment.
    expect(await said({ cursor: "c:999999.w:999999" })).toEqual([{ t: "resync", why: "epoch" }]);
    expect(await said({ cut: "another" })).toEqual([{ t: "resync", why: "kinds" }]);
    expect(await said({ rights: "another" })).toEqual([{ t: "resync", why: "rights" }]);
    expect(await said({ schema: 999 })).toMatchObject([{ t: "upgrade", compatible: false }]);
    expect((await asked("boss", { ...from, schema: 999, rights: "another" })).map((event) => event.t)).toEqual(["revoke", "hello", "upgrade"]);
    // The old release served every kind. One is temporarily missing from the new one, but the grants are unchanged.
    await q("update wb_kinds set schema = schema + 1 where kind = 'pulsePage'");
    try {
      expect((await asked("boss", { ...from, schema: 999 })).map((event) => event.t)).toEqual(["hello", "upgrade"]);
    } finally {
      await q("update wb_kinds set schema = schema - 1 where kind = 'pulsePage'");
    }
    expect(await said({ build: "another" })).toMatchObject([{ t: "upgrade", compatible: true }]);
    await q("update wb_state set floor_rev = rev where lane = 'work'");
    expect(await said({ cursor: "c:0.w:0" })).toEqual([{ t: "resync", why: "floor" }]);
    await q("update wb_state set floor_rev = 0");
  });

  it("bring a tab that kept them up to date by one answer, of the kinds it holds alone", async (context) => {
    if (!testDb) return context.skip();
    const { from } = await held("anna");
    const since = async (who: string, other: Partial<From> = {}) => {
      const { cursor, epoch, rights } = { ...from, ...other };
      const response = await get(who, `${ROWS}?${query({ epoch, rights })}&since=${cursor}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<WbRowsAnswer>();
    };
    expect(await since("anna")).toMatchObject({ rows: [], sets: [], more: null, changes: [] });
    // More rows than the stream tells of at once, of a kind no tab holds, with the word that one of them left her.
    const like = (kind: string, key: string, n: number, doc: string, deleted = false) => q(`
      insert into wb_rows (kind, key, lane, page_id, rev, doc, audience, content_hash, rule_hash, computed_at, deleted)
      select $1::text, $2::text || n, 'work', page_id, (select rev + 1 from wb_state where lane = 'work'), $3::jsonb, audience, '', '', now(), $4::boolean
        from wb_rows, generate_series(1, $5::int) n where kind = 'page' and doc ->> 'label' = 'mia-1'`, [kind, key, doc, deleted, n]);
    await like("report", "x", 5_100, "{}");
    await like("gone", "xr", 1, JSON.stringify({ k: "report", i: "7" }));
    await q("update wb_state set rev = rev + 1 where lane = 'work'");
    expect(await asked("anna", from)).toContainEqual({ t: "resync", why: "too_many" });
    const quiet = await since("anna");
    expect([quiet.changes, workOf(quiet.cursor)]).toEqual([[], workOf(from.cursor) + 1]);
    await q("delete from wb_rows where key like 'x%'");

    const [hers, theirs] = [await rename("mia-1"), await rename("ada-1")];
    await like("page", "xp", 1, "{}", true);
    // A row that went to other readers.
    await like("gone", "xg", 1, JSON.stringify({ k: "page", i: "left" }));
    await q("update wb_state set rev = rev + 1 where lane = 'work'");
    const { changes, cursor } = await since("anna");
    const pages = changes!.filter(({ k }) => k === "page");
    expect(pages.flatMap((change) => nameOf(change) ?? [])).toEqual([hers]);
    expect(pages.filter((change) => "del" in change).sort((left, right) => left.i.localeCompare(right.i))).toEqual(["left", "xp1"].map((i) => ({ k: "page", i, r: workOf(cursor), del: 1 })));
    expect(JSON.stringify(changes)).not.toContain(theirs);
    await q("delete from wb_rows where key like 'x%'");

    for (const other of [{ epoch: "another" }, { rights: "another" }, { cursor: "c:999999.w:999999" as const }]) expect(await since("anna", other)).toMatchObject({ changes: null });
    // Another's copy, whatever is said of whose it is.
    expect(await since("bella")).toMatchObject({ changes: null });
    await q("update wb_state set floor_rev = rev where lane = 'work'");
    expect(await since("anna")).toMatchObject({ changes: null });
    await q("update wb_state set floor_rev = 0");
    expect((await get("anna", `${ROWS}?scope=narrow&since=${from.cursor}`)).statusCode).toBe(400);
    expect((await asChatGoose(`${ROWS}?since=${from.cursor}`)).statusCode).toBe(403);
  }, 60_000);

  it("name the place of a write to a ChatGoose that listens, and to no other", async (context) => {
    if (!testDb) return context.skip();
    const ask = () => server.inject({
      method: "POST", url: "/api/v1/team/questions", headers: { authorization: `Bearer ${device}` },
      payload: { pageLabel: "mia-1", kind: "discount_over_50", text: "May I?", door: "extension" },
    });
    // Its released versions read no rows: they wait for none.
    const released = await ask();
    expect(released.statusCode, released.body).toBe(200);
    expect(released.headers["x-wb-cursor"]).toBeUndefined();
    const goose = await listenWith({ authorization: `Bearer ${device}` }, { scope: "narrow" });
    expect(parseWbCursor(String((await ask()).headers["x-wb-cursor"]))).not.toBeNull();
    goose.close();
  });

  it("are taken away with the right to them", async (context) => {
    if (!testDb) return context.skip();
    const anna = await listen("anna", (await held("anna")).from);
    const bella = await listen("bella", (await held("bella")).from);
    await q("delete from user_page_assignments where user_id = $1", [users.anna]);
    // The change of grant itself must wake the feed before any projected row moves.
    const [{ id }] = (await q("select id from pages where label = 'mia-1'")).rows as [{ id: unknown }];
    expect(await anna.until("revoke")).toEqual({ t: "revoke", what: { pages: [Number(id)] } });
    await rename("mia-1");
    expect(await anna.until("resync")).toEqual({ t: "resync", why: "rights" });
    await anna.over();
    expect(anna.events.some((event) => event.t === "rows" && event.changes.some((change) =>
      change.k === "page" && change.i === String(id) && !("del" in change)))).toBe(false);
    expect(labels((await held("anna")).answer)).toEqual([]);

    // Signed out in another tab of the same browser.
    expect(bella.events.some((event) => event.t === "resync")).toBe(false);
    await server.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie: cookies.bella! } });
    expect(await bella.until("revoke", () => true, 1_000)).toEqual({ t: "revoke", what: "all" });
    await bella.over();
    expect((await get("bella", `${ROWS}?tier=1`)).statusCode).toBe(401);
  });

  it("show whoever writes their own write at once", async (context) => {
    if (!testDb) return context.skip();
    const write = (name: string) => server.inject({ method: "PATCH", url: "/api/v1/admin/models/mia", headers: { cookie: cookies.boss! }, payload: { name } });
    const { from } = await held("boss");
    // Nobody computes: the answer does not wait for ever, and names the place its rows are to come at.
    const alone = await write("Mia two");
    expect(alone.statusCode, alone.body).toBe(200);
    expect(alone.headers).toMatchObject({ "x-wb-pending": "1" });
    expect(framesOf(await asked("boss", from))).toEqual([]);
    await bench.settle();
    expect(workOf((await held("boss")).from.cursor)).toBeGreaterThanOrEqual(workOf(alone.headers["x-wb-cursor"]));

    let over = false;
    const computing = (async () => { while (!over) { await bench.settle(); await sleep(20); } })();
    try {
      // A slow machine may be late once: then the answer says so, and that was seen above.
      const own = await vi.waitFor(async () => {
        const name = `Mia ${names += 1}`;
        const { headers } = await write(name);
        expect(headers["x-wb-pending"]).toBeUndefined();
        return { name, cursor: headers["x-wb-cursor"] };
      }, { timeout: 5_000 });
      const { answer } = await held("boss");
      expect(workOf(answer.cursor)).toBeGreaterThanOrEqual(workOf(own.cursor));
      expect(answer.rows.map((row) => (row.x as { model?: { name: string } }).model?.name)).toContain(own.name);
    } finally {
      over = true;
      await computing;
    }
  });

  it("come in portions of one moment, and too many changes at once are asked for anew", async (context) => {
    if (!testDb) return context.skip();
    const tab = await listen("boss", (await held("boss")).from);
    await q(`insert into wb_rows (kind, key, lane, page_id, rev, doc, audience, content_hash, rule_hash, computed_at)
      select 'page', 'x' || lpad(n::text, 5, '0'), 'work', page_id, (select rev + 1 from wb_state where lane = 'work'), doc || jsonb_build_object('label', 'x' || n), audience, '', '', now()
        from wb_rows, generate_series(1, 5100) n where kind = 'page' and doc ->> 'label' = 'mia-1'`);
    await q("update wb_state set rev = rev + 1 where lane = 'work'");
    await q("select pg_notify('wb_rows', 'work:1')");
    expect(await tab.until("resync")).toEqual({ t: "resync", why: "too_many" });

    const keys: string[] = [];
    const cursors = new Set<string>();
    let more: string | null = null;
    let portions = 0;
    do {
      const portion: WbRowsAnswer = (await get("boss", `${ROWS}?${more === null ? "need=page" : `more=${more}`}`)).json();
      expect(portion.rows.length).toBeLessThanOrEqual(2_000);
      // Whole is said of a part with its last row.
      expect(portion.sets.length > 0).toBe(portion.more === null);
      keys.push(...portion.rows.map((row) => row.i));
      cursors.add(portion.cursor);
      more = portion.more;
      portions += 1;
      // What changes between two portions does not move the place the stream starts from.
      if (portions === 1) await rename("ada-1");
    } while (more !== null);
    expect([portions > 2, keys.length, new Set(keys).size, cursors.size]).toEqual([true, 5_102, 5_102, 1]);
    await q("delete from wb_rows where key like 'x%'");
  }, 60_000);

  it("keep a session to four streams, and end every stream when the process does", async (context) => {
    if (!testDb) return context.skip();
    const { from } = await held("boss");
    const tabs = [];
    for (let tab = 0; tab < 4; tab += 1) tabs.push(await listen("boss", from));
    const fifth = await listen("boss", from);
    expect(await fifth.until("bye")).toEqual({ t: "bye", retryMs: 5_000 });
    // One more question without a wait takes no place.
    expect((await asked("boss", from)).map((event) => event.t)).toEqual(["hello", "beat"]);
    tabs.pop()!.close();
    const sixth = await vi.waitFor(async () => {
      const tab = await listen("boss", from);
      expect(tab.events[0]!.t === "hello" && tab.events.every((event) => event.t !== "bye")).toBe(true);
      return tab;
    }, { timeout: 2_000, interval: 50 });
    sixth.close();

    closed = true;
    const closing = server.close();
    for (const tab of tabs) {
      expect(await tab.until("bye")).toEqual({ t: "bye", retryMs: 1_000 });
      await tab.over();
    }
    // Every stream is over. Node's `fetch` keeps a connection it never used after one it cut, and a server waits for that.
    server.server.closeAllConnections();
    await closing;
  }, 60_000);
});
