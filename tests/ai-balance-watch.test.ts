import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";

import type * as IncidentsModule from "../apps/runtime/src/services/notification-incidents.ts";

const db = vi.hoisted(() => ({
  getAiProviderActiveRunSpend: vi.fn(async (): Promise<{ spentMicroUsd: number; runStartAt: Date | null }> => ({
    spentMicroUsd: 0,
    runStartAt: null,
  })),
}));
const incidents = vi.hoisted(() => ({
  openCriticalNotificationIncident: vi.fn(async () => true),
  resolveCriticalNotificationIncident: vi.fn(async () => undefined),
}));
const report = vi.hoisted(() => ({ loadAiAccountsReport: vi.fn() }));
const settings = vi.hoisted(() => ({ warnDays: 2 }));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof IncidentsModule>()),
  ...incidents,
}));
vi.mock("../apps/runtime/src/services/effective-config.ts", () => ({
  loadEffectiveConfig: vi.fn(async (_db: unknown, config: unknown) => ({ ...(config as object), aiBalanceWarnDays: settings.warnDays })),
}));
vi.mock("../apps/runtime/src/services/ai-provider-accounts-report.ts", () => report);

const { runAiBalanceWatch } = await import("../apps/runtime/src/services/ai-balance-watch.ts");
const { AI_BALANCE_LOW_SUBKEY, AI_OPENROUTER_BALANCE_LOW_SUBKEY } = await import("../apps/runtime/src/services/notification-incidents.ts");

const NOW = new Date("2026-12-10T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const before = (ms: number) => new Date(NOW.getTime() - ms);
const app = {
  db: {} as never,
  config: { openrouterApiKey: "sk-or-test" } as never,
  anthropicAccountPool: null,
  logger: { info: vi.fn(), warn: vi.fn() },
};

function credits(total: number, used: number) {
  return vi.fn(async () => new Response(JSON.stringify({ data: { total_credits: total, total_usage: used } }), { status: 200 }));
}

describe("the OpenRouter balance watch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.warnDays = 2;
  });

  it("reads the key's credits and pages once they run out within the warning window", async () => {
    const fetchImpl = credits(70, 66);
    // $78 over a run of 3 days and more: $26/day against $4 left.
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 78_000_000, runStartAt: before(80 * HOUR) });

    await runAiBalanceWatch(app, NOW, { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith("https://openrouter.ai/api/v1/credits", expect.objectContaining({
      headers: { authorization: "Bearer sk-or-test" },
    }));
    expect(db.getAiProviderActiveRunSpend).toHaveBeenCalledWith({}, {
      provider: "openrouter",
      now: NOW,
      windowMs: 72 * HOUR,
      runGapHours: 12,
    });
    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      kind: "ai_provider_billing",
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      errorCode: "provider_billing",
      errorSummary: expect.stringMatching(/about \$4\.00 left, \$26\.00\/day over 3 days\) run out about 10\.12 18:41 MSK/),
    }));
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
    // No Anthropic pool: its check does not run.
    expect(report.loadAiAccountsReport).not.toHaveBeenCalled();
  });

  it("paces a provider that just took the traffic by the hours it served", async () => {
    // Switched 3.3 h ago, $3.30 spent since: the 6 h floor makes it $13.20/day
    // (over 3 days it would be $1.10/day, 18 days of $20, and no page).
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 3_300_000, runStartAt: before(3.3 * HOUR) });

    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(70, 50) });

    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      errorSummary: expect.stringMatching(/about \$20\.00 left, \$13\.20\/day over 6h\) run out about 12\.12 03:21 MSK/),
    }));
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("says the credits are gone when nothing is left, with no pace when nothing was spent", async () => {
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 0, runStartAt: null });
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(70, 70.5) });

    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      errorSummary: expect.stringContaining("OpenRouter credits have run out"),
    }));
    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      errorSummary: expect.not.stringContaining("/day"),
    }));
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it.each([
    ["at the window", 48],
    ["just under 1.25 times it", 35.2],
  ])("holds the latch %s: neither opens nor resolves", async (_name, used) => {
    // $26/day against $52 (2 days) and $64.80 (2.49 days) left.
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 78_000_000, runStartAt: before(80 * HOUR) });
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(100, used) });

    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("resolves at 1.25 times the window", async () => {
    // $26/day against $65: 2.5 days.
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 78_000_000, runStartAt: before(80 * HOUR) });
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(100, 35) });

    expect(incidents.resolveCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
    }));
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("resolves with the warning turned off, even with nothing left", async () => {
    settings.warnDays = 0;
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 78_000_000, runStartAt: before(80 * HOUR) });
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(70, 70) });

    expect(incidents.resolveCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
    }));
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("resolves the latch once the credits last past the window", async () => {
    db.getAiProviderActiveRunSpend.mockResolvedValueOnce({ spentMicroUsd: 78_000_000, runStartAt: before(80 * HOUR) });
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(100, 34) });

    expect(incidents.resolveCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      kind: "ai_provider_billing",
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      recoveredAt: NOW,
    }));
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it.each([
    ["a network failure", vi.fn(async () => { throw new Error("socket hang up"); })],
    ["a refused read (401)", vi.fn(async () => new Response("{}", { status: 401 }))],
    ["a forbidden read (403)", vi.fn(async () => new Response("{}", { status: 403 }))],
    ["an answer without its numbers", vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }))],
  ])("moves nothing and never fails the job on %s", async (_name, fetchImpl) => {
    await expect(runAiBalanceWatch(app, NOW, { fetchImpl: fetchImpl as typeof fetch })).resolves.toBeUndefined();
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("does nothing for OpenRouter without its key", async () => {
    const fetchImpl = credits(70, 66);
    await runAiBalanceWatch({ ...app, config: {} as never }, NOW, { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

type AccountsReport = {
  dailyBurnMicroUsd: number;
  balanceWarnDays: number;
  accounts: Array<{ enabled: boolean; configured: boolean; status: "active" | "exhausted" | "invalid" }>;
  forecast: {
    leftMicroUsd: number;
    missing: string[];
    runsOutAt: string | null;
    nextCredit: null;
    gap: null;
    low: boolean;
  };
};

function accountsReport(overrides: { dailyBurnMicroUsd?: number; accounts?: AccountsReport["accounts"]; forecast?: Partial<AccountsReport["forecast"]> }) {
  const value: AccountsReport = {
    dailyBurnMicroUsd: overrides.dailyBurnMicroUsd ?? 0,
    balanceWarnDays: 2,
    accounts: overrides.accounts ?? [{ enabled: true, configured: true, status: "exhausted" }],
    forecast: { leftMicroUsd: 0, missing: [], runsOutAt: null, nextCredit: null, gap: null, low: false, ...overrides.forecast },
  };
  return { report: value, burnWindowMs: 72 * HOUR };
}

describe("the Anthropic balance watch", () => {
  const anthropicApp = { ...app, config: {} as never, anthropicAccountPool: {} as never };

  beforeEach(() => {
    vi.clearAllMocks();
    settings.warnDays = 2;
  });

  it("pages at $0 with nothing spent (no pace, so no run-out moment), without a $0.00/day pace", async () => {
    report.loadAiAccountsReport.mockResolvedValueOnce(accountsReport({ forecast: { leftMicroUsd: 0, low: true } }));

    await runAiBalanceWatch(anthropicApp, NOW);

    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(anthropicApp, expect.objectContaining({
      kind: "ai_provider_billing",
      subKey: AI_BALANCE_LOW_SUBKEY,
      errorCode: "provider_billing",
      errorSummary: expect.stringContaining("has already run out"),
    }));
    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(anthropicApp, expect.objectContaining({
      errorSummary: expect.not.stringContaining("/day"),
    }));
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
    expect(app.logger.info).toHaveBeenCalledWith(expect.objectContaining({ dailyBurnMicroUsd: 0, burnWindowMs: 72 * HOUR }), "Anthropic balance check");
  });

  it("resolves when no account is left in the pool (all disabled or invalid): nothing to measure", async () => {
    report.loadAiAccountsReport.mockResolvedValueOnce(accountsReport({
      accounts: [
        { enabled: true, configured: true, status: "invalid" },
        { enabled: false, configured: true, status: "active" },
      ],
      forecast: { leftMicroUsd: 0, low: false },
    }));

    await runAiBalanceWatch(anthropicApp, NOW);

    expect(incidents.resolveCriticalNotificationIncident).toHaveBeenCalledWith(anthropicApp, expect.objectContaining({
      subKey: AI_BALANCE_LOW_SUBKEY,
      recoveredAt: NOW,
    }));
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it.each([
    ["at the window", 48],
    ["just under 1.25 times it", 59],
  ])("holds the latch %s: neither opens nor resolves", async (_name, hours) => {
    report.loadAiAccountsReport.mockResolvedValueOnce(accountsReport({
      dailyBurnMicroUsd: 26_000_000,
      accounts: [{ enabled: true, configured: true, status: "active" }],
      forecast: { leftMicroUsd: 60_000_000, runsOutAt: new Date(NOW.getTime() + hours * HOUR).toISOString(), low: false },
    }));

    await runAiBalanceWatch(anthropicApp, NOW);

    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("resolves once the money lasts 1.25 times the window", async () => {
    report.loadAiAccountsReport.mockResolvedValueOnce(accountsReport({
      dailyBurnMicroUsd: 26_000_000,
      accounts: [{ enabled: true, configured: true, status: "active" }],
      forecast: { leftMicroUsd: 65_000_000, runsOutAt: new Date(NOW.getTime() + 60 * HOUR).toISOString(), low: false },
    }));

    await runAiBalanceWatch(anthropicApp, NOW);

    expect(incidents.resolveCriticalNotificationIncident).toHaveBeenCalledWith(anthropicApp, expect.objectContaining({
      subKey: AI_BALANCE_LOW_SUBKEY,
    }));
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });
});
