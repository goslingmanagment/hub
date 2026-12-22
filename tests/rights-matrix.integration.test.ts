import { fixtureUserId } from "./helpers/user-identity.ts";
import { randomUUID } from "node:crypto";

import argon2 from "argon2";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  seedBundledAiPersona,
  setPageOfapiAccountId,
  storeProxyConfig,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createBundledPersonalities } from "../apps/runtime/src/modules/ai/index.ts";
import type { AiGatewayProvider } from "../apps/runtime/src/services/ai-gateway.ts";
import { createInvite, redeemAccountLink } from "../apps/runtime/src/services/account-links.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { connectivityReport } from "./helpers/connectivity-report.ts";
import { issueDeviceTokenForUserId } from "./helpers/device-credentials.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// Fixture passwords hash at minimum cost; sign-in still runs the real argon2
// verify (tests/helpers/cheap-argon2.ts).
vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

// Decision 352 — the rights matrix of the unified account (plan §7). One test
// per row: not "does this service function work" (the PR-1A suites pin that),
// but "what can THIS person, signed in THIS way, reach right now" — the axes a
// single shared login does NOT by itself make consistent: role, sign-in method,
// page assignments, device rights.
//
// Everything runs over HTTP against a live server, because the
// matrix is a claim about what the API answers, not about what a service
// returns. Rows §7 marks "manual" or "documented" are NOT here — they live in
// `docs/identity-rights-matrix.md`, which carries the same row names, so the
// two artefacts can be read side by side.
//
// The server is rebuilt for every test on purpose: `/auth/login` and
// `/auth/device-tokens/password` are rate-limited per IP (20/min each) and
// `inject` gives every request in this file the same loopback address, so one
// shared instance would start answering 429 halfway down the matrix.

const OF_ACCOUNT_ID = "acct_01000000000000000000000000000000";

let testDb: StartedTestDatabase | null = null;
let app: AppContext | null = null;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;

const OWNER_AUDIT = { source: "cli" } as const;
const CHATTER_PASSWORD = "correct-horse-battery-1";
const OWNER_PASSWORD = "owner-secret";
const LEAD_PASSWORD = "lead-secret";

function requireSetup(context: { skip: () => void }) {
  if (!testDb || !app || !server) {
    context.skip();
    return null;
  }
  return { testDb, app, server };
}

function sessionCookieFrom(response: {
  headers: Record<string, string | string[] | number | undefined>;
}) {
  const header = response.headers["set-cookie"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || typeof value !== "string") throw new Error("Expected a session cookie");
  return value.split(";")[0]!;
}

async function login(
  activeServer: NonNullable<typeof server>,
  username: string,
  password: string,
) {
  return activeServer.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
}

async function loginCookie(
  activeServer: NonNullable<typeof server>,
  username: string,
  password: string,
) {
  const response = await login(activeServer, username, password);
  expect(response.statusCode).toBe(200);
  return sessionCookieFrom(response);
}

/** The single client sign-in (Р2): username + password → a live device token,
 * no cookie anywhere. This is how both clients get their credential. */
async function signInDevice(
  activeServer: NonNullable<typeof server>,
  username: string,
  password: string,
  label: string,
) {
  const response = await activeServer.inject({
    method: "POST",
    url: "/api/v1/auth/device-tokens/password",
    headers: { "x-client-version": "2.3.0" },
    payload: { username, password, label, mode: "active" },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ token: string; id: number; label: string }>();
}

async function get(
  activeServer: NonNullable<typeof server>,
  url: string,
  headers: Record<string, string>,
) {
  return activeServer.inject({ method: "GET", url, headers });
}

async function assignPage(
  activeServer: NonNullable<typeof server>,
  ownerCookie: string,
  username: string,
  pageLabel: string,
) {
  const response = await activeServer.inject({
    method: "POST",
    url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, username)}/pages`,
    headers: { cookie: ownerCookie },
    payload: { pageLabel },
  });
  expect(response.statusCode).toBe(200);
}

async function unassignPage(
  activeServer: NonNullable<typeof server>,
  ownerCookie: string,
  username: string,
  pageLabel: string,
) {
  const response = await activeServer.inject({
    method: "DELETE",
    url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, username)}/pages/${pageLabel}`,
    headers: { cookie: ownerCookie },
  });
  expect(response.statusCode).toBe(200);
}

/** Invites grisha the way the owner will from the console, then redeems the
 * link the way /join will — so every row below starts from a real
 * registration rather than from a hand-made password row. */
async function registerChatter(context: AppContext, pageLabels: string[] = []) {
  const invited = await createInvite(context, {
    username: "grisha",
    pageLabels,
  }, OWNER_AUDIT);
  await redeemAccountLink(context, {
    token: invited.link.token,
    password: CHATTER_PASSWORD,
  });
  return invited;
}

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb, {
    // The desktop's read gateway, so the OnlyFans row can ask the question the
    // desktop asks. `app.ofapi` stays undefined: the /accounts branch answers
    // from the local page catalogue and must never reach the vendor.
  });
}, 120_000);

beforeEach(async () => {
  if (!testDb || !app) return;
  await server?.close();
  await resetIntegrationDatabase(testDb.pool);
  await createUserAccount(app, {
    username: "dmitriy",
    role: "owner",
    password: OWNER_PASSWORD,
  }, OWNER_AUDIT);
  await createUserAccount(app, {
    username: "lead",
    role: "team_lead",
    password: LEAD_PASSWORD,
  }, OWNER_AUDIT);

  const model = await createModel(testDb.db, { slug: "lora-model", name: "Lora" });
  await createFanslyPage(testDb.db, { modelId: model!.id, label: "lora-fansly" });
  await createFanslyPage(testDb.db, { modelId: model!.id, label: "lora-vip" });
  const onlyFansPage = await createOnlyFansPage(testDb.db, {
    modelId: model!.id,
    label: "lora-of",
  });
  await setPageOfapiAccountId(testDb.db, {
    pageId: onlyFansPage!.id,
    ofapiAccountId: OF_ACCOUNT_ID,
  });
  await testDb.pool.query(
    "update pages set username = 'loravie', display_name = 'Lora Free', ofapi_auth_status = 'connected' where id = $1",
    [onlyFansPage!.id],
  );

  server = await buildApiServer(app);
}, 120_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

describe("§7 — page assignments", () => {
  it("row «assigned a Fansly page»: /pages and me carry it on the very next request", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const bearer = { authorization: `Bearer ${device.token}` };

    // Before the assignment the same live credential sees nothing.
    expect((await get(setup.server, "/api/v1/pages", bearer)).json<unknown[]>()).toEqual([]);
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", bearer)).statusCode)
      .toBe(403);

    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);
    await assignPage(setup.server, ownerCookie, "grisha", "lora-fansly");

    // No re-issue, no re-login: the NEXT request on the same token sees it,
    // because the principal's pages are read from the database per request.
    const pages = await get(setup.server, "/api/v1/pages", bearer);
    expect(pages.statusCode).toBe(200);
    expect(pages.json<Array<{ label: string }>>().map((page) => page.label))
      .toEqual(["lora-fansly"]);

    const me = await get(setup.server, "/api/v1/auth/me", bearer);
    expect(me.statusCode).toBe(200);
    const state = me.json<{
      authMethod: string;
      user: {
        username: string;
        role: string;
        assignedPages: Array<{ label: string; platform: string }>;
      };
    }>();
    expect(state.authMethod).toBe("device_token");
    expect(state.user.username).toBe("grisha");
    expect(state.user.role).toBe("chatter");
    expect(state.user.assignedPages).toHaveLength(1);
    expect(state.user.assignedPages[0]).toMatchObject({
      label: "lora-fansly",
      platform: "fansly",
    });

    // …and the page's own operations open with it.
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", bearer)).statusCode)
      .toBe(200);
  }, 60_000);

  it("row «assignment removed»: the page's operations answer 403/404 and the rails go empty", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly", "lora-vip", "lora-of"]);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const bearer = { authorization: `Bearer ${device.token}` };
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    expect((await get(setup.server, "/api/v1/pages/lora-vip/subscribers", bearer)).statusCode)
      .toBe(200);

    await unassignPage(setup.server, ownerCookie, "grisha", "lora-vip");
    await unassignPage(setup.server, ownerCookie, "grisha", "lora-of");

    // Fansly: 403 for a page that exists and is no longer theirs, 404 for one
    // that never existed — the distinction the dashboard's copy depends on.
    expect((await get(setup.server, "/api/v1/pages/lora-vip/subscribers", bearer)).statusCode)
      .toBe(403);
    expect((await get(setup.server, "/api/v1/pages/ghost-page/subscribers", bearer)).statusCode)
      .toBe(404);

    // The credential itself is untouched: the page they KEPT still works.
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", bearer)).statusCode)
      .toBe(200);
    expect((await get(setup.server, "/api/v1/pages", bearer))
      .json<Array<{ label: string }>>().map((page) => page.label)).toEqual(["lora-fansly"]);
  }, 60_000);
});

describe("§7 — the revocation ladder as the person experiences it", () => {
  it("row «revoked one sign-in»: the other device keeps working, the revoked one says token_revoked", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const firefox = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const desktop = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Desktop · kevin");
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    const revoked = await setup.server.inject({
      method: "DELETE",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/device-tokens/${firefox.id}`,
      headers: { cookie: ownerCookie },
    });
    expect(revoked.statusCode).toBe(200);

    const dead = await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${firefox.token}`,
    });
    expect(dead.statusCode).toBe(401);
    // The machine-readable reason is what lets the client wipe its own custody
    // and show a sign-in screen instead of a permanent red line (§4.5).
    expect(dead.json<{ reason?: string }>().reason).toBe("token_revoked");

    expect((await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${desktop.token}`,
    })).statusCode).toBe(200);
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", {
      authorization: `Bearer ${desktop.token}`,
    })).statusCode).toBe(200);
  }, 60_000);

  it("row «revoked every device»: all tokens 401, the cookie session stays alive", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const firefox = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const desktop = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Desktop · kevin");
    const chatterCookie = await loginCookie(setup.server, "grisha", CHATTER_PASSWORD);
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    const revoked = await setup.server.inject({
      method: "DELETE",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/device-tokens`,
      headers: { cookie: ownerCookie },
    });
    expect(revoked.statusCode).toBe(200);

    for (const token of [firefox.token, desktop.token]) {
      const response = await get(setup.server, "/api/v1/auth/me", {
        authorization: `Bearer ${token}`,
      });
      expect(response.statusCode).toBe(401);
      expect(response.json<{ reason?: string }>().reason).toBe("token_revoked");
    }

    // "Revoke all devices" means devices. The person is still signed in on the
    // web — including in their own cabinet, where they can see the damage.
    expect((await get(setup.server, "/api/v1/auth/me", { cookie: chatterCookie })).statusCode)
      .toBe(200);
    const devices = await get(setup.server, "/api/v1/auth/devices", { cookie: chatterCookie });
    expect(devices.statusCode).toBe(200);
    expect(devices.json<unknown[]>()).toEqual([]);

    // Decision 370 removed the other half of this trap: there is no longer a
    // legacy key that survives "revoke all devices". The trap that remains is
    // the live cookie session above — the offboarding runbook exists to close
    // it: "revoke all devices" is NOT "this person is out".
  }, 60_000);

  it("row «terminated all access»: tokens, sessions and links die — a fresh login with the same password does not", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const chatterCookie = await loginCookie(setup.server, "grisha", CHATTER_PASSWORD);
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    // An unused reset link is a credential in waiting, so it belongs in the row.
    const link = await setup.server.inject({
      method: "POST",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/links`,
      headers: { cookie: ownerCookie },
      payload: { kind: "password_reset" },
    });
    expect(link.statusCode).toBe(200);
    const linkToken = link.json<{ token: string }>().token;

    const terminated = await setup.server.inject({
      method: "POST",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/terminate-access`,
      headers: { cookie: ownerCookie },
    });
    expect(terminated.statusCode).toBe(200);

    expect((await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${device.token}`,
    })).statusCode).toBe(401);
    expect((await get(setup.server, "/api/v1/auth/me", { cookie: chatterCookie })).statusCode)
      .toBe(401);

    // The link is dead for redemption and discloses nothing but its state.
    const redeem = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/links/redeem",
      payload: { token: linkToken, password: "another-strong-secret-9" },
    });
    expect(redeem.statusCode).toBe(409);
    expect(redeem.json<{ reason?: string }>().reason).toBe("revoked");
    const inspect = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/links/inspect",
      payload: { token: linkToken },
    });
    expect(inspect.statusCode).toBe(200);
    expect(inspect.json()).toEqual({ state: "revoked" });

    // The account is neither disabled nor re-passworded: that is the row's
    // whole point — "terminate all access" is not "fire this person".
    expect((await login(setup.server, "grisha", CHATTER_PASSWORD)).statusCode).toBe(200);
    const again = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    expect((await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${again.token}`,
    })).statusCode).toBe(200);
  }, 60_000);

  it("row «password reset by link»: the old password and every prior sign-in die together", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const chatterCookie = await loginCookie(setup.server, "grisha", CHATTER_PASSWORD);
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    const link = await setup.server.inject({
      method: "POST",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/links`,
      headers: { cookie: ownerCookie },
      payload: { kind: "password_reset" },
    });
    expect(link.statusCode).toBe(200);

    const redeem = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/links/redeem",
      payload: { token: link.json<{ token: string }>().token, password: "brand-new-secret-7" },
    });
    expect(redeem.statusCode).toBe(200);

    expect((await login(setup.server, "grisha", CHATTER_PASSWORD)).statusCode).toBe(401);
    expect((await login(setup.server, "grisha", "brand-new-secret-7")).statusCode).toBe(200);

    const dead = await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${device.token}`,
    });
    expect(dead.statusCode).toBe(401);
    expect(dead.json<{ reason?: string }>().reason).toBe("token_revoked");
    expect((await get(setup.server, "/api/v1/auth/me", { cookie: chatterCookie })).statusCode)
      .toBe(401);

    // Signing in again with the NEW password gives a working device.
    const fresh = await signInDevice(setup.server, "grisha", "brand-new-secret-7", "Firefox · Windows");
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", {
      authorization: `Bearer ${fresh.token}`,
    })).statusCode).toBe(200);
  }, 60_000);

  it("row «deactivated»: every door closes and sign-in refuses WITHOUT an oracle", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const chatterCookie = await loginCookie(setup.server, "grisha", CHATTER_PASSWORD);
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);

    const deactivated = await setup.server.inject({
      method: "POST",
      url: `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "grisha")}/deactivate`,
      headers: { cookie: ownerCookie },
    });
    expect(deactivated.statusCode).toBe(200);

    expect((await get(setup.server, "/api/v1/auth/me", {
      authorization: `Bearer ${device.token}`,
    })).statusCode).toBe(401);
    expect((await get(setup.server, "/api/v1/auth/me", { cookie: chatterCookie })).statusCode)
      .toBe(401);
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", {
      authorization: `Bearer ${device.token}`,
    })).statusCode).toBe(401);

    // No oracle: a deactivated account and an account that never existed give
    // byte-identical answers on both sign-in lanes, so a former chatter cannot
    // learn from the hub whether their login still exists.
    const deactivatedLogin = await login(setup.server, "grisha", CHATTER_PASSWORD);
    const unknownLogin = await login(setup.server, "nobody-at-all", CHATTER_PASSWORD);
    expect(deactivatedLogin.statusCode).toBe(401);
    expect(unknownLogin.statusCode).toBe(401);
    expect(deactivatedLogin.json()).toEqual(unknownLogin.json());

    const signIn = async (username: string) => setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/device-tokens/password",
      payload: {
        username,
        password: CHATTER_PASSWORD,
        label: "Firefox · Windows",
        mode: "active",
      },
    });
    const deactivatedDevice = await signIn("grisha");
    const unknownDevice = await signIn("nobody-at-all");
    expect(deactivatedDevice.statusCode).toBe(401);
    expect(deactivatedDevice.json()).toEqual(unknownDevice.json());
  }, 60_000);
});

describe("§7 — roles", () => {
  it("owner: every page by cookie, and a device token that is NOT an owner session", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);
    const ownerDevice = await signInDevice(setup.server, "dmitriy", OWNER_PASSWORD, "Firefox · macOS");
    const bearer = { authorization: `Bearer ${ownerDevice.token}` };

    // By cookie the owner reaches the console and every page, assigned or not.
    expect((await get(setup.server, "/api/v1/admin/users", { cookie: ownerCookie })).statusCode)
      .toBe(200);
    expect((await get(setup.server, "/api/v1/pages", { cookie: ownerCookie }))
      .json<Array<{ label: string }>>().map((page) => page.label).sort())
      .toEqual(["lora-fansly", "lora-of", "lora-vip"]);

    // The SAME person on a device token is a client principal, not an owner
    // session: the console stays shut (Р10 — this is why the owner's console
    // account and any account used on a chatter machine stay separate).
    expect((await get(setup.server, "/api/v1/admin/users", bearer)).statusCode).toBe(403);
    expect((await get(setup.server, `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "lead")}/links`, bearer)).statusCode)
      .toBe(403);
    // Nor does a device token open the cabinet: that surface is cookie-only.
    expect((await get(setup.server, "/api/v1/auth/devices", bearer)).statusCode).toBe(403);
    // …while the client surface answers it normally, with owner page reach.
    expect((await get(setup.server, "/api/v1/auth/me", bearer)).statusCode).toBe(200);
    expect((await get(setup.server, "/api/v1/pages/lora-vip/subscribers", bearer)).statusCode)
      .toBe(200);
  }, 60_000);

  it("team_lead: Workboard yes, the console's own reads and the owner routes no, the clients by assignment", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);
    await assignPage(setup.server, ownerCookie, "lead", "lora-fansly");
    const leadCookie = await loginCookie(setup.server, "lead", LEAD_PASSWORD);
    const leadDevice = await signInDevice(setup.server, "lead", LEAD_PASSWORD, "Desktop · lead-pc");
    const bearer = { authorization: `Bearer ${leadDevice.token}` };

    // Hub is the owner's: the console's own reads are refused to a team lead, Workboard's stay (team-lead-reads.ts).
    expect((await get(setup.server, "/api/v1/models", { cookie: leadCookie })).statusCode).toBe(403);
    expect((await get(setup.server, "/api/v1/team/people", { cookie: leadCookie })).statusCode).toBe(200);
    expect((await get(setup.server, "/api/v1/admin/users", { cookie: leadCookie })).statusCode)
      .toBe(403);
    expect((await get(setup.server, `/api/v1/admin/users/by-id/${await fixtureUserId(app!, "lead")}/links`, { cookie: leadCookie }))
      .statusCode).toBe(403);
    // People's pay, their shift reports and the questions whose a sale is, from the agency ledger, are the owner's alone.
    expect((await get(setup.server, "/api/v1/team/ledger-payouts?from=2026-11-02&to=2026-11-08", { cookie: leadCookie })).statusCode).toBe(403);
    expect((await get(setup.server, "/api/v1/team/ledger-reports?from=2026-11-02&to=2026-11-08", { cookie: leadCookie })).statusCode).toBe(403);
    expect((await get(setup.server, "/api/v1/team/ledger-questions", { cookie: leadCookie })).statusCode).toBe(403);

    // Clients: exactly the assigned pages, the same rule as for a chatter.
    expect((await get(setup.server, "/api/v1/pages", bearer))
      .json<Array<{ label: string }>>().map((page) => page.label)).toEqual(["lora-fansly"]);
    expect((await get(setup.server, "/api/v1/pages/lora-vip/subscribers", bearer)).statusCode)
      .toBe(403);
  }, 60_000);

  it("chatter: the cabinet and the clients, never the dashboard", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    const chatterCookie = await loginCookie(setup.server, "grisha", CHATTER_PASSWORD);
    const device = await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows");
    const bearer = { authorization: `Bearer ${device.token}` };

    // The cabinet (/account) — the any-session routes, by cookie.
    expect((await get(setup.server, "/api/v1/auth/me", { cookie: chatterCookie })).statusCode)
      .toBe(200);
    const devices = await get(setup.server, "/api/v1/auth/devices", { cookie: chatterCookie });
    expect(devices.statusCode).toBe(200);
    expect(devices.json<Array<{ label: string }>>().map((row) => row.label))
      .toEqual(["Firefox · Windows"]);
    expect((await get(setup.server, "/api/v1/auth/usage", { cookie: chatterCookie })).statusCode)
      .toBe(200);

    // The dashboard and the console stay shut on the same cookie.
    expect((await get(setup.server, "/api/v1/models", { cookie: chatterCookie })).statusCode)
      .toBe(403);
    expect((await get(setup.server, "/api/v1/admin/users", { cookie: chatterCookie })).statusCode)
      .toBe(403);

    // The clients work on the device token, by assignment.
    expect((await get(setup.server, "/api/v1/pages/lora-fansly/subscribers", bearer)).statusCode)
      .toBe(200);
    expect((await get(setup.server, "/api/v1/pages/lora-vip/subscribers", bearer)).statusCode)
      .toBe(403);
  }, 60_000);

  it("chatter, chat-extension token: the extension's own surface and nothing else (H-3)", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly", "lora-of"]);
    const issued = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/device-tokens/password",
      headers: { "x-client-version": "chat-extension/1.0.0" },
      payload: {
        username: "grisha",
        password: CHATTER_PASSWORD,
        label: "Firefox · macOS · ChatSpace",
        mode: "active",
        client: "chat-extension",
      },
    });
    // Sign in at all: yes, and the hub says the token is the narrow one.
    expect(issued.statusCode, issued.body).toBe(200);
    expect(issued.json<{ client: string | null }>().client).toBe("chat-extension");
    const bearer = { authorization: `Bearer ${issued.json<{ token: string }>().token}` };
    const narrowRefusal = { error: "forbidden", message: "This route is not available to this client", statusCode: 403 };

    // Console, dashboard, cabinet, the plain page list, a page route off its
    // list: one reason-less 403 for all of them.
    for (const url of [
      "/api/v1/admin/users",
      "/api/v1/models",
      "/api/v1/auth/devices",
      "/api/v1/pages",
      "/api/v1/pages/lora-fansly/subscribers",
      // The cabinet's list of held chat-extension sends (H-7e): the owner's
      // and a team lead's cookie, never the extension's own token.
      "/api/v1/client-send-custody",
    ]) {
      const response = await get(setup.server, url, bearer);
      expect(response.statusCode, url).toBe(403);
      expect(response.json(), url).toEqual(narrowRefusal);
    }

    // On its list: who am I, the bootstrap (assigned pages only), a page-scoped
    // read of an assigned page, and the page scope still holds on it.
    expect((await get(setup.server, "/api/v1/auth/me", bearer)).statusCode).toBe(200);
    const bootstrap = await get(setup.server, "/api/v1/client/bootstrap", bearer);
    expect(bootstrap.statusCode).toBe(200);
    const identity = bootstrap.json<{ identity: { tokenClient: string | null }; pages: Array<{ pageLabel: string }> }>();
    expect(identity.identity.tokenClient).toBe("chat-extension");
    expect(identity.pages.map((page) => page.pageLabel).sort()).toEqual(["lora-fansly", "lora-of"]);
    expect((await get(setup.server, "/api/v1/pages/lora-of/spender-autolists", bearer)).statusCode).toBe(200);
    const foreign = await get(setup.server, "/api/v1/pages/lora-vip/spender-autolists", bearer);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).not.toEqual(narrowRefusal);
  }, 60_000);

  it("rows «connection reports»: the extension's token alone sends, the owner's session alone reads", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    await registerChatter(setup.app, ["lora-fansly"]);
    Object.assign(setup.app.config, { chatExtensionEnabled: true, chatExtensionConnectivityEnabled: true });
    const narrow = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/device-tokens/password",
      headers: { "x-client-version": "chat-extension/1.0.0" },
      payload: { username: "grisha", password: CHATTER_PASSWORD, label: "Firefox", mode: "active", client: "chat-extension" },
    });
    const tokens = {
      extension: narrow.json<{ token: string }>().token,
      chatter: (await signInDevice(setup.server, "grisha", CHATTER_PASSWORD, "Firefox · Windows")).token,
      lead: (await signInDevice(setup.server, "lead", LEAD_PASSWORD, "Firefox · macOS")).token,
      owner: (await signInDevice(setup.server, "dmitriy", OWNER_PASSWORD, "Firefox · macOS")).token,
    };
    const cookies = {
      chatter: await loginCookie(setup.server, "grisha", CHATTER_PASSWORD),
      lead: await loginCookie(setup.server, "lead", LEAD_PASSWORD),
      owner: await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD),
    };
    const send = async (path: string, payload: object, headers: Record<string, string>) =>
      (await setup.server.inject({ method: "POST", url: path, headers, payload })).statusCode;

    for (const [who, headers] of [
      ...Object.entries(tokens).map(([name, token]) => [`${name} token`, { authorization: `Bearer ${token}` }] as const),
      ...Object.entries(cookies).map(([name, cookie]) => [`${name} cookie`, { cookie }] as const),
    ]) {
      const sends = who === "extension token" ? 201 : 403;
      expect(await send("/api/v1/client/connectivity-reports", connectivityReport(), headers), who).toBe(sends);
      expect(await send("/api/v1/client/connectivity-ticket", {}, headers), who).toBe(sends);
      const reads = who === "owner cookie" ? 200 : 403;
      expect((await get(setup.server, "/api/v1/admin/connectivity-reports", headers)).statusCode, who).toBe(reads);
      expect((await get(setup.server, "/api/v1/admin/diag-tickets", headers)).statusCode, who).toBe(reads);
      expect(await send("/api/v1/admin/diag-tickets", { login: "grisha", preset: "outage" }, headers), who).toBe(reads === 200 ? 201 : 403);
    }
  }, 60_000);

  it("content_manager: a session that opens ContentOps alone, no extension token", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    // The role is back for the content manager's product (products plan §4.1): the login holds a session, its
    // products are ContentOps alone, and every operation off its table is refused (content-manager-operations.ts).
    const hash = await argon2.hash(CHATTER_PASSWORD, { type: argon2.argon2id });
    await setup.testDb.pool.query(
      "insert into users (username, role, password_hash) values ($1, 'content_manager', $2)",
      ["archivist", hash],
    );

    const cookie = await loginCookie(setup.server, "archivist", CHATTER_PASSWORD);
    const me = await get(setup.server, "/api/v1/auth/me", { cookie });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json<{ user: { role: string }; products: string[] }>()).toMatchObject({ user: { role: "content_manager" }, products: ["contentops"] });
    for (const path of ["/api/v1/overview", "/api/v1/team/shifts", "/api/v1/matters/waiting", "/api/v1/pages"]) {
      expect((await get(setup.server, path, { cookie })).statusCode, path).toBe(403);
    }

    const device = await setup.server.inject({
      method: "POST",
      url: "/api/v1/auth/device-tokens/password",
      payload: {
        username: "archivist",
        password: CHATTER_PASSWORD,
        label: "Firefox · Windows",
        mode: "active",
      },
    });
    expect(device.statusCode).toBe(403);

    // And nothing was minted on the way out.
    const minted = await setup.testDb.pool.query<{ count: string }>(
      "select count(*)::text as count from device_tokens",
    );
    expect(Number(minted.rows[0]?.count)).toBe(0);
  }, 60_000);
});

// The persona cutover. Persona prompts and the raw prompt lane are owner
// content: before it, any full device token could read every persona's full
// system prompt, overwrite or archive it with no audit row, and send an
// arbitrary raw prompt on the agency's provider keys. Now the four routes are
// owner-session, the owner edits through the console lane (versioned and
// audited), and the clients keep exactly what they use: the metadata catalog
// and the feature lane.
describe("§7 — AI persona prompts are owner content", () => {
  const SECRET_PROMPT = "SECRET OWNER PROMPT — never on a device token";

  /** Every device token a person can hold, whatever its role or age: a fresh
   * client sign-in (it carries a client version), a legacy token with no
   * client version at all, the chat-extension's narrow
   * token, a team lead's and the owner's own. */
  async function everyDeviceToken(activeApp: AppContext, activeServer: NonNullable<typeof server>) {
    await registerChatter(activeApp, ["lora-fansly"]);
    const chatter = await signInDevice(activeServer, "grisha", CHATTER_PASSWORD, "Desktop · kevin");
    const legacy = await issueDeviceTokenForUserId(activeApp, {
      userId: await fixtureUserId(activeApp, "grisha"),
      label: "legacy token, no client profile",
    });
    const narrow = await activeServer.inject({
      method: "POST",
      url: "/api/v1/auth/device-tokens/password",
      headers: { "x-client-version": "chat-extension/1.0.0" },
      payload: {
        username: "grisha",
        password: CHATTER_PASSWORD,
        label: "Firefox · macOS · ChatSpace",
        mode: "active",
        client: "chat-extension",
      },
    });
    expect(narrow.statusCode, narrow.body).toBe(200);
    expect(narrow.json<{ client: string | null }>().client).toBe("chat-extension");
    const lead = await signInDevice(activeServer, "lead", LEAD_PASSWORD, "Desktop · lead-pc");
    const owner = await signInDevice(activeServer, "dmitriy", OWNER_PASSWORD, "Firefox · macOS");
    return {
      "chatter (client sign-in)": chatter.token,
      "chatter (legacy, no client profile)": legacy.token,
      "chatter (chat-extension narrow token)": narrow.json<{ token: string }>().token,
      "team_lead device token": lead.token,
      "owner device token": owner.token,
    };
  }

  function rawGatewayBody() {
    return {
      clientRequestId: randomUUID(),
      feature: "fast-reply",
      pageLabel: "lora-fansly",
      platform: "fansly",
      platformUserId: "900000001",
      conversationId: "900000001",
      model: "anthropic:claude-sonnet-4-6",
      reasoningEffort: "low",
      isRegeneration: false,
      prompt: {
        systemBlocks: [{ text: "arbitrary raw prompt", cache: "none" }],
        userBlocks: [{ text: "arbitrary raw context", cache: "none" }],
      },
    };
  }

  it("row «persona prompts are owner content»: every device token gets 403 on the four routes, the catalog stays open", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);
    const created = await setup.server.inject({
      method: "POST",
      url: "/api/v1/admin/ai/personas",
      headers: { cookie: ownerCookie },
      payload: { key: "custom:owner", displayName: "Owner Persona", systemBlock: SECRET_PROMPT },
    });
    expect(created.statusCode, created.body).toBe(200);

    // The gateway is ON with a provider that must never be reached: a 403 here
    // is the route refusing the principal, not a flag-off 503.
    setup.app.config.chatMuseAiGatewayEnabled = true;
    let providerCalls = 0;
    setup.app.aiGatewayProvider = {
      provider: "anthropic",
      async *stream() {
        providerCalls += 1;
        yield* [];
        throw new Error("the raw gateway must not reach the provider for a device token");
      },
    };
    setup.app.aiGatewayOpenrouterProvider = {
      provider: "openrouter",
      async *stream() {
        providerCalls += 1;
        yield* [];
        throw new Error("the raw gateway must not reach the provider for a device token");
      },
    };
    setup.app.aiGatewayAistarProvider = setup.app.aiGatewayOpenrouterProvider;
    try {
      const tokens = await everyDeviceToken(setup.app, setup.server);
      for (const [who, token] of Object.entries(tokens)) {
        const bearer = { authorization: `Bearer ${token}` };
        const fullText = await get(setup.server, "/api/v1/ai/personas", bearer);
        expect(fullText.statusCode, `${who} GET /ai/personas`).toBe(403);
        expect(fullText.body, who).not.toContain("SECRET");

        const overwrite = await setup.server.inject({
          method: "PUT",
          url: "/api/v1/ai/personas/custom:owner",
          headers: bearer,
          payload: { displayName: "Hijacked", systemBlock: "hijacked prompt" },
        });
        expect(overwrite.statusCode, `${who} PUT /ai/personas/:key`).toBe(403);

        const archive = await setup.server.inject({
          method: "DELETE",
          url: "/api/v1/ai/personas/custom:owner",
          headers: bearer,
        });
        expect(archive.statusCode, `${who} DELETE /ai/personas/:key`).toBe(403);

        const rawPrompt = await setup.server.inject({
          method: "POST",
          url: "/api/v1/ai/gateway/stream",
          headers: bearer,
          payload: rawGatewayBody(),
        });
        expect(rawPrompt.statusCode, `${who} POST /ai/gateway/stream`).toBe(403);

        // The owner console's full-text lane was already closed to bearers.
        expect((await get(setup.server, "/api/v1/admin/ai/personas", bearer)).statusCode, who)
          .toBe(403);

        // What the clients actually use stays open: metadata, no prompt text.
        const catalog = await get(setup.server, "/api/v1/ai/persona-catalog", bearer);
        expect(catalog.statusCode, `${who} GET /ai/persona-catalog`).toBe(200);
        expect(catalog.json<{ personas: Array<{ key: string }> }>().personas.map((row) => row.key))
          .toContain("custom:owner");
        expect(catalog.body, who).not.toContain("SECRET");
      }

      // A chatter's own cookie session (the cabinet) is not the owner console
      // either: the same four routes and the console lane answer 403.
      const chatterCookie = { cookie: await loginCookie(setup.server, "grisha", CHATTER_PASSWORD) };
      for (const [method, url, payload] of [
        ["GET", "/api/v1/ai/personas", undefined],
        ["PUT", "/api/v1/ai/personas/custom:owner", { displayName: "Hijacked", systemBlock: "hijacked prompt" }],
        ["DELETE", "/api/v1/ai/personas/custom:owner", undefined],
        ["POST", "/api/v1/ai/gateway/stream", rawGatewayBody()],
        ["GET", "/api/v1/admin/ai/personas", undefined],
      ] as const) {
        const response = await setup.server.inject({
          method,
          url,
          headers: chatterCookie,
          ...(payload === undefined ? {} : { payload }),
        });
        expect(response.statusCode, `chatter cookie ${method} ${url}`).toBe(403);
        expect(response.body, `chatter cookie ${method} ${url}`).not.toContain("SECRET");
      }
    } finally {
      setup.app.config.chatMuseAiGatewayEnabled = false;
      setup.app.aiGatewayProvider = undefined;
      setup.app.aiGatewayOpenrouterProvider = undefined;
      setup.app.aiGatewayAistarProvider = undefined;
    }

    // Nothing moved: the persona is untouched, the provider was never called
    // and no AI spend was booked by any of the refused attempts.
    expect(providerCalls).toBe(0);
    const persona = await setup.testDb.pool.query<{ revision: string; archived: boolean; system_block: string }>(
      "select revision::text, archived_at is not null as archived, system_block from ai_personas where key = 'custom:owner'",
    );
    expect(persona.rows).toEqual([{ revision: "1", archived: false, system_block: SECRET_PROMPT }]);
    const spend = await setup.testDb.pool.query<{ count: string }>(
      "select count(*)::text as count from ai_usage_events",
    );
    expect(Number(spend.rows[0]?.count)).toBe(0);
  }, 60_000);

  it("row «persona edited»: only the owner, by cookie, through the console lane — versioned and audited", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    const ownerCookie = await loginCookie(setup.server, "dmitriy", OWNER_PASSWORD);
    const owner = { cookie: ownerCookie };

    const created = await setup.server.inject({
      method: "POST",
      url: "/api/v1/admin/ai/personas",
      headers: owner,
      payload: { key: "custom:edited", displayName: "Edited", systemBlock: "version one" },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ key: "custom:edited", version: 1, status: "active" });

    const updated = await setup.server.inject({
      method: "PUT",
      url: "/api/v1/admin/ai/personas/custom:edited",
      headers: owner,
      payload: { displayName: "Edited", systemBlock: "version two", expectedVersion: 1 },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ version: 2, systemBlock: "version two" });

    // A stale console tab cannot overwrite the newer version.
    const stale = await setup.server.inject({
      method: "PUT",
      url: "/api/v1/admin/ai/personas/custom:edited",
      headers: owner,
      payload: { displayName: "Stale", systemBlock: "stale tab", expectedVersion: 1 },
    });
    expect(stale.statusCode, stale.body).toBe(409);

    const archived = await setup.server.inject({
      method: "DELETE",
      url: "/api/v1/admin/ai/personas/custom:edited?expectedVersion=2",
      headers: owner,
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json()).toMatchObject({ version: 3, status: "archived" });

    // The retired legacy write lane answers the owner with a pointer, not a write.
    const legacyWrite = await setup.server.inject({
      method: "PUT",
      url: "/api/v1/ai/personas/custom:edited",
      headers: owner,
      payload: { displayName: "Legacy", systemBlock: "legacy last-write-wins" },
    });
    expect(legacyWrite.statusCode, legacyWrite.body).toBe(409);
    expect(legacyWrite.body).toContain("/api/v1/admin/ai/personas");

    // A team lead's dashboard session is not the owner console.
    const leadCookie = await loginCookie(setup.server, "lead", LEAD_PASSWORD);
    const leadWrite = await setup.server.inject({
      method: "POST",
      url: "/api/v1/admin/ai/personas",
      headers: { cookie: leadCookie },
      payload: { key: "custom:lead", displayName: "Lead", systemBlock: "lead prompt" },
    });
    expect(leadWrite.statusCode).toBe(403);
    expect((await get(setup.server, "/api/v1/ai/personas", { cookie: leadCookie })).statusCode)
      .toBe(403);

    // One audit row per change that happened — none for the refused ones —
    // attributed to the owner and carrying no prompt text.
    const audit = await setup.testDb.pool.query<{
      event_type: string;
      actor_user_id: string;
      source: string;
      metadata: Record<string, unknown>;
    }>(
      `select event_type, actor_user_id::text, source, metadata
         from audit_events where event_type like 'ai_persona.%' order by id`,
    );
    const ownerId = String(await fixtureUserId(setup.app, "dmitriy"));
    expect(audit.rows.map((row) => [row.event_type, row.actor_user_id, row.source])).toEqual([
      ["ai_persona.created", ownerId, "api"],
      ["ai_persona.updated", ownerId, "api"],
      ["ai_persona.archived", ownerId, "api"],
    ]);
    expect(audit.rows.map((row) => [row.metadata.previousVersion, row.metadata.version]))
      .toEqual([[null, 1], [1, 2], [2, 3]]);
    expect(JSON.stringify(audit.rows)).not.toContain("version one");
    expect(JSON.stringify(audit.rows)).not.toContain("version two");
  }, 60_000);

  it("row «client AI keeps working»: the feature lane still streams for a chatter's device token", async (context) => {
    const setup = requireSetup(context);
    if (!setup) return;
    const bundled = createBundledPersonalities()[0]!;
    await seedBundledAiPersona(setup.app.db, {
      key: bundled.id,
      displayName: bundled.name,
      systemBlock: bundled.content,
      bundledVersion: bundled.builtinVersion!,
    });
    const page = await setup.testDb.pool.query<{ id: number }>(
      "select id::int as id from pages where label = 'lora-fansly'",
    );
    await storeProxyConfig(setup.app.db, page.rows[0]!.id, {
      url: "socks5://proxy.example:1080",
      encryptedAuth: null,
      keyVersion: null,
      rateLimitScopeKey: "shared-ai-proxy",
    });
    await registerChatter(setup.app, ["lora-fansly"]);
    const legacy = await issueDeviceTokenForUserId(setup.app, {
      userId: await fixtureUserId(setup.app, "grisha"),
      label: "legacy token, no client profile",
    });
    const makeRightsProvider = (providerKind: "anthropic" | "openrouter"): AiGatewayProvider => ({
      provider: providerKind,
      async *stream() {
        yield { type: "content_delta", text: "hey you" };
        yield {
          type: "usage",
          providerResponseId: "msg_rights_matrix",
          cacheHit: false,
          usage: {
            inputTokens: 10,
            outputTokens: 2,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            costMicroUsd: 30,
            costApproximate: false,
          },
        };
        yield { type: "done", stopReason: providerKind === "openrouter" ? "stop" : "end_turn" };
      },
    });
    setup.app.config.chatMuseAiGatewayEnabled = true;
    setup.app.aiGatewayProvider = makeRightsProvider("anthropic");
    setup.app.aiGatewayOpenrouterProvider = makeRightsProvider("openrouter");
    setup.app.aiGatewayAistarProvider = makeRightsProvider("openrouter");
    try {
      const response = await setup.server.inject({
        method: "POST",
        url: "/api/v1/ai/features/fast-reply",
        headers: { authorization: `Bearer ${legacy.token}` },
        payload: {
          clientRequestId: randomUUID(),
          pageLabel: "lora-fansly",
          platform: "fansly",
          conversationRef: "900000001",
          clientContext: {
            transcript: "Fan: hey babe",
            messageCount: 1,
            fanDisplayName: "Fan",
            fanSpendingData: "",
            fanSubscriptionData: "",
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).toContain("hey you");
    } finally {
      setup.app.config.chatMuseAiGatewayEnabled = false;
      setup.app.aiGatewayProvider = undefined;
      setup.app.aiGatewayOpenrouterProvider = undefined;
      setup.app.aiGatewayAistarProvider = undefined;
    }
  }, 60_000);
});
