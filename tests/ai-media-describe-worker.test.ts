import path from "node:path";
import { pathToFileURL } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { AiMediaDescriptionRow, AiProviderAccountRow } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type * as AnthropicProviderModule from "../apps/runtime/src/services/ai-gateway-anthropic-provider.ts";
import type { MediaDescribeProviderMessage } from "../apps/runtime/src/services/ai-media-describe/describer.ts";
import type { AiMediaDescribeDeps, AiMediaSource } from "../apps/runtime/src/services/ai-media-describe/worker.ts";
import type * as EffectiveConfigModule from "../apps/runtime/src/services/effective-config.ts";
import type * as IncidentsModule from "../apps/runtime/src/services/notification-incidents.ts";
import type * as UrgentModule from "../apps/runtime/src/sync/requests/urgent.ts";

// The describer's sweep and seconds loop with the real account pool, the real
// pool client, the real engine download and the real sweep, over an in-memory
// stand-in of the tables they touch. Nothing reaches the network: the page's
// actor answers what a test scripts, and so does each account's client.

interface StoredRow extends AiMediaDescriptionRow {
  leaseUntil: Date | null;
}

interface Finalized {
  clientEventId: string;
  costMicroUsd: number;
  costApproximate: boolean;
  gatewayOutcome: string;
  errorCode: string | null;
}

const store = vi.hoisted(() => ({
  rows: new Map<number, StoredRow>(),
  accounts: [] as AiProviderAccountRow[],
  /** Every reserved ledger row's clientEventId, in order. */
  clientEventIds: [] as string[],
  finalized: [] as Finalized[],
  budget: { images: 0, microUsd: 0 },
  /** The steps whose order matters: account reads, claims, downloads, probes, sends. */
  log: [] as string[],
  /** What the page's actor answers each download, in order (a function may throw). */
  downloads: [] as unknown[],
  /** Reads of the accounts' table that fail (the database is down). */
  failAccountReads: 0,
  answers: new Map<string, () => unknown>(),
}));

const db = vi.hoisted(() => {
  const DUE = new Set(["pending", "budget_deferred", "awaiting_source"]);
  const due = (row: { status: string; nextAttemptAt: Date; leaseUntil: Date | null; pageId: number }, now: Date, pageIds: readonly number[]) =>
    DUE.has(row.status) && row.nextAttemptAt <= now && (row.leaseUntil === null || row.leaseUntil < now) && pageIds.includes(row.pageId);
  return {
    expireAwaitingSourceAiMediaDescriptions: vi.fn(async () => 0),
    listActivePagesByLabels: vi.fn(async (_db: unknown, labels: readonly string[]) =>
      labels.map((label) => ({ id: 11, label, proxy: { url: "socks5://proxy.example:1080", encryptedAuth: null } }))),
    getNotificationIncidentByKey: vi.fn(async (): Promise<{ status: string } | null> => null),
    hasWaitingAiMediaDescription: vi.fn(async (_db: unknown, input: { errorCode: string; now: Date }) =>
      [...store.rows.values()].some((row) =>
        row.status === "pending" && row.errorCode === input.errorCode && row.nextAttemptAt > input.now)),
    hasDueAiMediaDescriptions: vi.fn(async (_db: unknown, input: { pageIds: readonly number[]; now: Date }) =>
      [...store.rows.values()].some((row) => due(row, input.now, input.pageIds))),
    claimNextDueAiMediaDescription: vi.fn(async (_db: unknown, input: {
      pageIds: readonly number[];
      now: Date;
      leaseMs: number;
      leaseToken: string;
    }) => {
      const row = [...store.rows.values()]
        .filter((candidate) => due(candidate, input.now, input.pageIds))
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id - b.id)[0];
      if (!row) return null;
      row.attempts += 1;
      row.leaseToken = input.leaseToken;
      row.leaseUntil = new Date(input.now.getTime() + input.leaseMs);
      store.log.push(`claim:${row.id}`);
      return { ...row };
    }),
    finishAiMediaDescription: vi.fn(async (_db: unknown, input: {
      id: number;
      leaseToken: string;
      status: StoredRow["status"];
      now: Date;
      description?: string | null;
      errorCode?: string | null;
      nextAttemptAt?: Date;
    }) => {
      const row = store.rows.get(input.id);
      if (!row || row.leaseToken !== input.leaseToken) return false;
      row.status = input.status;
      row.description = input.description ?? null;
      row.errorCode = input.errorCode ?? null;
      row.nextAttemptAt = input.nextAttemptAt ?? input.now;
      row.leaseUntil = null;
      return true;
    }),
    isAiMediaRefRefused: vi.fn(async () => false),
    isAiMediaContentRefused: vi.fn(async () => false),
    findDescribedAiMediaByContent: vi.fn(async () => null),
    getAiMediaDescribeDay: vi.fn(async () => null),
    reserveAiMediaDescribeBudget: vi.fn(async (_db: unknown, input: { microUsd: number }) => {
      store.budget.images += 1;
      store.budget.microUsd += input.microUsd;
      return true;
    }),
    settleAiMediaDescribeBudget: vi.fn(async (_db: unknown, input: { microUsdDelta: number; releaseImage: boolean }) => {
      store.budget.microUsd += input.microUsdDelta;
      if (input.releaseImage) store.budget.images -= 1;
    }),
    getFirstAiMediaDescriptionLink: vi.fn(async () => null),
    reserveAiGatewayUsageEvent: vi.fn(async (_db: unknown, input: { event: { clientEventId: string } }) => {
      const fresh = !store.clientEventIds.includes(input.event.clientEventId);
      store.clientEventIds.push(input.event.clientEventId);
      return fresh;
    }),
    finalizeAiGatewayUsageEvent: vi.fn(async (_db: unknown, input: { event: Finalized }) => {
      const { clientEventId, costMicroUsd, costApproximate, gatewayOutcome, errorCode } = input.event;
      store.finalized.push({ clientEventId, costMicroUsd, costApproximate, gatewayOutcome, errorCode });
      return store.finalized.length;
    }),
    insertAiGenerationContent: vi.fn(async () => undefined),
    incrementAiMediaDescribeRefusals: vi.fn(async () => 1),
    // The account pool's table.
    syncAiProviderAccounts: vi.fn(async () => undefined),
    listAiProviderAccounts: vi.fn(async () => {
      store.log.push("accounts:read");
      if (store.failAccountReads > 0) {
        store.failAccountReads -= 1;
        throw new Error("canceling statement due to statement timeout");
      }
      return store.accounts.map((account) => ({ ...account }));
    }),
    claimAiProviderAccountProbe: vi.fn(async (_db: unknown, input: { id: number; at: Date; nextProbeAt: Date }) => {
      const account = store.accounts.find((candidate) => candidate.id === input.id)!;
      if (account.nextProbeAt && account.nextProbeAt > input.at) return false;
      account.nextProbeAt = input.nextProbeAt;
      store.log.push(`probe:${account.label}`);
      return true;
    }),
    markAiProviderAccountUnavailable: vi.fn(async (_db: unknown, input: {
      id: number;
      status: AiProviderAccountRow["status"];
      nextProbeAt: Date | null;
    }) => {
      const account = store.accounts.find((candidate) => candidate.id === input.id)!;
      const previous = account.status;
      account.status = input.status;
      account.nextProbeAt = input.nextProbeAt;
      return previous;
    }),
    markAiProviderAccountServing: vi.fn(async (_db: unknown, input: { id: number }) => {
      const account = store.accounts.find((candidate) => candidate.id === input.id)!;
      const previous = account.status;
      account.status = "active";
      account.nextProbeAt = null;
      return previous;
    }),
    // The engine download: the page is live, no recent download, the actor's
    // bytes in the handoff buffer.
    getSyncPage: vi.fn(async () => ({ mode: "live" })),
    latestClosedWorkForKey: vi.fn(async () => null),
    consumeSyncMediaHandoff: vi.fn(async () => ({ bytes: Buffer.from("image bytes"), contentType: "image/jpeg" })),
  };
});

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof IncidentsModule>()),
  openCriticalNotificationIncident: vi.fn(async () => true),
  resolveCriticalNotificationIncident: vi.fn(async () => undefined),
}));
vi.mock("../apps/runtime/src/services/effective-config.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof EffectiveConfigModule>()),
  loadEffectiveConfig: async (_db: unknown, config: unknown) => config,
}));
vi.mock("../apps/runtime/src/services/ai-media-describe/image.ts", () => ({
  prepareMediaImage: async () => ({ ok: true, jpeg: Buffer.from("jpeg"), width: 800, height: 600, sourceFormat: "jpeg" }),
}));
vi.mock("../apps/runtime/src/services/ai-gateway-anthropic-provider.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof AnthropicProviderModule>()),
  createPageProxyAnthropicSingleShotClient: (apiKey: string) => ({
    async create() {
      store.log.push(`send:${apiKey}`);
      const answer = store.answers.get(apiKey);
      if (!answer) throw new Error(`no answer scripted for ${apiKey}`);
      return answer();
    },
    async release() {},
  }),
}));
const urgent = vi.hoisted(() => ({
  enqueueAndWait: vi.fn(async (_ctx: unknown, input: { subject?: string }) => {
    store.log.push(`download:${(input.subject ?? "").replace(/^desc:/, "")}`);
    const next = store.downloads.shift() ?? { state: "done", result: { handoffId: 1, contentType: "image/jpeg", bytes: 11, hops: 1 } };
    return typeof next === "function" ? (next as () => unknown)() : next;
  }),
}));
vi.mock("../apps/runtime/src/sync/requests/urgent.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof UrgentModule>()),
  ...urgent,
}));

const { createAnthropicAccountPool } = await import("../apps/runtime/src/services/ai-provider-account-pool.ts");
const { AI_MEDIA_UNCONFIRMED_RETRY_MS } = await import("../apps/runtime/src/services/ai-media-describe/worker.ts");
const { runAiMediaDescribeSweepJob } = await import("../apps/runtime/src/services/ai-media-describe/sweep.ts");
const {
  AI_MEDIA_DESCRIBE_LOOP_BACKOFF_MS,
  createAiMediaDescribeLoopState,
  runAiMediaDescribeLoopTick,
} = await import("../apps/runtime/src/services/ai-media-describe/loop.ts");
const { downloadThroughSyncEngine } = await import("../apps/runtime/src/services/ai-media-describe/engine-download.ts");

// The SDK's ESM entry: the error classes the runtime's classifier checks.
const Anthropic = (await import(
  pathToFileURL(path.resolve("apps/runtime/node_modules/@anthropic-ai/sdk/index.mjs")).href
) as { default: { APIError: { generate(status: number, body: unknown, message: string, headers: Headers): Error } } }).default;

const LOW_CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
function creditRefusal() {
  return Anthropic.APIError.generate(
    400,
    { type: "error", error: { type: "invalid_request_error", message: LOW_CREDIT } },
    LOW_CREDIT,
    new Headers(),
  );
}

function described(): MediaDescribeProviderMessage {
  return { id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: "A red mug on a desk." }], usage: { input_tokens: 900, output_tokens: 10 } };
}

/** What the page's actor closes a download with. */
const closedWith = (result: unknown) => ({ state: "done", result });
const UNCONFIRMED = closedWith({ failure: "unconfirmed", httpStatus: 200 });
const TRANSPORT = closedWith({ failure: "transport", httpStatus: null });
const UNAVAILABLE_503 = closedWith({ failure: "http_status", httpStatus: 503 });
/** The actor did not answer within the wait. */
const NOT_YET = { state: "queued" };

const START = new Date("2026-12-11T12:00:00.000Z");
const MINUTE = 60_000;
const RETRY_MS = 10 * MINUTE;
let now = START;
const at = (minutes: number) => new Date(START.getTime() + minutes * MINUTE);

function account(overrides: Partial<AiProviderAccountRow> & Pick<AiProviderAccountRow, "id" | "label" | "priority">): AiProviderAccountRow {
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
const exhausted = (id: number, label: string, nextProbeAt: Date | null) =>
  account({ id, label, priority: id, status: "exhausted", nextProbeAt });

function seedRow(id: number, overrides: Partial<StoredRow> = {}) {
  store.rows.set(id, {
    id,
    pageId: 11,
    platform: "fansly",
    mediaRef: `m${id}`,
    variant: "full",
    mediaKind: "photo",
    senderRole: "fan",
    fanPlatformUserId: "700",
    status: "pending",
    description: null,
    sourceObservationId: 1,
    contentSha256: null,
    attempts: 0,
    errorCode: null,
    firstMessageAt: new Date("2026-12-11T11:00:00.000Z"),
    nextAttemptAt: new Date(START.getTime() - 1),
    leaseToken: null,
    leaseUntil: null,
    ...overrides,
  });
}

const row = (id: number) => store.rows.get(id)!;
const sends = () => store.log.filter((step) => step.startsWith("send:"));

/** A fresh process: its own account pool (nothing registered, no copy). */
function harness(options: { mediaKey?: string } = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const pool = createAnthropicAccountPool({
    db: {} as never,
    logger,
    entries: [{ label: "main", apiKey: "sk-main" }, { label: "second", apiKey: "sk-second" }],
    now: () => now,
  })!;
  const app = {
    db: {},
    logger,
    anthropicAccountPool: pool,
    config: {
      aiMediaDescribeEnabled: true,
      aiMediaDescribeLoopEnabled: true,
      aiMediaDescribePagePolicies: JSON.stringify({ "vision-page": { since: "2026-12-01T00:00:00Z" } }),
      aiMediaDescribeModel: "anthropic:claude-sonnet-5",
      aiMediaDescribeDailyImageLimit: 150,
      aiMediaDescribeDailyMicroUsdLimit: 1_000_000,
      aiMediaDescribeModelMedia: "teasers",
      encryptionKey: Buffer.alloc(32, 7),
      encryptionKeyVersion: 1,
      anthropicMediaApiKey: options.mediaKey,
    },
  } as unknown as AppContext;
  const source: AiMediaSource = {
    platform: "fansly",
    resolve: async (_app, stored) => ({ kind: "url", url: `https://cdn3.fansly.com/${stored.mediaRef}.jpeg?Signature=s`, source: "test" }),
  };
  // No client factory here: the sweep job resolves it from the app, as in production.
  const deps: Partial<AiMediaDescribeDeps> = {
    sources: new Map([["fansly", source]]),
    now: () => now,
    sleep: async () => undefined,
  };
  return {
    app,
    pool,
    deps,
    sweep: (options: { limit?: number; shouldContinue?: () => boolean } = {}) => runAiMediaDescribeSweepJob(app, deps, options),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  now = START;
  store.rows.clear();
  store.accounts = [];
  store.clientEventIds = [];
  store.finalized = [];
  store.budget = { images: 0, microUsd: 0 };
  store.log = [];
  store.downloads = [];
  store.failAccountReads = 0;
  store.answers.clear();
});

describe("the describer while no account can take a send", () => {
  it("backs the seconds loop off before any claim, download or probe outside the probe window", async () => {
    store.accounts = [exhausted(1, "main", at(30)), exhausted(2, "second", at(50))];
    seedRow(1);
    seedRow(2);
    const { app, deps } = harness();
    const state = createAiMediaDescribeLoopState();

    expect(await runAiMediaDescribeLoopTick(app, state, deps)).toBe(0);
    expect(state.backoffUntil).toBe(START.getTime() + AI_MEDIA_DESCRIBE_LOOP_BACKOFF_MS);
    // Within the pause the next tick reads nothing at all.
    now = at(0.5);
    expect(await runAiMediaDescribeLoopTick(app, state, deps)).toBe(0);

    expect(store.log).toEqual(["accounts:read"]);
    expect(db.claimNextDueAiMediaDescription).not.toHaveBeenCalled();
    expect(urgent.enqueueAndWait).not.toHaveBeenCalled();
    expect(db.consumeSyncMediaHandoff).not.toHaveBeenCalled();
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
    expect(db.markAiProviderAccountUnavailable).not.toHaveBeenCalled();
    expect([...store.rows.values()].map((stored) => [stored.attempts, stored.status])).toEqual([[0, "pending"], [0, "pending"]]);
  });

  it("claims nothing either when no account is enabled at all", async () => {
    store.accounts = [
      account({ id: 1, label: "main", priority: 1, status: "invalid" }),
      account({ id: 2, label: "second", priority: 2, enabled: false }),
    ];
    seedRow(1);
    const { sweep } = harness();

    expect(await sweep()).toEqual({ claimed: 0, sent: 0, outcomes: {}, skipped: "account_unavailable" });
    expect(db.claimNextDueAiMediaDescription).not.toHaveBeenCalled();
    expect(urgent.enqueueAndWait).not.toHaveBeenCalled();
  });

  it("claims nothing once shutdown starts, before the look at the pool or during it", async () => {
    store.accounts = [account({ id: 1, label: "main", priority: 1 })];
    seedRow(1);
    const { sweep } = harness();

    expect(await sweep({ shouldContinue: () => false })).toEqual({ claimed: 0, sent: 0, outcomes: {} });
    expect(db.listAiProviderAccounts).not.toHaveBeenCalled();

    let running = true;
    db.listAiProviderAccounts.mockImplementationOnce(async () => {
      running = false;
      return store.accounts.map((stored) => ({ ...stored }));
    });
    expect(await sweep({ shouldContinue: () => running })).toEqual({ claimed: 0, sent: 0, outcomes: {} });
    expect(db.listAiProviderAccounts).toHaveBeenCalledOnce();
    expect(db.claimNextDueAiMediaDescription).not.toHaveBeenCalled();
    expect(row(1)).toMatchObject({ attempts: 0, status: "pending" });
  });

  it("keeps the stop latch and the credit wait ahead of a due probe", async () => {
    store.accounts = [exhausted(1, "main", new Date(START.getTime() - 1))];
    seedRow(1);
    // A file put back by a credit refusal, still before its retry time.
    seedRow(2, { attempts: 1, errorCode: "provider_billing", nextAttemptAt: at(5) });
    const { sweep } = harness();

    db.getNotificationIncidentByKey.mockResolvedValueOnce({ status: "open" });
    expect(await sweep()).toMatchObject({ claimed: 0, skipped: "account_stopped" });
    expect(await sweep()).toMatchObject({ claimed: 0, skipped: "account_unavailable" });
    expect(db.listAiProviderAccounts).not.toHaveBeenCalled();
    expect(db.claimNextDueAiMediaDescription).not.toHaveBeenCalled();
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
  });

  it("registers the keys on a cold start before it looks, so a key that replaced a rejected one serves at once", async () => {
    // The table still holds the old key's rejection; registering the new key resets it.
    store.accounts = [account({ id: 1, label: "main", priority: 1, status: "invalid", keyFingerprint: "old" })];
    db.syncAiProviderAccounts.mockImplementationOnce(async () => {
      store.accounts[0] = { ...store.accounts[0]!, status: "active", keyFingerprint: "new" };
    });
    store.answers.set("sk-main", described);
    seedRow(1);
    const { sweep } = harness();

    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { described: 1 } });
    expect(db.syncAiProviderAccounts).toHaveBeenCalledOnce();
    expect(db.syncAiProviderAccounts).toHaveBeenCalledBefore(db.listAiProviderAccounts);
    expect(db.syncAiProviderAccounts).toHaveBeenCalledBefore(db.claimNextDueAiMediaDescription);
    expect(db.claimAiProviderAccountProbe).not.toHaveBeenCalled();
  });

  it("sees a probe due behind the pool's older copy and takes it only with the bytes in hand, reading the accounts once", async () => {
    store.accounts = [exhausted(1, "main", at(30))];
    store.answers.set("sk-main", described);
    seedRow(1);
    const { pool, sweep } = harness();
    // This process's copy: out of credit, the probe not due.
    await expect(pool.candidates()).rejects.toMatchObject({ providerErrorType: "billing_error" });
    // Within the copy's 15 s the owner notes a top-up: the probe is due now.
    store.accounts[0]!.nextProbeAt = null;
    store.log = [];

    expect(await sweep({ limit: 1 })).toMatchObject({ claimed: 1, sent: 1, outcomes: { described: 1 } });
    expect(store.log).toEqual(["accounts:read", "claim:1", "download:1", "probe:main", "send:sk-main"]);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledOnce();
    expect(row(1)).toMatchObject({ status: "described", description: "A red mug on a desk.", attempts: 1 });
    expect(store.accounts[0]).toMatchObject({ status: "active" });
  });

  it("stops a run that already claimed without calling the lane idle; the next run says it is", async () => {
    store.accounts = [account({ id: 1, label: "main", priority: 1 })];
    seedRow(1);
    seedRow(2);
    store.downloads.push(() => {
      // Meanwhile another process's call ran the only account dry.
      store.accounts[0] = { ...store.accounts[0]!, status: "exhausted", nextProbeAt: at(60) };
      return UNCONFIRMED;
    });
    const { sweep } = harness();

    expect(await sweep()).toEqual({ claimed: 1, sent: 0, outcomes: { download_unconfirmed: 1 } });
    expect(row(2)).toMatchObject({ attempts: 0, status: "pending" });
    expect(await sweep()).toEqual({ claimed: 0, sent: 0, outcomes: {}, skipped: "account_unavailable" });
    expect(db.claimNextDueAiMediaDescription).toHaveBeenCalledOnce();
  });

  it("leaves a dedicated media key independent of the shared pool", async () => {
    store.accounts = [exhausted(1, "main", at(30))];
    store.answers.set("sk-media", described);
    seedRow(1);
    const { sweep } = harness({ mediaKey: "sk-media" });

    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { described: 1 } });
    expect(store.log).toEqual(["claim:1", "download:1", "send:sk-media"]);
    expect(db.listAiProviderAccounts).not.toHaveBeenCalled();
    expect(db.syncAiProviderAccounts).not.toHaveBeenCalled();
  });

  it("puts the file back when the probe is refused again, waits out the hour, then probes once more", async () => {
    store.accounts = [exhausted(1, "main", new Date(START.getTime() - 1)), exhausted(2, "second", at(90))];
    store.answers.set("sk-main", () => { throw creditRefusal(); });
    // Many attempts already: a credit wait still never ends the row.
    seedRow(1, { attempts: 5 });
    seedRow(2);
    const { sweep } = harness();

    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { account_unavailable: 1 } });
    expect(row(1)).toMatchObject({ status: "pending", errorCode: "provider_billing", attempts: 6 });

    // Past the row's own wait, inside the probe's hour: nothing is claimed.
    for (const minutes of [11, 30, 59]) {
      now = at(minutes);
      expect(await sweep()).toMatchObject({ claimed: 0, skipped: "account_unavailable" });
    }
    expect(db.claimNextDueAiMediaDescription).toHaveBeenCalledOnce();
    expect(urgent.enqueueAndWait).toHaveBeenCalledOnce();
    expect(row(2)).toMatchObject({ status: "pending", attempts: 0 });

    // The next probe is due: the credit landed, both files are described.
    now = at(61);
    store.answers.set("sk-main", described);
    expect(await sweep()).toMatchObject({ claimed: 2, sent: 2, outcomes: { described: 2 } });
    expect(row(1)).toMatchObject({ status: "described", attempts: 7 });
    expect(row(2)).toMatchObject({ status: "described", attempts: 1 });
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledTimes(2);
    // One ledger row per send, never the same id twice.
    expect(store.clientEventIds).toEqual(["media-describe:1:6", "media-describe:2:1", "media-describe:1:7"]);
  });
});

describe("a download the page's browser answered unconfirmed", () => {
  it("survives a lost probe, waits an hour per unconfirmed answer past the transient budget, and describes on fresh bytes", async () => {
    store.accounts = [exhausted(1, "main", new Date(START.getTime() - 1))];
    seedRow(1);
    // Another process wins the probe between this one's look and its send.
    db.claimAiProviderAccountProbe.mockResolvedValueOnce(false);
    const { sweep } = harness();

    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { account_unavailable: 1 } });
    expect(row(1)).toMatchObject({ status: "pending", errorCode: "provider_billing", attempts: 1 });
    expect(sends()).toEqual([]);

    // The winner's probe revived the account; the credit wait runs out.
    store.accounts[0] = account({ id: 1, label: "main", priority: 1 });
    now = at(11);
    const attempts = [row(1).attempts];
    for (let round = 0; round < 5; round += 1) {
      store.downloads.push(UNCONFIRMED);
      expect(await sweep()).toMatchObject({ claimed: 1, sent: 0, outcomes: { download_unconfirmed: 1 } });
      expect(row(1)).toMatchObject({ status: "pending", errorCode: "download_unconfirmed" });
      expect(row(1).nextAttemptAt).toEqual(new Date(now.getTime() + AI_MEDIA_UNCONFIRMED_RETRY_MS));
      attempts.push(row(1).attempts);
      // Not looked at again before its hour.
      now = new Date(now.getTime() + AI_MEDIA_UNCONFIRMED_RETRY_MS - 1);
      expect(await sweep()).toMatchObject({ claimed: 0 });
      now = new Date(now.getTime() + 1);
    }

    store.answers.set("sk-main", described);
    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { described: 1 } });
    attempts.push(row(1).attempts);
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(row(1)).toMatchObject({ status: "described" });
    expect(sends()).toEqual(["send:sk-main"]);
    expect(db.claimAiProviderAccountProbe).toHaveBeenCalledOnce();
    // The waits spent no budget; each send has its own ledger row.
    expect(db.reserveAiMediaDescribeBudget).toHaveBeenCalledTimes(2);
    expect(store.clientEventIds).toEqual(["media-describe:1:1", "media-describe:1:7"]);
    expect(store.finalized).toEqual([
      { clientEventId: "media-describe:1:1", costMicroUsd: 0, costApproximate: false, gatewayOutcome: "failed", errorCode: "provider_billing" },
      expect.objectContaining({ clientEventId: "media-describe:1:7", costApproximate: false, gatewayOutcome: "completed" }),
    ]);
    expect(store.budget.images).toBe(1);
  });

  it("starts a run of real transient failures after the waits; the fourth in a row fails the row with its plain code", async () => {
    store.accounts = [account({ id: 1, label: "main", priority: 1 })];
    seedRow(1);
    const { sweep } = harness();
    for (let round = 0; round < 3; round += 1) {
      store.downloads.push(UNCONFIRMED);
      expect(await sweep()).toMatchObject({ outcomes: { download_unconfirmed: 1 } });
      now = new Date(now.getTime() + AI_MEDIA_UNCONFIRMED_RETRY_MS);
    }
    const run: Array<[unknown, string]> = [
      // The actor did not answer within the wait.
      [NOT_YET, "download_timeout:1"],
      // The bytes came, but the pool's database read failed before any send.
      [() => { now = new Date(now.getTime() + 20_000); store.failAccountReads = 1; return closedWith({ handoffId: 1 }); }, "internal_error:2"],
      [UNAVAILABLE_503, "download_http_status:3"],
    ];
    for (const [answer, errorCode] of run) {
      store.downloads.push(answer);
      await sweep();
      expect(row(1)).toMatchObject({ status: "pending", errorCode, nextAttemptAt: new Date(now.getTime() + RETRY_MS) });
      now = new Date(now.getTime() + RETRY_MS);
    }
    store.downloads.push(TRANSPORT);
    expect(await sweep()).toMatchObject({ outcomes: { failed: 1 } });
    expect(row(1)).toMatchObject({ status: "failed", errorCode: "download_transport", attempts: 7 });
    expect(sends()).toEqual([]);
  });

  it("keeps the plain codes and the four-claim budget while nothing waited, as before", async () => {
    store.accounts = [account({ id: 1, label: "main", priority: 1 })];
    seedRow(1, { attempts: 2 });
    seedRow(2, { attempts: 3, nextAttemptAt: START });
    store.downloads.push(TRANSPORT, TRANSPORT);
    const { sweep } = harness();

    expect(await sweep()).toMatchObject({ claimed: 2, outcomes: { download_retry: 1, failed: 1 } });
    expect(row(1)).toMatchObject({ status: "pending", errorCode: "download_transport", attempts: 3 });
    expect(row(2)).toMatchObject({ status: "failed", errorCode: "download_transport", attempts: 4 });
  });

  it("fails an actor that keeps throwing on the fourth claim in a row", async () => {
    store.accounts = [account({ id: 1, label: "main", priority: 1 })];
    seedRow(1);
    const { sweep } = harness();
    for (let claim = 1; claim <= 4; claim += 1) {
      store.downloads.push(() => { throw new Error("actor unreachable"); });
      expect(await sweep()).toMatchObject({ claimed: 1, outcomes: { internal_error: 1 } });
      expect(row(1)).toMatchObject(claim < 4
        ? { status: "pending", errorCode: "internal_error", attempts: claim }
        : { status: "failed", errorCode: "internal_error", attempts: 4 });
      now = new Date(now.getTime() + RETRY_MS);
    }
  });

  it("reaches the worker as `unconfirmed` from the engine's closed download, apart from a transport failure", async () => {
    const { app } = harness();
    const ctx = { db: {} as never, config: app.config };
    const input = { url: "https://cdn3.fansly.com/m1.jpeg?Signature=s", pageId: 11, descriptionId: 1 };

    urgent.enqueueAndWait.mockResolvedValueOnce(UNCONFIRMED);
    expect(await downloadThroughSyncEngine(ctx, input)).toEqual({ ok: false, reason: "unconfirmed", httpStatus: 200 });
    urgent.enqueueAndWait.mockResolvedValueOnce(TRANSPORT);
    expect(await downloadThroughSyncEngine(ctx, input)).toEqual({ ok: false, reason: "transport", httpStatus: null });
    // A failure of the engine's own is still the describer's transient one.
    urgent.enqueueAndWait.mockResolvedValueOnce(closedWith({ failure: "secret_unreadable", httpStatus: null }));
    expect(await downloadThroughSyncEngine(ctx, input)).toEqual({ ok: false, reason: "transport", httpStatus: null });
  });
});

describe("a database failure inside the pool before the send", () => {
  it.each([
    ["its read of the accounts", () => {
      // The download outlived the pool's 15 s copy; the read again fails.
      now = new Date(now.getTime() + 20_000);
      store.failAccountReads = 1;
      return closedWith({ handoffId: 1 });
    }, [account({ id: 1, label: "main", priority: 1 })]],
    ["its claim of a due probe", () => {
      db.claimAiProviderAccountProbe.mockRejectedValueOnce(new Error("could not serialize access"));
      return closedWith({ handoffId: 1 });
    }, [exhausted(1, "main", null)]],
  ])("settles a failure of %s as not sent: nothing billed, the reservation back, the row due again", async (_name, answer, accounts) => {
    store.accounts = accounts;
    seedRow(1);
    store.downloads.push(answer);
    store.answers.set("sk-main", described);
    const { sweep } = harness();

    expect(await sweep()).toMatchObject({ claimed: 1, sent: 0, outcomes: { internal_error: 1 } });
    expect(sends()).toEqual([]);
    expect(row(1)).toMatchObject({ status: "pending", errorCode: "internal_error", attempts: 1, nextAttemptAt: new Date(now.getTime() + RETRY_MS) });
    expect(store.finalized).toEqual([
      { clientEventId: "media-describe:1:1", costMicroUsd: 0, costApproximate: false, gatewayOutcome: "failed", errorCode: "internal_error" },
    ]);
    expect(store.budget).toEqual({ images: 0, microUsd: 0 });

    // Its next claim sends, under a new ledger id.
    now = new Date(now.getTime() + RETRY_MS);
    expect(await sweep()).toMatchObject({ claimed: 1, sent: 1, outcomes: { described: 1 } });
    expect(store.clientEventIds).toEqual(["media-describe:1:1", "media-describe:1:2"]);
  });
});
