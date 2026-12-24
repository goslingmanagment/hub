import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow, setConfigOverride, type Database } from "@agency_hub_core/db";
import { createLogger, wbNeedText, type WbNeed } from "@agency_hub_core/shared";

import { isInternalRequest } from "../apps/runtime/src/api/internal-request.ts";
import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import {
  assignPageToUser, createUserAccount, createWebSessionTx, issueDeviceTokenWithPassword, setUserPassword,
} from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// Workboard's page with its first answers (api/workboard-document.ts) over the real API: every answer in it is what the
// same cookie's own request gets, so a narrow session and hidden fields hold in it; the switch off, a frame, a prefetch
// and a signed-out browser get the plain page. Whoever is served from Workboard's rows gets one snapshot of them instead.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "boot-page-secret-1";
const HTML = "<!doctype html><html><head><title>Workboard</title></head><body><div id=\"root\"></div><script type=\"module\" crossorigin src=\"/workboard/assets/index-x.js\"></script><!--wb-boot--></body></html>";
const LIVE_PAGE = "page-of-the-live-agency";
const SCREENS = [
  "", "today", "shifts", "shifts/team", "shifts/reports", "shifts/1/2026-12-22T10:05", "sales", "waiting", "customs", "reactivation", `reactivation?pulsePage=${LIVE_PAGE}`, "report", "people",
];

let testDb: StartedTestDatabase | null = null;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let root = "";
const cookies: Record<string, string> = {};
/** What the page asked of the api itself, and the log's lines. */
let inside: string[] = [];
let lines: string[] = [];

const get = (who: string | null, url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
  server!.inject({ method, url, headers: { ...(who === null ? {} : { cookie: cookies[who]! }), ...headers } });

const turn = (value: boolean) =>
  setConfigOverride(testDb!.db, { key: "workboardBoot", value, userId: null, note: "test", groupId: randomUUID() });

/** The page's scripts run as a browser would: what the client finds. */
function run(html: string) {
  const got = new Map<string, { status: number; body: unknown }>();
  const window = { __wbBootOpen: true, __wbExpect: [] as string[], dispatchEvent: () => true };
  const __wb = (url: string, status: number, body: unknown) => got.set(url, { status, body });
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function("window", "__wb", "Event", code!)(window, __wb, Event);
  return { got, window };
}

/** An answer without the moment it was made at; «this time a week ago» is that moment too. */
const DAY = 86_400_000;
const timeless = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (_key, inner: unknown) => {
  if (typeof inner !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(inner)) return inner;
  const days = (Date.now() - Date.parse(inner)) / DAY;
  return Math.abs(days - Math.round(days)) * DAY < 60_000 ? `now, ${Math.round(days)} days ago` : inner;
});

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  const app = createTestAppContext(testDb);
  const db = app.db as Database;
  await createUserAccount(app, { username: "boot-owner", role: "owner", password: PASSWORD }, { source: "cli" });
  const model = await createModel(db, { slug: "m-boot", name: "Boot" });
  const page = await createFanslyPage(db, { modelId: model.id, label: LIVE_PAGE });
  const user = await createUserAccount(app, { username: "boot-chatter", role: "chatter" }, { source: "cli" });
  await setUserPassword(app, { userId: user.id, password: PASSWORD }, { source: "cli" });
  await assignPageToUser(app, { userId: user.id, pageLabel: LIVE_PAGE }, { source: "cli" });
  const person = await insertPersonRow(db, {
    code: "p-boot", displayName: "Boot", kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
  });
  await insertPersonLogin(db, { personId: person.id, userId: user.id, linkedByUserId: null });
  await db.execute(sql`insert into person_working_pages (person_id, page_id, position) values (${person.id}, ${page.id}, 0)`);

  root = mkdtempSync(join(tmpdir(), "hub-wb-boot-"));
  const dist = join(root, "apps", "workboard", "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(dist, ".vite"));
  writeFileSync(join(dist, "index.html"), HTML);
  writeFileSync(join(dist, ".vite", "manifest.json"), "{\"the-manifest\":{\"file\":\"assets/x.js\"}}");
  // The dist resolver looks up from the cwd first.
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    server = await buildApiServer(createTestAppContext(testDb, {
      logger: createLogger("info", { write: (line: string) => { lines.push(line); } }),
    }));
  } finally {
    cwd.mockRestore();
  }
  const inject = server.inject.bind(server) as (options: unknown) => unknown;
  vi.spyOn(server, "inject").mockImplementation(((options: { url: string; headers?: Record<string, string> }) => {
    if (isInternalRequest(options.headers ?? {})) inside.push(options.url);
    return inject(options);
  }) as never);

  for (const username of ["boot-owner", "boot-chatter"]) {
    const response = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: PASSWORD } });
    expect(response.statusCode, response.body).toBe(200);
    cookies[username] = String([response.headers["set-cookie"]].flat()[0]).split(";")[0]!;
  }
  // The session the extension opens, without a password: the owner's too reads as a chatter's.
  for (const username of ["boot-owner", "boot-chatter"]) {
    const device = await issueDeviceTokenWithPassword(app, { username, password: PASSWORD, label: "Firefox", clientVersion: null, clientProfile: "chat-extension" });
    const row = await db.execute<{ id: string; user_id: string }>(sql`select d.id, d.user_id from device_tokens d join users u on u.id = d.user_id
      where u.username = ${username} order by d.id desc limit 1`);
    expect(device.token).toBeTruthy();
    const session = await createWebSessionTx(app, app.db, { userId: Number(row.rows[0]!.user_id), narrowDeviceTokenId: Number(row.rows[0]!.id) });
    cookies[`${username} (narrow)`] = `${cookies[username]!.split("=")[0]}=${session.sessionToken}`;
  }
}, 300_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("Workboard's page", () => {
  it("is the build's file while the switch is off", async (context) => {
    if (!server) return context.skip();
    inside = [];
    for (const url of ["/workboard/", "/workboard/shifts"]) {
      const page = await get("boot-owner", url);
      expect(page.statusCode).toBe(200);
      expect(page.body).toBe(HTML);
    }
    expect(inside).toEqual([]);
  });

  it("comes with the person and the screen's data once it is on, and logs one request", async (context) => {
    if (!server) return context.skip();
    await turn(true);
    lines = [];
    const page = await get("boot-owner", "/workboard/");
    expect(page.statusCode).toBe(200);
    expect(page.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no",
    });
    const { got, window } = run(page.body);
    expect(got.get("/api/v1/auth/me")).toMatchObject({ status: 200, body: { user: { username: "boot-owner", role: "owner" } } });
    expect(got.get("/api/v1/workboard/nav")?.status).toBe(200);
    expect(got.get("/api/v1/workboard/today")?.status).toBe(200);
    // Everything promised was told, and the page is whole.
    expect([...got.keys()].sort()).toEqual([...window.__wbExpect].sort());
    expect(window.__wbBootOpen).toBe(false);
    expect(page.body.endsWith("</body></html>")).toBe(true);
    const logged = lines.map((line) => JSON.parse(line) as { req?: { url?: string } }).flatMap((line) => line.req?.url ?? []);
    expect(logged).toEqual(["/workboard/"]);
  });

  it("stays the build's file for a frame, a preview, a HEAD, a prefetch and nobody signed in", async (context) => {
    if (!server) return context.skip();
    inside = [];
    const plain = {
      frame: await get("boot-chatter", "/workboard/frame/report"),
      preview: await get("boot-owner", "/workboard/preview/1"),
      prefetch: await get("boot-owner", "/workboard/", { "sec-purpose": "prefetch" }),
      nobody: await get(null, "/workboard/"),
    };
    for (const [name, page] of Object.entries(plain)) {
      expect(page.statusCode, name).toBe(200);
      expect(page.body, name).not.toContain("__wb(");
    }
    expect(plain.frame.headers["cache-control"]).toBe("public, max-age=600, stale-while-revalidate=3600");
    const head = await get("boot-owner", "/workboard/", {}, "HEAD");
    expect([head.statusCode, head.body]).toEqual([200, ""]);
    expect(inside).toEqual([]);
  });

  it("never serves the build's manifest", async (context) => {
    if (!server) return context.skip();
    for (const url of ["/workboard/.vite/manifest.json", "/workboard/%2evite/manifest.json"]) {
      expect((await get("boot-owner", url)).body, url).not.toContain("the-manifest");
    }
  });

  it("says «signed out» of a dead session and reads nothing for it", async (context) => {
    if (!server) return context.skip();
    inside = [];
    const page = await get(null, "/workboard/", { cookie: `${cookies["boot-owner"]!.split("=")[0]}=dead` });
    expect(page.statusCode).toBe(200);
    expect(run(page.body).got.get("/api/v1/auth/me")?.status).toBe(401);
    expect(inside).toEqual(["/api/v1/workboard/live?wait=0", "/api/v1/auth/me"]);
  });

  it("tells each person what their own requests would, on every screen", async (context) => {
    if (!server) return context.skip();
    let answered = 0;
    // The clock stands still: a wait counted in seconds is the same in the page and in the request after it.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => { vi.useRealTimers(); });
    for (const who of Object.keys(cookies)) {
      for (const screen of SCREENS) {
        const page = await get(who, `/workboard/${screen}`);
        expect(page.statusCode, `${who} ${screen}`).toBe(200);
        for (const [url, told] of run(page.body).got) {
          const own = await get(who, url);
          expect(told.status, `${who} ${screen} ${url}`).toBe(own.statusCode);
          if (told.status !== 200) {
            expect(told.body, `${who} ${screen} ${url}`).toBeNull();
            continue;
          }
          if (url.startsWith("/api/v1/workboard/live")) continue;
          answered += 1;
          expect(timeless(told.body), `${who} ${screen} ${url}`).toEqual(timeless(own.json()));
        }
      }
    }
    expect(answered).toBeGreaterThan(100);
  }, 120_000);

  it("reads an owner's narrow session as a chatter's", async (context) => {
    if (!server) return context.skip();
    const { got } = run((await get("boot-owner (narrow)", "/workboard/")).body);
    expect(got.get("/api/v1/auth/me")?.body).toMatchObject({ narrow: true, user: { username: "boot-owner", role: "chatter" } });
    // A read such a session is refused is not worth promising.
    expect([...got].filter(([url, told]) => told.status === 403 && !url.startsWith("/api/v1/workboard/live")).map(([url]) => url)).toEqual([]);
  });

  it("comes with one snapshot of the rows, before its code, for whoever is served from them", async (context) => {
    if (!server || !testDb) return context.skip();
    await testDb.pool.query("update pages set display_name = '</script><script>' where label = $1", [LIVE_PAGE]);
    await new RowsBench(testDb.pool).settle();
    const serve = (value: string) => setConfigOverride(testDb!.db, { key: "workboardRows", value, userId: null, note: "test", groupId: randomUUID() });
    const snapshotOf = (html: string) => {
      const [, json] = /<script type="application\/json" id="wb-snapshot">([\s\S]*?)<\/script>/.exec(html) ?? [];
      return json === undefined ? null : JSON.parse(json) as { v: 1; me: { user: { username: string } } | null; nav?: unknown; home?: unknown; rows?: unknown[]; cursor?: string; rights?: string; sets?: WbNeed[] };
    };
    /** The switch is heard within three seconds; a snapshot later than its budget is left out, or has fewer parts, and the page is whole without them. */
    const opened = (who: string | null, headers: Record<string, string> = {}) => vi.waitFor(async () => {
      const page = await get(who, "/workboard/", headers);
      expect(page.body.endsWith("</body></html>")).toBe(true);
      const snapshot = snapshotOf(page.body);
      expect(snapshot).not.toBeNull();
      if (snapshot!.me !== null) expect(snapshot!.sets?.map((need) => need.kind)).toEqual(expect.arrayContaining(["page", "person", "matter"]));
      expect(page.body).not.toContain("__wb(");
      expect(page.body.indexOf("wb-snapshot")).toBeLessThan(page.body.indexOf("<script type=\"module\""));
      return snapshot!;
    }, { timeout: 10_000, interval: 200 });

    await serve("serve:owner");
    await opened("boot-owner");
    expect((await get("boot-chatter", "/workboard/")).body).toContain("__wb(");
    await serve("serve");
    for (const who of ["boot-owner", "boot-chatter"]) {
      const snapshot = await opened(who);
      const parts = snapshot.sets!.map((need) => `need=${encodeURIComponent(wbNeedText(need))}`).join("&");
      const rows = (await get(who, `/api/v1/workboard/rows?${parts}`)).json<{ rows: unknown[]; cursor: string; rights: string; sets: WbNeed[] }>();
      expect(rows.rows).not.toEqual([]);
      expect(snapshot).toMatchObject({ v: 1, rows: rows.rows, cursor: rows.cursor, rights: rows.rights, sets: rows.sets });
      expect(timeless([snapshot.me, snapshot.nav])).toEqual(timeless([(await get(who, "/api/v1/auth/me")).json(), (await get(who, "/api/v1/workboard/nav")).json()]));
      // How the person arranged their own day; the owner's screen has nothing to arrange.
      expect(snapshot.home).toEqual(who === "boot-owner" ? undefined : (await get(who, "/api/v1/account/home-preferences")).json());
    }
    expect(await opened(null, { cookie: `${cookies["boot-owner"]!.split("=")[0]}=dead` })).toMatchObject({ v: 1, me: null });
  }, 60_000);
});
