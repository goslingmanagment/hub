import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getAiProviderActiveRunSpend, type Database } from "@agency_hub_core/db";

import { BURN_RUN_GAP_HOURS, BURN_WINDOW_MAX_MS } from "../apps/runtime/src/services/ai-account-balance.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";

// A provider's current paid run, the pace its balance goes at, through the
// database: $0 rows never start it, a stray paid call before a long pause is
// not part of it, and nothing outside the 3 days up to now counts. Each case
// has its own `now` a month from the others, so their rows never meet.

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach((context) => {
  if (!testDb) {
    context.skip();
  }
});

const db = () => testDb!.db as unknown as Database;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let sequence = 0;

async function spend(provider: "anthropic" | "openrouter", at: Date, costMicroUsd: number) {
  sequence += 1;
  await testDb!.pool.query(
    `insert into ai_usage_events
       (client_event_id, feature, model, provider, input_tokens, output_tokens,
        cache_write_tokens, cache_read_tokens, cost_micro_usd, completed_at)
     values ($1, 'fast-reply', 'test-model', $2, 0, 0, 0, 0, $3, $4)`,
    [`spend-run-${sequence}`, provider, costMicroUsd, at],
  );
}

const runOf = (provider: "anthropic" | "openrouter", now: Date) => getAiProviderActiveRunSpend(db(), {
  provider,
  now,
  windowMs: BURN_WINDOW_MAX_MS,
  runGapHours: BURN_RUN_GAP_HOURS,
});

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

describe("a provider's current paid run", () => {
  it("is empty without paid rows, $0 rows or none", async () => {
    const now = new Date("2026-01-10T12:00:00Z");
    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 0, runStartAt: null });

    await spend("openrouter", ago(now, 2 * DAY), 0);
    await spend("openrouter", ago(now, HOUR), 0);
    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 0, runStartAt: null });
  });

  it("never starts at a $0 row", async () => {
    const now = new Date("2026-02-10T12:00:00Z");
    // Canned answers and refusals billed nothing, days before the switch.
    await spend("openrouter", ago(now, 2.9 * DAY), 0);
    await spend("openrouter", ago(now, 2.8 * DAY), 0);
    await spend("openrouter", ago(now, 4 * HOUR), 1_000_000);
    await spend("openrouter", ago(now, 2 * HOUR), 2_000_000);
    await spend("openrouter", ago(now, 10 * 60_000), 500_000);
    // Another provider's spend is not this one's.
    await spend("anthropic", ago(now, 2 * DAY), 9_000_000);

    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 3_500_000, runStartAt: ago(now, 4 * HOUR) });
    expect(await runOf("anthropic", now)).toEqual({ spentMicroUsd: 9_000_000, runStartAt: ago(now, 2 * DAY) });
  });

  it("starts after the last pause longer than 12 hours", async () => {
    const now = new Date("2026-03-10T12:00:00Z");
    // A stray test call, another a day later, then the switch 8 hours ago.
    await spend("openrouter", ago(now, 2.9 * DAY), 300_000);
    await spend("openrouter", ago(now, 40 * HOUR), 400_000);
    await spend("openrouter", ago(now, 8 * HOUR), 1_000_000);
    await spend("openrouter", ago(now, 5 * HOUR), 1_000_000);
    await spend("openrouter", ago(now, HOUR), 1_000_000);

    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 3_000_000, runStartAt: ago(now, 8 * HOUR) });
  });

  it("keeps a steady run whole across quiet nights", async () => {
    const now = new Date("2026-04-10T12:00:00Z");
    // Pauses of at most 12 hours (exactly 12 included) never split the run.
    const hoursAgo = [71, 59, 50, 40, 30, 20, 10, 1];
    for (const hours of hoursAgo) {
      await spend("openrouter", ago(now, hours * HOUR), 2_000_000);
    }

    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 16_000_000, runStartAt: ago(now, 71 * HOUR) });
  });

  it("counts nothing older than 3 days or later than now", async () => {
    const now = new Date("2026-05-10T12:00:00Z");
    await spend("openrouter", ago(now, 3 * DAY + 60_000), 5_000_000);
    await spend("openrouter", ago(now, HOUR), 1_000_000);
    await spend("openrouter", new Date(now.getTime() + 60_000), 7_000_000);

    expect(await runOf("openrouter", now)).toEqual({ spentMicroUsd: 1_000_000, runStartAt: ago(now, HOUR) });
  });
});
