import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";

import type * as IncidentsModule from "../apps/runtime/src/services/notification-incidents.ts";

const db = vi.hoisted(() => ({
  getAiProviderSpend3dMicroUsd: vi.fn(async () => 0),
}));
const incidents = vi.hoisted(() => ({
  openCriticalNotificationIncident: vi.fn(async () => true),
  resolveCriticalNotificationIncident: vi.fn(async () => undefined),
}));
const report = vi.hoisted(() => ({ getAdminAiAccountsReport: vi.fn() }));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof IncidentsModule>()),
  ...incidents,
}));
vi.mock("../apps/runtime/src/services/effective-config.ts", () => ({
  loadEffectiveConfig: vi.fn(async (_db: unknown, config: unknown) => ({ ...(config as object), aiBalanceWarnDays: 2 })),
}));
vi.mock("../apps/runtime/src/services/ai-provider-accounts-report.ts", () => report);

const { runAiBalanceWatch } = await import("../apps/runtime/src/services/ai-balance-watch.ts");
const { AI_OPENROUTER_BALANCE_LOW_SUBKEY } = await import("../apps/runtime/src/services/notification-incidents.ts");

const NOW = new Date("2026-12-10T12:00:00.000Z");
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
  });

  it("reads the key's credits and pages once they run out within the warning window", async () => {
    const fetchImpl = credits(70, 66);
    // $78 over 3 days: $26/day against $4 left.
    db.getAiProviderSpend3dMicroUsd.mockResolvedValueOnce(78_000_000);

    await runAiBalanceWatch(app, NOW, { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith("https://openrouter.ai/api/v1/credits", expect.objectContaining({
      headers: { authorization: "Bearer sk-or-test" },
    }));
    expect(db.getAiProviderSpend3dMicroUsd).toHaveBeenCalledWith({}, { provider: "openrouter", now: NOW });
    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      kind: "ai_provider_billing",
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      errorCode: "provider_billing",
      errorSummary: expect.stringMatching(/about \$4\.00 left, \$26\.00\/day over 3 days\) run out about 10\.12 18:41 MSK/),
    }));
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
    // No Anthropic pool: its check does not run.
    expect(report.getAdminAiAccountsReport).not.toHaveBeenCalled();
  });

  it("says the credits are gone when nothing is left", async () => {
    db.getAiProviderSpend3dMicroUsd.mockResolvedValueOnce(0);
    await runAiBalanceWatch(app, NOW, { fetchImpl: credits(70, 70.5) });

    expect(incidents.openCriticalNotificationIncident).toHaveBeenCalledWith(app, expect.objectContaining({
      subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
      errorSummary: expect.stringContaining("OpenRouter credits have run out"),
    }));
  });

  it("resolves the latch once the credits last past the window", async () => {
    db.getAiProviderSpend3dMicroUsd.mockResolvedValueOnce(78_000_000);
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
