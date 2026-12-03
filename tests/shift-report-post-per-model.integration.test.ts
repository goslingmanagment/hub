import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema } from "@agency_hub_core/contracts";
import { assignUserToPage, createFanslyPage, createModel, ensureHandin, insertHandinVersion, type HandinVersionLine } from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { syncCheckMatters } from "../apps/runtime/src/services/shift-handin-check.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { handInAndConfirm, editingSession } from "./helpers/shift-report-hand-in.ts";

// «Скопировать пост» on a shift of two models (final review of the «Отчёт» board, the third reader's №2): «Отчётность»
// takes one post per model — the ledger's post reader reads the first model of a text and drops the rest — so the board
// copies each model's post by its own button and remembers each copy. A counted report of the board changes only by
// one line's quiet version (the sale game): «Пост изменился» is said of no model, and no matter asks to fix a post.
// Money: required (a joined text loses the second model's money).
//
// anna works ari-1 and lilly-1 (two models) from 6 to 1 hours ago.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const HOUR_MS = 3_600_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
const pages: Record<string, number> = {};
let anna = 0;
let shift = 0;
let refs = 0;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const rawSession = (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
const asSession = editingSession(rawSession);

async function sale(label: string, net: number, minutesAgo: number): Promise<number> {
  refs += 1;
  const inserted = await q(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, 'tip', 'tip', 'posted', 'ok', $3, $3, $4, 1000, now() - make_interval(mins => $5::int), 'fansly:rest', 'USD') returning id`,
    [pages[label], `tx-post-model-${refs}`, net + 1_000, net, minutesAgo],
  );
  const now = new Date();
  await refreshSaleHomes(app.db, { from: new Date(now.getTime() - 48 * HOUR_MS), to: now, now });
  return Number(inserted.rows[0].id);
}

async function read() {
  const got = await rawSession("anna", "GET", `/api/v1/shift-reports/${shift}`);
  expect(got.statusCode, got.body).toBe(200);
  return shiftReportResponseSchema.parse(got.json());
}

describe("«Скопировать пост» on a shift of two models", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, { source: "cli" });
    await createUserAccount(app, { username: "anna", role: "chatter" }, { source: "cli" });
    anna = await fixtureUserId(app, "anna");
    await setUserPassword(app, { userId: anna, password: "anna-password-for-tests" }, { source: "cli" });
    for (const [slug, name, label] of [["ari", "Ари", "ari-1"], ["lilly", "Лилли", "lilly-1"]] as const) {
      const model = await createModel(app.db, { slug, name });
      pages[label] = (await createFanslyPage(app.db, { modelId: model!.id, label }))!.id;
      await assignUserToPage(app.db, anna, pages[label]!);
    }
    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    const created = await asSession("boss", "POST", "/api/v1/admin/people", {
      code: "anna", displayName: "anna", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [anna] },
    });
    expect(created.statusCode, created.body).toBe(200);
    await q("update person_rights set granted_at = now() - interval '30 days'");
    // anna's work on both pages: every minute from 6 to 1 hours ago, a message every three minutes on each.
    let base = 9_600_000_000;
    for (const label of ["ari-1", "lilly-1"]) {
      await q(
        `insert into chatter_activity_minutes (user_id, page_id, minute, input)
         select $1, $2, minute, true from generate_series(date_trunc('minute', now() - interval '6 hours'), date_trunc('minute', now() - interval '1 hour'), interval '1 minute') minute`,
        [anna, pages[label]],
      );
      await q(
        `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
         select 'fansly', $1, ($3::bigint + n)::text, '7700000088', $2, 'fansly-extension', false, false, now() - interval '6 hours' + interval '3 minutes' * n, 'hand'
         from generate_series(0, 99) n`,
        [pages[label], anna, base],
      );
      base += 1_000;
    }
    const startedAt = new Date(Date.now() - 6.5 * HOUR_MS);
    shift = Number((await q(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
       values ($1, 'closed', $2::timestamptz, now() - interval '30 minutes', 300, 200, $3::date, $4::jsonb) returning id`,
      [anna, startedAt.toISOString(), new Date(startedAt.getTime() + 3 * HOUR_MS).toISOString().slice(0, 10), JSON.stringify([
        { pageLabel: "ari-1", activeMinutes: 300, messages: 100, salesFrom: startedAt.toISOString() },
        { pageLabel: "lilly-1", activeMinutes: 300, messages: 100, salesFrom: startedAt.toISOString() },
      ])],
    )).rows[0].id);
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("gives one post per model, copies and marks each by itself, and never says «Пост изменился»", async (context) => {
    if (!testDb) return context.skip();
    await sale("ari-1", 120_000, 5 * 60);
    await sale("lilly-1", 80_000, 4 * 60);
    await handInAndConfirm(asSession, "anna", shift);
    const counted = await read();
    // Two texts, each of its own model only: never one text with both.
    expect(counted.posts.map((post) => post.modelSlug).sort()).toEqual(["ari", "lilly"]);
    const ari = counted.posts.find((post) => post.modelSlug === "ari")!;
    const lilly = counted.posts.find((post) => post.modelSlug === "lilly")!;
    expect(ari.text).toContain("120");
    expect(ari.text).not.toContain("lilly-1");
    expect(lilly.text).toContain("80");
    expect(lilly.text).not.toContain("ari-1");
    expect(counted.board?.post?.models.map((model) => [model.modelSlug, model.copiedAt])).toEqual(expect.arrayContaining([["ari", null], ["lilly", null]]));

    // «Скопировать пост: Ари»: that model's post is copied, the other's is not.
    const copied = await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari`);
    expect(copied.statusCode, copied.body).toBe(200);
    const after = shiftReportResponseSchema.parse(copied.json());
    expect(after.board?.post?.models.find((model) => model.modelSlug === "ari")?.copiedAt).not.toBeNull();
    expect(after.board?.post?.models.find((model) => model.modelSlug === "lilly")?.copiedAt).toBeNull();
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=nobody`)).statusCode).toBe(400);

    // A later version that changes only Лилли's sum: Ари's copy stands, Лилли's post was never copied — no «Пост изменился».
    await sale("lilly-1", 20_000, 3 * 60);
    await handInAndConfirm(asSession, "anna", shift);
    await syncCheckMatters(app, new Date());
    const changed = await read();
    expect(changed.board?.post?.models.find((model) => model.modelSlug === "ari")).toMatchObject({ changedSinceCopy: false });
    expect((await q("select count(*)::int as n from matters where kind = 'shift.report.post_changed' and state = 'open'")).rows[0].n).toBe(0);

    // Лилли copied, then Ари's sum changes: still no «Пост изменился» of either model, and no matter.
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=lilly`)).statusCode).toBe(200);
    await sale("ari-1", 30_000, 2 * 60);
    await handInAndConfirm(asSession, "anna", shift);
    await syncCheckMatters(app, new Date());
    const third = await read();
    expect(third.board?.post?.changedSinceCopy).toBe(false);
    expect(third.board?.post?.models.find((model) => model.modelSlug === "ari")).toMatchObject({ changedSinceCopy: false });
    expect(third.board?.post?.models.find((model) => model.modelSlug === "lilly")).toMatchObject({ changedSinceCopy: false });
    expect((await q("select count(*)::int as n from matters where kind = 'shift.report.post_changed' and state = 'open'")).rows[0].n).toBe(0);
  });

  it("reminds the person to copy the post of a model left uncopied an hour after another model's copy", async (context) => {
    if (!testDb) return context.skip();
    // Start the report's copies over: Ари copied two hours ago, Лилли never.
    const handin = Number((await q("select id from shift_handins where shift_id = $1", [shift])).rows[0].id);
    await q("delete from shift_handin_post_copies where handin_id = $1", [handin]);
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari`)).statusCode).toBe(200);
    await q("update shift_handin_post_copies set copied_at = now() - interval '2 hours' where handin_id = $1", [handin]);
    await syncCheckMatters(app, new Date());
    const open = (await q("select title, owner_user_id::int as owner from matters where kind = 'shift.report.post_missing' and state = 'open'")).rows as Array<{ title: string; owner: number }>;
    expect(open).toHaveLength(1);
    expect(open[0]!.title).toContain("Лилли");
    expect(open[0]!.owner).toBe(anna);
    // Copied: the matter closes.
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=lilly`)).statusCode).toBe(200);
    await syncCheckMatters(app, new Date());
    expect((await q("select count(*)::int as n from matters where kind = 'shift.report.post_missing' and state = 'open'")).rows[0].n).toBe(0);
  });

  // Round 3 (3): a page the version names only for a $0 «Рядом» line has no post — no reminder to copy it.
  it("never reminds to copy the post of a model the report has no post of (round 3, 3)", async (context) => {
    if (!testDb) return context.skip();
    const startedAt = new Date(Date.now() - 0.45 * HOUR_MS);
    const only = Number((await q(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
       values ($1, 'closed', $2::timestamptz, now() - interval '20 minutes', 25, 10, $3::date, $4::jsonb) returning id`,
      [anna, startedAt.toISOString(), new Date(startedAt.getTime() + 3 * HOUR_MS).toISOString().slice(0, 10),
        JSON.stringify([{ pageLabel: "ari-1", activeMinutes: 25, messages: 10, salesFrom: startedAt.toISOString() }])],
    )).rows[0].id);
    const own = await sale("ari-1", 50_000, 26);
    const near = await sale("lilly-1", 30_000, 25);
    const handin = await ensureHandin(app.db, { shiftId: only, userId: anna, personId: null, reportDate: startedAt.toISOString().slice(0, 10) });
    const line = (transactionId: number, pageLabel: string, group: "mine" | "near", amountMills: number, netMills: number): HandinVersionLine => ({
      transactionId, offPlatformId: null, group, pageLabel, kind: "tip", occurredAt: new Date().toISOString(), netMills,
      rule: { home: group === "mine" ? "shift" : "nobody", reason: group === "mine" ? "holder" : "no_holder", shareMills: amountMills, toUserId: null, senderUserId: null },
      alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills, added: false, disputed: false,
    });
    // The version names lilly-1 only for a colleague's sale nearby, at $0: ari's post alone.
    await insertHandinVersion(app.db, {
      handin, door: "workboard", actorUserId: anna, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, totalMills: 50_000,
      pages: [{ pageLabel: "ari-1", amountMills: 50_000 }, { pageLabel: "lilly-1", amountMills: 0 }],
      lines: [line(own, "ari-1", "mine", 50_000, 50_000), line(near, "lilly-1", "near", 0, 30_000)],
      offPlatform: [], comment: "", modelComments: {}, dayPaid: null, ruleVersion: "test", reportDate: startedAt.toISOString().slice(0, 10), at: new Date(),
    });
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${only}/post-copied?model=ari`)).statusCode).toBe(200);
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${only}/post-copied?model=lilly`)).statusCode).toBe(400);
    await q("update shift_handin_post_copies set copied_at = now() - interval '2 hours' where handin_id = $1", [handin.id]);
    await syncCheckMatters(app, new Date());
    expect((await q("select count(*)::int as n from matters where kind = 'shift.report.post_missing' and state = 'open' and reason_key like $1", [`%:${handin.id}:%`])).rows[0].n).toBe(0);
  });

  it("says a shift of two models copied on «Сегодня» and «Мои смены» only when both posts are: how many of how many", async (context) => {
    if (!testDb) return context.skip();
    const handin = Number((await q("select id from shift_handins where shift_id = $1", [shift])).rows[0].id);
    await q("delete from shift_handin_post_copies where handin_id = $1", [handin]);
    await q("update shift_handins set post_copied_at = null, post_copied_version = null where id = $1", [handin]);
    const day = new Date(Date.now() + 3 * HOUR_MS).toISOString().slice(0, 10);
    const item = async () => {
      const list = await rawSession("anna", "GET", `/api/v1/shift-reports?from=${new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10)}&to=${day}`);
      expect(list.statusCode, list.body).toBe(200);
      const found = (list.json().shifts as Array<{ shiftId: number; postCopied: boolean | null; posts: { copied: number; total: number } | null }>).find((one) => one.shiftId === shift);
      return { postCopied: found?.postCopied, posts: found?.posts };
    };
    expect(await item()).toEqual({ postCopied: false, posts: { copied: 0, total: 2 } });
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari`)).statusCode).toBe(200);
    expect(await item()).toEqual({ postCopied: false, posts: { copied: 1, total: 2 } });
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=lilly`)).statusCode).toBe(200);
    expect(await item()).toEqual({ postCopied: true, posts: { copied: 2, total: 2 } });
    // A report copied before each model's copy was kept (only the report's own mark): every post copied.
    await q("delete from shift_handin_post_copies where handin_id = $1", [handin]);
    expect(await item()).toEqual({ postCopied: true, posts: { copied: 2, total: 2 } });
  });

  it("records a copy as the version the board showed: a stale board's copy never marks a newer version", async (context) => {
    if (!testDb) return context.skip();
    const row = (await q("select id, current_version from shift_handins where shift_id = $1", [shift])).rows[0];
    const [handin, current] = [Number(row.id), Number(row.current_version)];
    expect(current).toBeGreaterThan(1);
    const copyOf = async (model: string) => Number((await q("select version from shift_handin_post_copies where handin_id = $1 and model_slug = $2", [handin, model])).rows[0]?.version);
    // The board showed version 1 while a newer one was made: the copy is version 1's.
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari&version=1`)).statusCode).toBe(200);
    expect(await copyOf("ari")).toBe(1);
    // The newest version's copy; one without a version (an older client) is the newest's too.
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari&version=${current}`)).statusCode).toBe(200);
    expect(await copyOf("ari")).toBe(current);
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=lilly`)).statusCode).toBe(200);
    expect(await copyOf("lilly")).toBe(current);
    // A version the report does not have yet: refused, nothing written.
    const ahead = await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/post-copied?model=ari&version=${current + 1}`);
    expect([ahead.statusCode, ahead.json().reason]).toEqual([400, "version_unknown"]);
    expect(await copyOf("ari")).toBe(current);
  });

  // Review R23 and the mark's order: a copy is checked against the posts of the version copied (a newer version may have
  // dropped that model), and an older tab's copy after a newer one never takes the mark back (no false «Пост изменился»).
  it("checks a copy against its own version's posts, and never takes a newer copy back with an older one", async (context) => {
    if (!testDb) return context.skip();
    const startedAt = new Date(Date.now() - 0.4 * HOUR_MS);
    const reportDate = startedAt.toISOString().slice(0, 10);
    const two = Number((await q(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
       values ($1, 'closed', $2::timestamptz, now() - interval '15 minutes', 20, 10, $3::date, $4::jsonb) returning id`,
      [anna, startedAt.toISOString(), reportDate, JSON.stringify([{ pageLabel: "ari-1", activeMinutes: 20, messages: 10, salesFrom: startedAt.toISOString() }])],
    )).rows[0].id);
    const ari = await sale("ari-1", 40_000, 22);
    const lilly = await sale("lilly-1", 20_000, 21);
    const mine = (transactionId: number, pageLabel: string, amountMills: number): HandinVersionLine => ({
      transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: new Date().toISOString(), netMills: amountMills,
      rule: { home: "shift", reason: "holder", shareMills: amountMills, toUserId: null, senderUserId: null },
      alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills, added: false, disputed: false,
    });
    const handin = await ensureHandin(app.db, { shiftId: two, userId: anna, personId: null, reportDate });
    const version = (current: number | null, lines: HandinVersionLine[]) => insertHandinVersion(app.db, {
      handin: { ...handin, currentVersion: current }, door: "workboard", actorUserId: anna, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
      totalMills: lines.reduce((sum, line) => sum + line.amountMills, 0), pages: lines.map((line) => ({ pageLabel: line.pageLabel!, amountMills: line.amountMills })),
      lines, offPlatform: [], comment: "", modelComments: {}, dayPaid: null, ruleVersion: "test", reportDate, at: new Date(),
    });
    // Version 1 has both models' posts; version 2 has Ари's alone (Лилли's sale went elsewhere).
    await version(null, [mine(ari, "ari-1", 40_000), mine(lilly, "lilly-1", 20_000)]);
    await version(1, [mine(ari, "ari-1", 40_000)]);
    const copy = (query: string) => rawSession("anna", "POST", `/api/v1/shift-reports/${two}/post-copied?${query}`);
    const refused = await copy("model=lilly&version=2");
    expect([refused.statusCode, refused.json().reason]).toEqual([400, "model_not_in_post"]);
    expect((await copy("model=lilly")).json().reason).toBe("model_not_in_post");
    const older = await copy("model=lilly&version=1");
    expect(older.statusCode, older.body).toBe(200);
    // Ари copied from the newest version, then from a tab still on version 1: the newest copy stands, its time too.
    expect((await copy("model=ari&version=2")).statusCode).toBe(200);
    const ariCopy = async () => (await q("select version, copied_at from shift_handin_post_copies where handin_id = $1 and model_slug = 'ari'", [handin.id])).rows[0];
    const report = async () => (await q("select post_copied_version, post_copied_at from shift_handins where id = $1", [handin.id])).rows[0];
    const [newest, marked] = [await ariCopy(), await report()];
    expect([newest.version, marked.post_copied_version]).toEqual([2, 2]);
    expect((await copy("model=ari&version=1")).statusCode).toBe(200);
    expect([await ariCopy(), await report()]).toEqual([newest, marked]);
  });
});

