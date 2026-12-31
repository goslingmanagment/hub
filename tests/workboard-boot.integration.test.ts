import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow, type Database } from "@agency_hub_core/db";
import { WORKBOARD_SNAPSHOT_ID } from "@agency_hub_core/contracts";
import { createLogger, wbNeedText, type WbNeed } from "@agency_hub_core/shared";

import { isInternalRequest } from "../apps/runtime/src/api/internal-request.ts";
import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import {
  assignPageToUser, createUserAccount, createWebSessionTx, issueDeviceTokenWithPassword, setUserPassword,
} from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// Workboard's page with the rows of its first screen inside (api/workboard-document.ts) over the real API: everything in it
// is what the same cookie's own requests get, so a narrow session and hidden fields hold in it; a frame, a prefetch and a
// signed-out browser get the plain page.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "boot-page-secret-1";
const HTML = "<!doctype html><html><head><title>Workboard</title></head><body><div id=\"root\"></div><script type=\"module\" crossorigin src=\"/workboard/assets/index-x.js\"></script><!--wb-boot--></body></html>";
const LIVE_PAGE = "page-of-the-live-agency";
const SCREENS = [
  "", "today", "shifts", "shifts/team", "shifts/reports", "waiting", "customs", "reactivation", `reactivation?pulsePage=${LIVE_PAGE}`, "report", "team", "money/pots",
];

let testDb: StartedTestDatabase | null = null;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let root = "";
let chatterId: number;
const cookies: Record<string, string> = {};
/** What the page asked of the api itself, and the log's lines. */
let inside: string[] = [];
let lines: string[] = [];

const get = (who: string | null, url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
  server!.inject({ method, url, headers: { ...(who === null ? {} : { cookie: cookies[who]! }), ...headers } });

interface Snapshot { v: 1; me: { narrow?: boolean; user: { username: string; role: string } } | null; nav?: unknown; home?: unknown; rows?: unknown[]; cursor?: string; rights?: string; sets?: WbNeed[] }

/** The page as a browser gets it. A snapshot later than its budget is left out, or has fewer parts, and the page is whole without them: it is opened again. */
const opened = (who: string | null, screen: string, headers: Record<string, string> = {}) => vi.waitFor(async () => {
  lines = [];
  const page = await get(who, `/workboard/${screen}`, headers);
  expect(page.statusCode).toBe(200);
  expect(page.body.endsWith("</body></html>")).toBe(true);
  const at = page.body.indexOf(`<script type="application/json" id="${WORKBOARD_SNAPSHOT_ID}">`);
  expect(at).toBeGreaterThan(0);
  expect(at).toBeLessThan(page.body.indexOf("<script type=\"module\""));
  const json = page.body.slice(page.body.indexOf(">", at) + 1, page.body.indexOf("</script>", at));
  const snapshot = JSON.parse(json) as Snapshot;
  if (snapshot.me !== null) expect(snapshot.sets?.map((need) => need.kind)).toEqual(expect.arrayContaining(["page", "person", "sourceHealth", ...(screen === "" ? ["matter"] : [])]));
  return { page, snapshot };
}, { timeout: 10_000, interval: 200 });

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
  chatterId = user.id;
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
  // A name that would end the script it is told in.
  await testDb.pool.query("update pages set display_name = '</script><script>' where label = $1", [LIVE_PAGE]);
  await new RowsBench(testDb.pool).settle();
}, 300_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("Workboard's page", () => {
  it("comes with the person, the menu and the rows of its screen before its code, and logs one request", async (context) => {
    if (!server) return context.skip();
    const { page, snapshot } = await opened("boot-owner", "");
    expect(page.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no",
    });
    expect(snapshot).toMatchObject({ v: 1, me: { user: { username: "boot-owner", role: "owner" } } });
    const logged = lines.map((line) => JSON.parse(line) as { req?: { url?: string } }).flatMap((line) => line.req?.url ?? []);
    expect(logged).toEqual(["/workboard/"]);
  });

  it("prepares a preview only through the owner's session and the selected chatter's grants", async (context) => {
    if (!server) return context.skip();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => { vi.useRealTimers(); });
    const screen = `preview/${chatterId}/today`;
    const { page, snapshot } = await opened("boot-owner", screen);
    expect(page.headers["cache-control"]).toContain("no-store");
    expect(snapshot).toMatchObject({
      previewId: chatterId, me: { user: { id: chatterId, username: "boot-chatter", role: "chatter" } },
      viewer: { userId: chatterId, role: "chatter", owner: false }, home: { userId: chatterId },
    });
    for (const [path, part] of [["auth/me", snapshot.me], ["workboard/nav", snapshot.nav], ["account/home-preferences", snapshot.home]] as const) {
      const expected = await get("boot-owner", "/api/v1/" + path, { "x-workboard-preview": String(chatterId) });
      expect(expected.statusCode).toBe(200);
      expect(timeless(part)).toEqual(timeless(expected.json()));
    }
    const parts = snapshot.sets!.map((need) => `need=${encodeURIComponent(wbNeedText(need))}`).join("&");
    const rows = await get("boot-owner", "/api/v1/workboard/rows?journal=1&" + parts, { "x-workboard-preview": String(chatterId) });
    expect(rows.statusCode).toBe(200);
    expect(snapshot.rows).toEqual(rows.json<{ rows: unknown[] }>().rows);
    for (const who of ["boot-chatter", "boot-owner (narrow)", null]) {
      expect((await get(who, "/workboard/" + screen)).body).not.toContain(WORKBOARD_SNAPSHOT_ID);
    }
    expect((await get("boot-owner", "/workboard/preview/99999999/today")).body).not.toContain(WORKBOARD_SNAPSHOT_ID);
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
      expect(page.body, name).not.toContain(WORKBOARD_SNAPSHOT_ID);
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
    const { snapshot } = await opened(null, "", { cookie: `${cookies["boot-owner"]!.split("=")[0]}=dead` });
    expect(snapshot).toMatchObject({ v: 1, me: null });
    expect(snapshot).not.toHaveProperty("rows");
    expect(inside).toEqual([]);
  });

  it("tells each person what their own requests would, on every screen", async (context) => {
    if (!server) return context.skip();
    // The clock stands still: a wait counted in seconds is the same in the page and in the request after it.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => { vi.useRealTimers(); });
    for (const who of Object.keys(cookies)) {
      const own = [(await get(who, "/api/v1/auth/me")).json(), (await get(who, "/api/v1/workboard/nav")).json()];
      const home = await get(who, "/api/v1/account/home-preferences");
      let seen = 0;
      for (const screen of SCREENS) {
        const { snapshot } = await opened(who, screen);
        const parts = snapshot.sets!.map((need) => `need=${encodeURIComponent(wbNeedText(need))}`).join("&");
        const rows = (await get(who, `/api/v1/workboard/rows?journal=1&${parts}`)).json<{ rows: unknown[]; cursor: string; rights: string; sets: WbNeed[] }>();
        seen += rows.rows.length;
        expect(snapshot, `${who} ${screen}`).toMatchObject({ rows: rows.rows, cursor: rows.cursor, rights: rows.rights, sets: rows.sets });
        expect(timeless([snapshot.me, snapshot.nav]), `${who} ${screen}`).toEqual(timeless(own));
        // How the person arranged their own day; the owner's has nothing to arrange.
        expect(snapshot.home, `${who} ${screen}`).toEqual(who !== "boot-owner" && home.statusCode === 200 && ["", "today"].includes(screen) ? home.json() : undefined);
      }
      // One screen may hold none for an owner narrowed to a chatter without pages; all of them never do.
      expect(seen, who).toBeGreaterThan(0);
    }
  }, 120_000);

  it("reads an owner's narrow session as a chatter's", async (context) => {
    if (!server) return context.skip();
    expect((await opened("boot-owner (narrow)", "")).snapshot.me).toMatchObject({ narrow: true, user: { username: "boot-owner", role: "chatter" } });
  });
});
