import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  claimWaitingAvatar, clearAvatar, completeAvatar, ensureSyncPage, failAvatar, getSyncPage, insertAgentKey, observeAvatar, storeRawAvatar, sweepRawAvatars,
  type Database, type ObservedAvatar,
} from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import type SharpFactory from "../apps/runtime/node_modules/sharp/lib/index.js";
import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX } from "../apps/runtime/src/services/auth.ts";
import { takeOnlyFansFanAvatars } from "../apps/runtime/src/services/avatars/onlyfans.ts";
import { processWaitingAvatars } from "../apps/runtime/src/services/avatars/worker.ts";
import { takeFanslyAvatars } from "../apps/runtime/src/sync/fansly/lib/fan-avatars.ts";
import { AVATAR_FETCH_KEY, AVATAR_SINK, avatarSubject } from "../apps/runtime/src/sync/fansly/resources/avatar.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { WaitingTeams } from "./helpers/workboard-waiting.ts";

// The faces of fans and pages: who may write one over another, how the bytes become a picture, and whom it goes to.
// Invented people; every picture is drawn here.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const sharp = createRequire(path.resolve("apps/runtime/package.json"))("sharp") as typeof SharpFactory;
const picture = (r: number) => sharp({ create: { width: 200, height: 200, channels: 3, background: { r, g: 30, b: 30 } } }).jpeg().toBuffer();
const key = (digit: string) => digit.repeat(32);
const hour = (n: number) => new Date(Date.UTC(2026, 11, 1, n));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let db: Database;
let teams: WaitingTeams;
/** Nora is on Mia's first page, Otto on Ada's, Olga on no page of anybody's. */
const fans = {} as Record<"nora" | "otto" | "olga", number>;

const one = async (id: number) => (await testDb!.pool.query<{
  source_ref: string; raw: Buffer | null; image: Buffer | null; image_ref: string | null; key: string | null; tried_at: Date | null;
}>("select * from avatars where id = $1", [id])).rows[0];
const seen = (fanId: number, sourceRef: string, at: number) => observeAvatar(db, { fanId, sourceRef, observedAt: hour(at) }) as Promise<ObservedAvatar>;
/** The picture `sourceRef` of the fan, encoded. */
async function shown(fanId: number, sourceRef: string, at: number, name: string, image = Buffer.from("a face")): Promise<number> {
  const { id } = await seen(fanId, sourceRef, at);
  await completeAvatar(db, { id, sourceRef, image, sha256: createHash("sha256").update(image).digest("hex"), newKey: key(name) });
  return id;
}

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb);
  db = app.db as Database;
  teams = await WaitingTeams.found(app);
  for (const [i, name] of (["nora", "otto", "olga"] as const).entries()) {
    const { rows } = await testDb.pool.query<{ id: string }>("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $2) returning id", [`90${i}`, name]);
    fans[name] = Number(rows[0]!.id);
  }
  for (const [fan, page] of [[fans.nora, teams.pages["mia-1"]], [fans.otto, teams.pages["ada-1"]]]) {
    await testDb.pool.query("insert into page_fans (fan_id, platform_account_id) values ($1, $2)", [fan, page]);
  }
}, INTEGRATION_TEST_TIMEOUT_MS);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async (context) => {
  if (!testDb) return context.skip();
  await testDb.pool.query("delete from avatars");
  await testDb.pool.query("delete from sync_work");
});

describe("what a face is written by", () => {
  it("is the newest answer: an older one changes nothing and takes nothing away", async () => {
    const { id } = await seen(fans.nora, "11", 10);
    expect(await seen(fans.nora, "12", 9)).toBeNull();
    expect(await clearAvatar(db, { fanId: fans.nora, observedAt: hour(9) })).toBe(false);
    expect((await one(id))!.source_ref).toBe("11");
    expect(await seen(fans.nora, "12", 11)).toMatchObject({ id, sourceRef: "12", wanted: true });
    expect(await clearAvatar(db, { fanId: fans.nora, observedAt: hour(12) })).toBe(true);
    expect(await one(id)).toBeUndefined();
  });

  it("the bytes only of the picture still shown, once", async () => {
    const { id } = await seen(fans.nora, "11", 1);
    await seen(fans.nora, "12", 2);
    expect(await storeRawAvatar(db, { id, sourceRef: "11", bytes: Buffer.from("old") })).toBe("gone");
    expect(await storeRawAvatar(db, { id, sourceRef: "12", bytes: Buffer.from("new") })).toBe("stored");
    expect(await seen(fans.nora, "12", 3)).toMatchObject({ wanted: false });
    // The profile changed while the worker was at it.
    await seen(fans.nora, "13", 4);
    expect((await one(id))!.raw).toBeNull();
    expect(await completeAvatar(db, { id, sourceRef: "12", image: Buffer.from("x"), sha256: "x", newKey: key("a") })).toBeNull();
    expect(await one(id)).toMatchObject({ image: null, key: null });
  });

  it("the same picture under another number keeps its key, another one gets a new one; the old one is shown meanwhile", async () => {
    const id = await shown(fans.nora, "11", 1, "a");
    expect(await seen(fans.nora, "12", 2)).toMatchObject({ wanted: true });
    expect(await one(id)).toMatchObject({ key: key("a"), image_ref: "11" });
    await shown(fans.nora, "12", 2, "b");
    expect(await one(id)).toMatchObject({ key: key("a"), image_ref: "12" });
    await shown(fans.nora, "13", 3, "b", Buffer.from("another face"));
    expect(await one(id)).toMatchObject({ key: key("b"), image_ref: "13" });
    expect(await storeRawAvatar(db, { id, sourceRef: "13", bytes: Buffer.from("again") })).toBe("known");
    expect((await one(id))!.raw).toBeNull();
  });

  it("a picture that would not come out waits a day, a new one does not", async () => {
    const { id } = await seen(fans.nora, "11", 1);
    await storeRawAvatar(db, { id, sourceRef: "11", bytes: Buffer.from("no picture") });
    expect(await claimWaitingAvatar(db)).toMatchObject({ id, sourceRef: "11" });
    expect(await claimWaitingAvatar(db)).toBeNull();
    await failAvatar(db, { id, sourceRef: "11" });
    expect(await seen(fans.nora, "11", 2)).toMatchObject({ wanted: false });
    await testDb!.pool.query("update avatars set tried_at = tried_at - interval '25 hours'");
    expect(await seen(fans.nora, "11", 3)).toMatchObject({ wanted: true });
    await failAvatar(db, { id, sourceRef: "11" });
    expect(await seen(fans.nora, "12", 4)).toMatchObject({ wanted: true });
  });

  it("a fan or a page, and it leaves with them", async () => {
    await expect(testDb!.pool.query("insert into avatars (source_ref, observed_at) values ('1', now())")).rejects.toThrow("avatars_owner_check");
    await expect(testDb!.pool.query("insert into avatars (fan_id, page_id, source_ref, observed_at) values ($1, $2, '1', now())", [fans.nora, teams.pages["mia-1"]]))
      .rejects.toThrow("avatars_owner_check");
    const { rows } = await testDb!.pool.query<{ id: string }>("insert into fans (platform, platform_user_id, username) values ('fansly', '999', 'gone') returning id");
    const { id } = await seen(Number(rows[0]!.id), "11", 1);
    await testDb!.pool.query("delete from fans where id = $1", [rows[0]!.id]);
    expect(await one(id)).toBeUndefined();
  });
});

describe("Fansly's faces", () => {
  const until = Math.floor(Date.now() / 1000) + 5 * 86_400;
  const account = (avatarId: string | null) => ({
    id: "900",
    avatar: avatarId === null ? null : {
      id: avatarId, mimetype: "image/jpeg", width: 256, height: 256,
      locations: [{ location: `https://cdn3.fansly.com/${avatarId}.jpeg?Expires=${until}&Key-Pair-Id=K&Signature=SIGNED` }], variants: [],
    },
  });
  const works = async () => (await testDb!.pool.query<{ subject: string; class: string; secret_params: string | null; params: unknown; state: string }>(
    "select subject, class, secret_params, params, state from sync_work where resource = $1 order by id", [AVATAR_FETCH_KEY])).rows;
  const sealed: unknown[] = [];
  async function answer(at: number, accounts: { owner: { fanId: number }; account: unknown }[]) {
    const pageId = teams.pages["mia-1"];
    await ensureSyncPage(db, { pageId });
    return takeFanslyAvatars(db, {
      pageId, now: new Date(), page: (await getSyncPage(db, pageId))!, observation: { id: 1, receivedAt: hour(at) }, resource: "fan-profiles.lookup",
      secrets: { seal: (value) => { sealed.push(value); return "sealed"; } },
    }, accounts);
  }

  it("are asked for once, the address only sealed, and are gone only by the profile's own word", async () => {
    expect(await answer(1, [{ owner: { fanId: fans.nora }, account: account("11") }])).toEqual({ asked: 1 });
    const { rows: [row] } = await testDb!.pool.query<{ id: string }>("select id from avatars where fan_id = $1", [fans.nora]);
    const id = Number(row!.id);
    expect(await answer(2, [{ owner: { fanId: fans.nora }, account: account("11") }])).toEqual({ asked: 0 });
    const asked = await works();
    expect(asked).toMatchObject([{ subject: avatarSubject({ avatarId: id, sourceRef: "11" }), class: "planned", secret_params: "sealed" }]);
    expect(JSON.stringify(asked)).not.toContain("SIGNED");
    expect(sealed[0]).toMatchObject({ url: expect.stringContaining("Signature=SIGNED") });

    // Nora left out of an answer about somebody else, then a profile without an avatar.
    await answer(3, [{ owner: { fanId: fans.otto }, account: account(null) }]);
    expect(await one(id)).toBeDefined();
    await answer(4, [{ owner: { fanId: fans.nora }, account: account(null) }]);
    expect(await one(id)).toBeUndefined();
  });

  it("come onto the row as they are, and only of the picture asked for", async () => {
    const { id } = await seen(fans.nora, "11", 1);
    const store = (sourceRef: string, bytes: Buffer, contentType = "image/jpeg") => AVATAR_SINK.store(db, {
      pageId: teams.pages["mia-1"], subject: avatarSubject({ avatarId: id, sourceRef }), subjectId: id, workId: 1, contentType, bytes, hops: 1,
    });
    expect(await store("10", await picture(200))).toEqual({ ok: false, failure: "avatar_gone" });
    expect(await store("11", Buffer.from("<html>"), "text/html")).toEqual({ ok: false, failure: "not_an_image" });
    expect(await one(id)).toMatchObject({ raw: null, tried_at: expect.any(Date) });
    expect(await store("11", await picture(200))).toMatchObject({ ok: true, result: { avatarId: id, known: false } });
    expect(await one(id)).toMatchObject({ raw: expect.any(Buffer), tried_at: null });
  });
});

describe("the worker", () => {
  it("makes the pictures, leaves what is none for a day, and keeps no bytes", async () => {
    const [good, bad] = [await seen(fans.nora, "11", 1), await seen(fans.otto, "21", 1)];
    await storeRawAvatar(db, { id: good.id, sourceRef: "11", bytes: await picture(200) });
    await storeRawAvatar(db, { id: bad.id, sourceRef: "21", bytes: Buffer.from("not a picture at all") });
    // No page of ours in work has this one, so there is no exit to ask through.
    const far = await seen(fans.olga, "https://public.onlyfans.com/files/a/avatar.jpg", 1);
    expect(await processWaitingAvatars(app)).toEqual({ encoded: 1, failed: { not_an_image: 1, no_page: 1 }, swept: 0 });
    const made = (await one(good.id))!;
    expect(made).toMatchObject({ raw: null, image_ref: "11", tried_at: null, key: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await sharp(made.image!).metadata()).toMatchObject({ format: "webp", width: 128, height: 128 });
    for (const { id } of [bad, far]) expect(await one(id)).toMatchObject({ raw: null, image: null, key: null, tried_at: expect.any(Date) });
    expect(await processWaitingAvatars(app)).toEqual({ encoded: 0, failed: {}, swept: 0 });
  });

  it("drops the bytes of a try that never ended", async () => {
    const { id } = await seen(fans.nora, "11", 1);
    await storeRawAvatar(db, { id, sourceRef: "11", bytes: Buffer.from("x") });
    await claimWaitingAvatar(db);
    expect(await sweepRawAvatars(db)).toBe(0);
    await testDb!.pool.query("update avatars set tried_at = tried_at - interval '16 minutes'");
    expect(await sweepRawAvatars(db)).toBe(1);
  });
});

it("OnlyFans' faces: a fan left out of an answer keeps theirs, one whose profile has none loses it", async () => {
  const url = (name: string) => `https://public.onlyfans.com/files/${name}/avatar.jpg`;
  const profile = (avatar: string | null) => ({ id: 1, username: "fan", avatar });
  const both = [{ fanId: fans.nora, profile: profile(url("a")) }, { fanId: fans.otto, profile: profile(url("b")) }];
  expect(await takeOnlyFansFanAvatars(db, { fans: both, answeredAt: hour(1) })).toEqual({ observed: 2, cleared: 0 });
  expect(await takeOnlyFansFanAvatars(db, { fans: [{ fanId: fans.nora, profile: profile(null) }], answeredAt: hour(2) })).toEqual({ observed: 0, cleared: 1 });
  expect((await testDb!.pool.query("select fan_id::int as fan from avatars")).rows).toEqual([{ fan: fans.otto }]);
});

it("a face goes to whoever reads the page, and nobody else learns there is one", async () => {
  const image = Buffer.from("a face");
  await shown(fans.nora, "11", 1, "a", image);
  await shown(fans.otto, "21", 1, "b", Buffer.from("b face"));
  const page = (await observeAvatar(db, { pageId: teams.pages["mia-2"], sourceRef: "31", observedAt: hour(1) }))!;
  await completeAvatar(db, { id: page.id, sourceRef: "31", image: Buffer.from("c face"), sha256: "c", newKey: key("c") });

  const agent = `${AGENT_KEY_TOKEN_PREFIX}avatars-of-nobody`;
  await insertAgentKey(db, {
    name: "avatars", keyPrefix: agent.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(agent), capabilities: ["read:content"] as never,
    pageIds: [teams.pages["mia-1"]], expiresAt: new Date(Date.now() + 86_400_000), createdBy: teams.users.boss,
  });
  const server = await buildApiServer(app);
  try {
    const ask = (name: string, headers: Record<string, string> = {}) => server.inject({ method: "GET", url: `/api/v1/avatars/${key(name)}`, headers });
    expect((await ask("a")).statusCode).toBe(401);
    expect((await ask("a", { authorization: `Bearer ${agent}` })).statusCode).toBe(403);

    // Lena leads Mia's pages, Anna works the first of them (and is in Mia's team), Boris works Ada's.
    const statuses = {} as Record<string, number[]>;
    for (const login of ["boss", "lena", "anna", "boris"] as const) {
      const cookie = await teams.cookie(server, login);
      statuses[login] = [];
      for (const name of ["a", "b", "c", "d"]) statuses[login].push((await ask(name, { cookie })).statusCode);
      if (login === "anna") {
        const given = await ask("a", { cookie });
        expect(given.rawPayload.equals(image)).toBe(true);
        expect(given.headers).toMatchObject({
          "content-type": "image/webp", "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
        });
        // Somebody else's and none at all are one answer.
        const [theirs, none] = [await ask("b", { cookie }), await ask("d", { cookie })];
        expect(theirs.headers["cache-control"]).toBe("no-store");
        const said = ({ error, message }: { error: string; message: string }) => ({ error, message });
        expect(said(theirs.json())).toEqual(said(none.json()));
      }
    }
    expect(statuses).toEqual({ boss: [200, 200, 200, 404], lena: [200, 404, 200, 404], anna: [200, 404, 200, 404], boris: [404, 200, 404, 404] });
  } finally {
    await server.close();
  }
}, INTEGRATION_TEST_TIMEOUT_MS);
