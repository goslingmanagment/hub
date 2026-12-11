import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { AiProviderAccountRow } from "@agency_hub_core/db";

import type { AiGatewayProviderInput } from "../apps/runtime/src/services/ai-gateway.ts";
import {
  classifyAnthropicAccountFailure,
  createAnthropicAiGatewayProvider,
  type AnthropicGatewayClient,
} from "../apps/runtime/src/services/ai-gateway-anthropic-provider.ts";
import type {
  AiProviderAccountCandidate,
  AnthropicAccountPool,
} from "../apps/runtime/src/services/ai-provider-account-pool.ts";
import type * as IncidentsModule from "../apps/runtime/src/services/notification-incidents.ts";
import { normalizeProviderStreamFailure } from "../packages/shared/src/http-client.ts";
import { anthropicKeyPoolEntries, parseAnthropicApiKeys } from "../packages/shared/src/config.ts";

const db = vi.hoisted(() => ({
  syncAiProviderAccounts: vi.fn(async () => undefined),
  listAiProviderAccounts: vi.fn(async (): Promise<AiProviderAccountRow[]> => []),
  claimAiProviderAccountProbe: vi.fn(async () => true),
  markAiProviderAccountUnavailable: vi.fn(async (): Promise<string | null> => "active"),
  markAiProviderAccountServing: vi.fn(async (): Promise<string | null> => "active"),
}));
const incidents = vi.hoisted(() => ({
  openCriticalNotificationIncident: vi.fn(async () => true),
  resolveCriticalNotificationIncident: vi.fn(async () => undefined),
}));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof IncidentsModule>()),
  ...incidents,
}));

const {
  anthropicKeyFingerprint,
  anthropicPoolOutOfCreditError,
  createAnthropicAccountPool,
} = await import("../apps/runtime/src/services/ai-provider-account-pool.ts");
const { openMessageForIncident, resolveMessageForIncident } = await import("../apps/runtime/src/services/notification-incidents.ts");

// The SDK is a runtime-package dependency (and import-banned outside the
// gateway provider); resolve it the way the runtime does, only to build errors.
const Anthropic = (await import(
  pathToFileURL(path.resolve("apps/runtime/node_modules/@anthropic-ai/sdk/index.mjs")).href
) as { default: { APIError: { generate(status: number, body: unknown, message: string, headers: Headers): Error } } }).default;

const LOW_CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

function apiError(status: number, type: string, message: string) {
  return Anthropic.APIError.generate(status, { type: "error", error: { type, message } }, message, new Headers());
}

describe("ANTHROPIC_API_KEYS", () => {
  it("keeps the accounts in the order given, comma- or line-separated", () => {
    expect(parseAnthropicApiKeys("main=sk-a, second=sk-b\nthird=sk-c")).toEqual([
      { label: "main", apiKey: "sk-a" },
      { label: "second", apiKey: "sk-b" },
      { label: "third", apiKey: "sk-c" },
    ]);
    expect(parseAnthropicApiKeys(undefined)).toEqual([]);
  });

  it("refuses to boot on a malformed list instead of dropping an account", () => {
    expect(() => parseAnthropicApiKeys("sk-only")).toThrow(/label=key/);
    expect(() => parseAnthropicApiKeys("Main=sk-a")).toThrow(/label=key/);
    expect(() => parseAnthropicApiKeys("main=")).toThrow(/label=key/);
    expect(() => parseAnthropicApiKeys("main=sk-a,main=sk-b")).toThrow(/repeats the label main/);
    expect(() => parseAnthropicApiKeys("main=sk-a,second=sk-a")).toThrow(/another label/);
  });

  it("falls back to the single ANTHROPIC_API_KEY as the account `default`", () => {
    expect(anthropicKeyPoolEntries({ anthropicApiKeys: [], anthropicApiKey: "sk-x" }))
      .toEqual([{ label: "default", apiKey: "sk-x" }]);
    expect(anthropicKeyPoolEntries({ anthropicApiKeys: [{ label: "main", apiKey: "sk-a" }], anthropicApiKey: "sk-x" }))
      .toEqual([{ label: "main", apiKey: "sk-a" }]);
    expect(anthropicKeyPoolEntries({ anthropicApiKey: null })).toEqual([]);
  });
});

describe("account-level refusals", () => {
  it.each([
    ["the production low-credit 400", apiError(400, "invalid_request_error", LOW_CREDIT), "credit_exhausted"],
    ["a reworded low-credit 400", apiError(400, "invalid_request_error", "Your credit balance is too low. Add credits."), "credit_exhausted"],
    ["a 402 billing_error", apiError(402, "billing_error", "Billing problem"), "credit_exhausted"],
    ["an unknown key (401)", apiError(401, "authentication_error", "invalid x-api-key"), "key_invalid"],
    ["a refusal by policy (403)", apiError(403, "permission_error", "not allowed"), null],
    ["a model-level 403 (disabled for workspace)", apiError(403, "permission_error", "Access to this model is disabled for this workspace."), null],
    ["a feature-level 403 (disabled in organization)", apiError(403, "permission_error", "This beta feature is disabled in your organization."), null],
    ["a disabled organization (400)", apiError(400, "invalid_request_error", "This organization has been disabled."), "key_invalid"],
    ["a disabled account (400)", apiError(400, "invalid_request_error", "Your account has been disabled for violating the Usage Policy."), "key_invalid"],
    ["a suspended organization (403)", apiError(403, "permission_error", "Your organization has been suspended."), "key_invalid"],
    ["a disabled workspace (403)", apiError(403, "permission_error", "Your workspace has been disabled."), "key_invalid"],
    ["a rate limit (429)", apiError(429, "rate_limit_error", "slow down"), null],
    ["an overload (529)", apiError(529, "overloaded_error", "overloaded"), null],
    ["another 400", apiError(400, "invalid_request_error", "The request body is invalid."), null],
  ] as const)("%s", (_name, error, expected) => {
    expect(classifyAnthropicAccountFailure(error)).toBe(expected);
  });
});

function providerInput(overrides: Partial<AiGatewayProviderInput> = {}): AiGatewayProviderInput {
  return {
    requestId: randomUUID(),
    principal: {
      authMethod: "device_token",
      user: { id: 7, username: "chatter", role: "chatter", mustChangePassword: false, assignedPages: [] },
      assignedPageIds: [11],
    },
    page: {
      id: 11,
      label: "lora-of",
      platform: "onlyfans",
      proxy: { url: "socks5://proxy.example:1080", username: "u", password: "p" },
      egressKey: "socks5://proxy.example:1080",
    },
    body: {
      clientRequestId: randomUUID(),
      feature: "fast-reply",
      pageLabel: "lora-of",
      platform: "onlyfans",
      platformUserId: "123",
      model: "anthropic:claude-sonnet-4-6",
      reasoningEffort: "off",
      isRegeneration: false,
      prompt: { systemBlocks: [{ text: "system", cache: "none" }], userBlocks: [{ text: "user", cache: "none" }] },
    },
    quota: { accepted: true, remainingRequestsToday: 10, remainingMicroUsdToday: 1_000_000 },
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function* okEvents() {
  yield { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } } };
  yield { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } };
  yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 5, output_tokens: 1 } };
}

async function collect<T>(items: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

function fakePool(accounts: AiProviderAccountCandidate[]) {
  return {
    labels: accounts.map((account) => account.label),
    ensureRegistered: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    canServe: vi.fn(async () => accounts.length > 0),
    candidates: vi.fn(async () => accounts),
    reportRefusal: vi.fn(async () => undefined),
    reportServed: vi.fn(async () => undefined),
  } satisfies AnthropicAccountPool;
}

const MAIN = { id: 1, label: "main", apiKey: "sk-main" };
const SECOND = { id: 2, label: "second", apiKey: "sk-second" };

describe("the gateway over the account pool", () => {
  function providerWith(behaviour: Record<string, () => unknown>, pool: AnthropicAccountPool) {
    const calls: string[] = [];
    const provider = createAnthropicAiGatewayProvider({
      accountPool: pool,
      createAccountClient: (apiKey): AnthropicGatewayClient => ({
        messages: {
          async create() {
            calls.push(apiKey);
            return behaviour[apiKey]!() as AsyncIterable<unknown>;
          },
        },
      }),
    });
    return { provider, calls };
  }

  it("moves to the next account when one is out of credit, and names the one that served", async () => {
    const pool = fakePool([MAIN, SECOND]);
    const { provider, calls } = providerWith({
      "sk-main": () => { throw apiError(400, "invalid_request_error", LOW_CREDIT); },
      "sk-second": () => okEvents(),
    }, pool);
    const served: number[] = [];

    const frames = await collect(provider.stream(providerInput({ onProviderAccount: (id) => served.push(id) })));

    expect(calls).toEqual(["sk-main", "sk-second"]);
    expect(frames.some((frame) => frame.type === "content_delta")).toBe(true);
    expect(served).toEqual([2]);
    expect(pool.reportRefusal).toHaveBeenCalledWith(MAIN, "credit_exhausted", { providerHttpStatus: 400 });
    expect(pool.reportServed).toHaveBeenCalledWith(SECOND);
  });

  it("moves on from a key Anthropic does not know (401)", async () => {
    const pool = fakePool([MAIN, SECOND]);
    const { provider, calls } = providerWith({
      "sk-main": () => { throw apiError(401, "authentication_error", "invalid x-api-key"); },
      "sk-second": () => okEvents(),
    }, pool);

    await collect(provider.stream(providerInput()));

    expect(calls).toEqual(["sk-main", "sk-second"]);
    expect(pool.reportRefusal).toHaveBeenCalledWith(MAIN, "key_invalid", { providerHttpStatus: 401 });
  });

  it.each([
    ["a rate limit", () => apiError(429, "rate_limit_error", "slow down")],
    ["a refusal by policy", () => apiError(403, "permission_error", "not allowed")],
    ["an overload", () => apiError(529, "overloaded_error", "overloaded")],
  ])("stays on the account after %s", async (_name, error) => {
    const pool = fakePool([MAIN, SECOND]);
    const { provider, calls } = providerWith({
      "sk-main": () => { throw error(); },
      "sk-second": () => okEvents(),
    }, pool);

    await expect(collect(provider.stream(providerInput()))).rejects.toMatchObject({ name: "AiProviderFailureError" });
    expect(calls).toEqual(["sk-main"]);
    expect(pool.reportRefusal).not.toHaveBeenCalled();
  });

  it("asks no account when the pool has none due: the call fails as billing before any request", async () => {
    const pool = fakePool([MAIN, SECOND]);
    pool.candidates.mockRejectedValueOnce(anthropicPoolOutOfCreditError());
    const { provider, calls } = providerWith({ "sk-main": () => okEvents(), "sk-second": () => okEvents() }, pool);

    const failure = await collect(provider.stream(providerInput())).catch((error: unknown) => error);
    expect(calls).toEqual([]);
    expect(normalizeProviderStreamFailure(failure)).toMatchObject({ code: "provider_billing", failurePhase: "provider_response" });
  });

  it("gives each account its own connection to the page proxy", async () => {
    const pool = fakePool([MAIN, SECOND]);
    const fetches: (typeof fetch)[] = [];
    const provider = createAnthropicAiGatewayProvider({
      accountPool: pool,
      createAccountClient: (apiKey, fetchImpl): AnthropicGatewayClient => ({
        messages: {
          async create() {
            fetches.push(fetchImpl);
            if (apiKey === "sk-main") throw apiError(400, "invalid_request_error", LOW_CREDIT);
            return okEvents();
          },
        },
      }),
    });

    await collect(provider.stream(providerInput()));
    expect(fetches).toHaveLength(2);
    expect(fetches[0]).not.toBe(fetches[1]);
  });

  it("fails with the last refusal when every account is out of credit", async () => {
    const pool = fakePool([MAIN, SECOND]);
    const { provider, calls } = providerWith({
      "sk-main": () => { throw apiError(400, "invalid_request_error", LOW_CREDIT); },
      "sk-second": () => { throw apiError(400, "invalid_request_error", LOW_CREDIT); },
    }, pool);

    await expect(collect(provider.stream(providerInput()))).rejects.toMatchObject({
      name: "AiProviderFailureError",
      providerHttpStatus: 400,
    });
    expect(calls).toEqual(["sk-main", "sk-second"]);
    expect(pool.reportRefusal).toHaveBeenCalledTimes(2);
  });
});

function accountRow(overrides: Partial<AiProviderAccountRow> & Pick<AiProviderAccountRow, "id" | "label" | "priority">): AiProviderAccountRow {
  return {
    provider: "anthropic",
    enabled: true,
    status: "active",
    statusReason: null,
    statusChangedAt: null,
    nextProbeAt: null,
    keyFingerprint: null,
    keyHint: null,
    lastSuccessAt: null,
    balanceSnapshotMicroUsd: null,
    balanceSnapshotAt: null,
    balanceSnapshotSource: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

describe("the account pool's order", () => {
  const NOW = new Date("2026-10-18T12:00:00.000Z");
  const entries = [
    { label: "main", apiKey: "sk-main" },
    { label: "second", apiKey: "sk-second" },
    { label: "third", apiKey: "sk-third" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function pool() {
    return createAnthropicAccountPool({ db: {} as never, logger: { warn: vi.fn() }, entries, now: () => NOW })!;
  }

  it("tells whether an account could serve now from a fresh read, registering keys once and claiming no probe", async () => {
    const accounts = pool();
    const main = accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 1) });
    const others = [
      accountRow({ id: 2, label: "second", priority: 2, enabled: false }),
      accountRow({ id: 3, label: "third", priority: 3, status: "invalid" }),
      // Active, but not configured here any more.
      accountRow({ id: 4, label: "retired", priority: 0 }),
    ];
    const cases: Array<[string, AiProviderAccountRow, boolean]> = [
      ["exhausted, probe in the future", main, false],
      ["exhausted, no probe time", { ...main, nextProbeAt: null }, true],
      ["exhausted, probe due now", { ...main, nextProbeAt: NOW }, true],
      ["active", { ...main, status: "active", nextProbeAt: null }, true],
      ["active but disabled", { ...main, status: "active", nextProbeAt: null, enabled: false }, false],
      ["due but disabled", { ...main, nextProbeAt: null, enabled: false }, false],
      ["invalid", { ...main, status: "invalid", nextProbeAt: null }, false],
    ];
    for (const [name, row, expected] of cases) {
      db.listAiProviderAccounts.mockResolvedValueOnce([row, ...others]);
      expect(await accounts.canServe(), name).toBe(expected);
    }
    // Every look read the table again (no 15 s copy); the keys were registered once.
    expect(db.listAiProviderAccounts).toHaveBeenCalledTimes(cases.length);
    expect(db.syncAiProviderAccounts).toHaveBeenCalledTimes(1);
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
    expect(db.markAiProviderAccountUnavailable).not.toHaveBeenCalled();
    expect(db.markAiProviderAccountServing).not.toHaveBeenCalled();
  });

  it("registers the configured keys before its first look, so a replaced key serves at once", async () => {
    // The table still holds the old key's refusal; registering the new key resets it.
    let stored = [accountRow({ id: 1, label: "main", priority: 1, status: "invalid", keyFingerprint: "old" })];
    db.syncAiProviderAccounts.mockImplementationOnce(async () => {
      stored = [{ ...stored[0]!, status: "active", keyFingerprint: anthropicKeyFingerprint("sk-main") }];
    });
    db.listAiProviderAccounts.mockImplementationOnce(async () => stored);
    const accounts = pool();

    expect(await accounts.canServe()).toBe(true);
    expect(db.syncAiProviderAccounts).toHaveBeenCalledOnce();
    expect(db.syncAiProviderAccounts).toHaveBeenCalledBefore(db.listAiProviderAccounts);
    expect(db.syncAiProviderAccounts).toHaveBeenCalledWith({}, expect.objectContaining({
      provider: "anthropic",
      accounts: expect.arrayContaining([expect.objectContaining({ label: "main", keyFingerprint: anthropicKeyFingerprint("sk-main") })]),
    }));
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
  });

  it("keeps its fresh read as the copy the next call uses, so a newly due probe is seen without a second read", async () => {
    const accounts = pool();
    const main = accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 60_000) });
    db.listAiProviderAccounts.mockResolvedValueOnce([main]);
    await expect(accounts.candidates()).rejects.toMatchObject({ providerErrorType: "billing_error" });
    // Within the copy's 15 s the probe became due (another process's clock, an owner change).
    db.listAiProviderAccounts.mockResolvedValueOnce([{ ...main, nextProbeAt: new Date(NOW.getTime() - 1) }]);

    expect(await accounts.canServe()).toBe(true);
    expect((await accounts.candidates()).map((account) => account.label)).toEqual(["main"]);
    expect(db.listAiProviderAccounts).toHaveBeenCalledTimes(2);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledOnce();
  });

  it("spends active accounts by priority, exhausted ones last, never disabled, invalid or unconfigured ones", async () => {
    db.listAiProviderAccounts.mockResolvedValueOnce([
      accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 60_000) }),
      accountRow({ id: 2, label: "second", priority: 2 }),
      accountRow({ id: 3, label: "third", priority: 3 }),
      accountRow({ id: 4, label: "gone", priority: 0 }),
    ]);

    expect((await pool().candidates()).map((account) => account.label)).toEqual(["second", "third", "main"]);
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();

    db.listAiProviderAccounts.mockResolvedValueOnce([
      accountRow({ id: 1, label: "main", priority: 1, status: "invalid" }),
      accountRow({ id: 2, label: "second", priority: 2, enabled: false }),
      accountRow({ id: 3, label: "third", priority: 3 }),
    ]);
    expect((await pool().candidates()).map((account) => account.apiKey)).toEqual(["sk-third"]);
  });

  it("puts an exhausted account above the first active one first when its hourly probe is won", async () => {
    db.listAiProviderAccounts.mockResolvedValue([
      accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() - 1) }),
      accountRow({ id: 2, label: "second", priority: 2 }),
    ]);
    db.claimAiProviderAccountProbe.mockResolvedValueOnce(true);
    expect((await pool().candidates()).map((account) => account.label)).toEqual(["main", "second"]);

    db.claimAiProviderAccountProbe.mockResolvedValueOnce(false);
    expect((await pool().candidates()).map((account) => account.label)).toEqual(["second", "main"]);
  });

  it("with no active account offers only the one exhausted account whose probe it won", async () => {
    db.listAiProviderAccounts.mockResolvedValue([
      accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 60_000) }),
      accountRow({ id: 2, label: "second", priority: 2, status: "exhausted", nextProbeAt: new Date(NOW.getTime() - 1) }),
      accountRow({ id: 3, label: "third", priority: 3, status: "exhausted", nextProbeAt: null }),
    ]);
    db.claimAiProviderAccountProbe.mockResolvedValueOnce(true);

    expect((await pool().candidates()).map((account) => account.label)).toEqual(["second"]);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledTimes(1);
  });

  it("with no active account and no probe due sends nothing: it throws the pool's billing refusal", async () => {
    db.listAiProviderAccounts.mockResolvedValue([
      accountRow({ id: 1, label: "main", priority: 1, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 60_000) }),
      // Due, but another process won its probe.
      accountRow({ id: 2, label: "second", priority: 2, status: "exhausted", nextProbeAt: new Date(NOW.getTime() - 1) }),
    ]);
    db.claimAiProviderAccountProbe.mockResolvedValueOnce(false);

    const failure = await pool().candidates().catch((error: unknown) => error);
    expect(normalizeProviderStreamFailure(failure)).toMatchObject({ code: "provider_billing" });
  });

  it("with no account enabled offers none", async () => {
    db.listAiProviderAccounts.mockResolvedValue([
      accountRow({ id: 1, label: "main", priority: 1, status: "invalid" }),
      accountRow({ id: 2, label: "second", priority: 2, enabled: false, status: "exhausted" }),
    ]);

    expect(await pool().candidates()).toEqual([]);
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
  });

  it("probes an exhausted account below the serving one too, but only when its probe is due", async () => {
    db.listAiProviderAccounts.mockResolvedValue([
      accountRow({ id: 1, label: "main", priority: 1 }),
      accountRow({ id: 2, label: "second", priority: 3, status: "exhausted", nextProbeAt: new Date(NOW.getTime() - 1) }),
      accountRow({ id: 3, label: "third", priority: 6, status: "exhausted", nextProbeAt: new Date(NOW.getTime() + 60_000) }),
    ]);

    expect((await pool().candidates()).map((account) => account.label)).toEqual(["second", "main", "third"]);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledTimes(1);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledWith({}, {
      id: 2,
      at: NOW,
      nextProbeAt: new Date(NOW.getTime() + 60 * 60 * 1000),
    });
  });
});

describe("the account pool's alerts", () => {
  const NOW = new Date("2026-12-11T12:00:00.000Z");
  const OAG = { id: 1, label: "oag", apiKey: "sk-oag" };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function pool() {
    return createAnthropicAccountPool({ db: {} as never, logger: { warn: vi.fn() }, entries: [{ label: "oag", apiKey: "sk-oag" }], now: () => NOW })!;
  }

  function subKeysOf(mock: typeof incidents.openCriticalNotificationIncident | typeof incidents.resolveCriticalNotificationIncident) {
    return (mock.mock.calls as unknown as [unknown, { subKey: string | null; errorCode?: string }][]).map(([, input]) => input.subKey);
  }

  it("an account running out of credit opens its own latch", async () => {
    db.markAiProviderAccountUnavailable.mockResolvedValueOnce("active");
    await pool().reportRefusal(OAG, "credit_exhausted", { providerHttpStatus: 400 });

    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: "ai_provider_billing",
      subKey: "account:oag",
      errorCode: "provider_billing",
    }));
  });

  it("an exhausted account whose key is then rejected pages again, on the rejected-key latch", async () => {
    db.markAiProviderAccountUnavailable.mockResolvedValueOnce("exhausted");
    await pool().reportRefusal(OAG, "key_invalid", { providerHttpStatus: 400 });

    expect(subKeysOf(incidents.openCriticalNotificationIncident)).toEqual(["account:oag:invalid"]);
    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      errorCode: "provider_auth",
    }));
  });

  it("a refusal repeating the account's state opens nothing", async () => {
    db.markAiProviderAccountUnavailable.mockResolvedValueOnce("invalid");
    await pool().reportRefusal(OAG, "key_invalid", { providerHttpStatus: 401 });

    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it.each(["invalid", "exhausted"])("an account serving again after %s resolves both of its latches", async (previous) => {
    db.markAiProviderAccountServing.mockResolvedValueOnce(previous);
    await pool().reportServed(OAG);

    expect(subKeysOf(incidents.resolveCriticalNotificationIncident)).toEqual(["account:oag", "account:oag:invalid"]);
  });

  it("names the account, never the latch's suffix, in both languages", () => {
    const opened = (subKey: string, language: "en" | "ru") => openMessageForIncident({
      kind: "ai_provider_billing",
      pageLabel: null,
      platform: null,
      subKey,
      errorSummary: "x",
    }, language).split("\n")[0]!;
    for (const language of ["en", "ru"] as const) {
      expect(opened("account:oag:invalid", language)).toContain(" oag");
      expect(opened("account:oag:invalid", language)).not.toContain("invalid");
      expect(opened("account:oag:invalid", language)).not.toBe(opened("account:oag", language));
      expect(resolveMessageForIncident({ kind: "ai_provider_billing", pageLabel: null, platform: null, subKey: "account:oag:invalid" }, language))
        .toBe(resolveMessageForIncident({ kind: "ai_provider_billing", pageLabel: null, platform: null, subKey: "account:oag" }, language));
    }
    expect(opened("account:oag:invalid", "ru")).not.toBe(opened("account:oag:invalid", "en"));
  });
});
