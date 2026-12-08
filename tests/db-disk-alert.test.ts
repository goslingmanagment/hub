import { beforeEach, describe, expect, it, vi } from "vitest";

const incidentMocks = vi.hoisted(() => ({
  notifyOfapiGlobalIncident: vi.fn(),
  resolveOfapiGlobalIncident: vi.fn(),
}));

vi.mock("../apps/runtime/src/services/notification-incidents.ts", () => incidentMocks);

import {
  cleanGaugeSeries,
  computeRate24h,
  computeRate7d,
  estimateRunway,
  evaluateDiskUsage,
  largestJump,
  runDbDiskUsageCheck,
  runwayLatchAction,
  type RunwaySample,
} from "../apps/runtime/src/services/db-disk-alert.ts";

const GIB = 1024 ** 3;

/** Drizzle SQL introspection (same shape as tests/page-dm.repository.test.ts):
 * the db stub never renders SQL, so read the template's chunks directly. */
function extractSqlText(query: { queryChunks?: Array<{ value?: string[] }> }): string {
  const chunks = query.queryChunks ?? [];
  return chunks.flatMap((chunk) => {
    if (typeof chunk === "object" && chunk !== null) {
      if ("queryChunks" in chunk && Array.isArray(chunk.queryChunks)) {
        return extractSqlText(chunk as { queryChunks?: Array<{ value?: string[] }> });
      }
      if ("value" in chunk && Array.isArray(chunk.value)) {
        return chunk.value;
      }
    }
    return [];
  }).join("");
}

function extractQueryParams(query: { queryChunks?: unknown[] }): unknown[] {
  const chunks = query.queryChunks ?? [];
  const values: unknown[] = [];
  for (const chunk of chunks) {
    if (typeof chunk === "object" && chunk !== null) {
      if ("queryChunks" in chunk && Array.isArray(chunk.queryChunks)) {
        values.push(...extractQueryParams(chunk as { queryChunks?: unknown[] }));
        continue;
      }
      if ("value" in chunk) {
        continue;
      }
    }
    values.push(chunk);
  }
  return values;
}

function executeMock(app: unknown) {
  return (app as { db: { execute: ReturnType<typeof vi.fn> } }).db.execute;
}

function statsFor(input: { totalGib: number; availableGib: number }) {
  const bsize = 4096;
  return {
    bsize,
    blocks: (input.totalGib * GIB) / bsize,
    bavail: (input.availableGib * GIB) / bsize,
  };
}

interface FreeSample {
  sampledAt: Date;
  freeBytes: number;
}

/** The db stub answers by SQL shape rather than call order, so a test can add
 * capacity history without renumbering every other query. */
function appStub(overrides?: {
  diskUsageAlertPercent?: number;
  databaseBytes?: number;
  history?: FreeSample[];
  databaseHistory?: FreeSample[];
}) {
  const rowsOf = (metric: string, samples: FreeSample[] | undefined) =>
    (samples ?? []).map((sample) => ({
      metric,
      quantile: "p50",
      value_ms: String(sample.freeBytes),
      sampled_at: sample.sampledAt,
    }));
  const historyRows = rowsOf("disk_free_bytes", overrides?.history);
  const databaseHistoryRows = rowsOf("disk_pg_database_bytes", overrides?.databaseHistory);
  return {
    config: {
      diskUsageAlertPercent: overrides?.diskUsageAlertPercent ?? 80,
    },
    db: {
      execute: vi.fn(async (query: unknown) => {
        const text = extractSqlText(query as { queryChunks?: Array<{ value?: string[] }> });
        if (text.includes("pg_database_size")) {
          return { rows: [{ bytes: String(overrides?.databaseBytes ?? 2 * GIB) }] };
        }
        if (text.includes("from ops_metric_samples")) {
          const [metric] = extractQueryParams(query as { queryChunks?: unknown[] });
          return { rows: metric === "disk_pg_database_bytes" ? databaseHistoryRows : historyRows };
        }
        return { rows: [] };
      }),
      // The census runs in a transaction; the stub hands the same db back.
      async transaction<T>(this: { execute: unknown }, run: (tx: unknown) => Promise<T>): Promise<T> {
        return run(this);
      },
    },
    logger: { warn: vi.fn(), info: vi.fn() },
  } as never;
}

beforeEach(() => {
  incidentMocks.notifyOfapiGlobalIncident.mockReset();
  incidentMocks.resolveOfapiGlobalIncident.mockReset();
});

describe("evaluateDiskUsage", () => {
  it("computes used percent from blocks/bavail and breaches at the threshold inclusively", () => {
    const usage = evaluateDiskUsage(statsFor({ totalGib: 100, availableGib: 10 }), 90);
    expect(usage.usedPercent).toBeCloseTo(90, 5);
    expect(usage.totalBytes).toBe(100 * GIB);
    expect(usage.availableBytes).toBe(10 * GIB);
    expect(usage.breached).toBe(true);

    expect(evaluateDiskUsage(statsFor({ totalGib: 100, availableGib: 10 }), 95).breached).toBe(false);
    expect(evaluateDiskUsage({ bsize: 4096, blocks: 0, bavail: 0 }, 80).breached).toBe(false);
  });
});

describe("runDbDiskUsageCheck", () => {
  it("opens the db_disk_usage incident when usage crosses the threshold", async () => {
    const app = appStub();
    const now = new Date("2026-07-05T12:15:00.000Z");
    const result = await runDbDiskUsageCheck(app, {
      now,
      statfsImpl: async () => statsFor({ totalGib: 100, availableGib: 10 }),
    });

    expect(result).toMatchObject({ breached: true, thresholdPercent: 80, databaseBytes: 2 * GIB });
    expect(result).toMatchObject({ healthy: false, usedBytes: 90 * GIB, availableBytes: 10 * GIB });
    // health upsert + capacity gauges + pg_database_size + its gauge + the
    // free-bytes and database-size histories, then the daily census: day
    // probe, two timeouts, the census
    expect(executeMock(app)).toHaveBeenCalledTimes(10);
    // Only this pass's reading: no runway, so neither runway latch is touched.
    expect(incidentMocks.resolveOfapiGlobalIncident).not.toHaveBeenCalled();
    expect(incidentMocks.notifyOfapiGlobalIncident).toHaveBeenCalledTimes(1);
    const [, input] = incidentMocks.notifyOfapiGlobalIncident.mock.calls[0]!;
    expect(input).toMatchObject({ kind: "db_disk_usage", occurredAt: now });
    expect(input.errorSummary).toContain("90.0% used");
    expect(input.errorSummary).toContain("threshold 80%");
    expect(input.errorSummary).toContain("Postgres 2.0 GiB");
  });

  it("resolves the incident when usage is back under the threshold", async () => {
    const app = appStub();
    const result = await runDbDiskUsageCheck(app, {
      statfsImpl: async () => statsFor({ totalGib: 100, availableGib: 50 }),
    });

    expect(result).toMatchObject({ breached: false });
    expect(incidentMocks.notifyOfapiGlobalIncident).not.toHaveBeenCalled();
    expect(incidentMocks.resolveOfapiGlobalIncident).toHaveBeenCalledTimes(1);
    expect(incidentMocks.resolveOfapiGlobalIncident.mock.calls[0]![1]).toMatchObject({
      kind: "db_disk_usage",
    });
  });

  it("pages at the alert percent and only records the breach: a full disk refuses nothing", async () => {
    const app = appStub({ diskUsageAlertPercent: 85 });
    const result = await runDbDiskUsageCheck(app, {
      statfsImpl: async () => statsFor({ totalGib: 100, availableGib: 4 }),
    });

    expect(result).toMatchObject({ breached: true, healthy: false, thresholdPercent: 85 });
    expect(result).not.toHaveProperty("gatePercent");
    const [healthy, breached] = extractQueryParams(executeMock(app).mock.calls[0]![0] as { queryChunks?: unknown[] });
    expect([healthy, breached]).toEqual([false, true]);
    expect(incidentMocks.notifyOfapiGlobalIncident).toHaveBeenCalledTimes(1);
    const [, input] = incidentMocks.notifyOfapiGlobalIncident.mock.calls[0]!;
    expect(input.errorSummary).toContain("threshold 85%");
    expect(input.errorSummary).not.toContain("OFAPI reads");
  });

  it("persists and alerts an unhealthy sample when the filesystem cannot be statted", async () => {
    const app = appStub();
    const now = new Date("2026-07-05T12:15:00.000Z");
    const result = await runDbDiskUsageCheck(app, {
      now,
      statfsImpl: async () => {
        throw new Error("statfs failed");
      },
    });

    expect(result).toMatchObject({
      healthy: false,
      breached: false,
      checkedAt: now,
      usedBytes: null,
      availableBytes: null,
      error: "statfs failed",
    });
    // Only the unhealthy health row — no capacity gauges when there is nothing
    // to measure (a fabricated 0 would poison the days-to-full history).
    expect(executeMock(app)).toHaveBeenCalledTimes(1);
    expect(incidentMocks.notifyOfapiGlobalIncident).toHaveBeenCalledWith(app, {
      kind: "db_disk_usage",
      errorSummary: "Disk health unavailable: statfs failed",
      occurredAt: now,
    });
    expect(incidentMocks.resolveOfapiGlobalIncident).not.toHaveBeenCalled();
  });
});


const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TOTAL = 314 * GIB;

/** Hourly readings from `days` back up to an hour before `now`; the check adds
 * its own reading at `now` (statfs), as production's history read would. */
function hourlyHistory(now: Date, days: number, free: (hoursAgo: number) => number): FreeSample[] {
  const samples: FreeSample[] = [];
  for (let h = days * 24; h >= 1; h -= 1) {
    samples.push({ sampledAt: new Date(now.getTime() - h * HOUR), freeBytes: Math.round(free(h)) });
  }
  return samples;
}

function seriesOf(now: Date, history: FreeSample[], current: number) {
  const samples: RunwaySample[] = history.map((sample) => ({ valueMs: sample.freeBytes, sampledAt: sample.sampledAt }));
  samples.push({ valueMs: current, sampledAt: now });
  return cleanGaugeSeries(samples, now);
}

async function checkWith(input: {
  now: Date;
  free: (hoursAgo: number) => number;
  days?: number;
  alertPercent?: number;
  databaseHistory?: FreeSample[];
}) {
  const history = hourlyHistory(input.now, input.days ?? 8, input.free);
  const app = appStub({
    history,
    diskUsageAlertPercent: input.alertPercent ?? 95,
    ...(input.databaseHistory ? { databaseHistory: input.databaseHistory } : {}),
  });
  const result = await runDbDiskUsageCheck(app, {
    now: input.now,
    statfsImpl: async () => ({ bsize: 1, blocks: TOTAL, bavail: Math.round(input.free(0)) }),
  });
  return { app, result };
}

/** The runway latches this check notified or resolved, by subKey. */
function runwayLatches() {
  const subKeys = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls
      .map(([, input]) => (input as { subKey?: string }).subKey)
      .filter((subKey): subKey is string => subKey !== undefined)
      .sort();
  return {
    notified: subKeys(incidentMocks.notifyOfapiGlobalIncident),
    resolved: subKeys(incidentMocks.resolveOfapiGlobalIncident),
  };
}

function summaryOf(subKey: string | undefined): string {
  const call = incidentMocks.notifyOfapiGlobalIncident.mock.calls.find(
    ([, input]) => (input as { subKey?: string }).subKey === subKey,
  );
  return (call?.[1] as { errorSummary?: string } | undefined)?.errorSummary ?? "";
}

describe("cleanGaugeSeries", () => {
  it("drops NaN, negative and future readings, sorts, and keeps the last reading of each UTC hour", () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    const series = cleanGaugeSeries([
      { valueMs: 30, sampledAt: new Date("2026-12-05T21:15:00.000Z") },
      { valueMs: 10, sampledAt: new Date("2026-12-05T20:15:00.000Z") },
      { valueMs: 11, sampledAt: new Date("2026-12-05T20:45:00.000Z") },
      { valueMs: Number.NaN, sampledAt: new Date("2026-12-05T19:15:00.000Z") },
      { valueMs: -1, sampledAt: new Date("2026-12-05T18:15:00.000Z") },
      { valueMs: 5, sampledAt: new Date("invalid") },
      { valueMs: 99, sampledAt: new Date("2026-12-05T23:15:00.000Z") },
      { valueMs: 31, sampledAt: new Date("2026-12-05T21:15:00.000Z") },
    ], now);
    expect(series).toEqual([
      { t: Date.parse("2026-12-05T20:45:00.000Z"), y: 11 },
      { t: Date.parse("2026-12-05T21:15:00.000Z"), y: 31 },
    ]);
  });
});

describe("the two rates", () => {
  const now = new Date("2026-12-05T22:15:00.000Z");

  it("needs 6 hourly intervals over 6 h for the 24h rate and skips gaps longer than 2 h", () => {
    const steady = (hours: number[]) =>
      hours.map((h) => ({ t: now.getTime() - h * HOUR, y: 100 * GIB + h * (GIB / 24) }));
    // 5 intervals: unknown.
    expect(computeRate24h(steady([5, 4, 3, 2, 1, 0]), now)).toBeNull();
    // 6 intervals over 6 h: -1 GiB a day.
    expect(computeRate24h(steady([6, 5, 4, 3, 2, 1, 0]), now)! / GIB).toBeCloseTo(-1, 9);
    // A 4 h gap is no interval: 3 + 2 intervals remain, unknown.
    expect(computeRate24h(steady([10, 9, 8, 7, 3, 2, 1]), now)).toBeNull();
    // Readings older than 24 h do not count.
    expect(computeRate24h(steady([30, 29, 28, 27, 26, 25, 24]), now)).toBeNull();
  });

  it("needs 4 days whose both ends have a reading within ±1.5 h for the 7d rate", () => {
    const reading = (hoursAgo: number) => ({ t: now.getTime() - hoursAgo * HOUR, y: 200 * GIB + hoursAgo * (GIB / 12) });
    // Boundaries 0, 24, 48, 72, 96 (4 days): -2 GiB a day, a reading 1 h off the boundary still counts.
    const four = [97, 72, 48, 24, 1].map(reading);
    expect(computeRate7d(four, now)! / GIB).toBeCloseTo(-2, 9);
    // The fourth day's far end 2 h off the boundary: 3 days, unknown.
    const three = [98, 72, 48, 24, 0].map(reading);
    expect(computeRate7d(three, now)).toBeNull();
  });

  it("finds the largest jump beyond the trend, coalescing neighbouring steps of one direction within 3 h", () => {
    // Flat at 100 GiB, then -3 GiB and -4 GiB in two consecutive hours, then +2.5 GiB.
    const values = [100, 100, 100, 97, 93, 93, 95.5, 95.5].map((gib) => gib * GIB);
    const series = values.map((y, index) => ({ t: now.getTime() - (values.length - 1 - index) * HOUR, y }));
    const jump = largestJump(series, now, 0);
    expect(jump).not.toBeNull();
    expect(jump!.bytes / GIB).toBeCloseTo(-7, 9);
    expect(jump!.from.toISOString()).toBe("2026-12-05T17:15:00.000Z");
    expect(jump!.to.toISOString()).toBe("2026-12-05T19:15:00.000Z");
    // Under 2 GiB beyond the trend is no jump.
    expect(largestJump(series.map((point) => ({ ...point, y: point.y / 10 })), now, 0)).toBeNull();
  });

  it("opens a latch on the worse rate and clears it only when both rates are measured", () => {
    const measured = { freeBytes: 70 * GIB, rate24hBytesPerDay: -1 * GIB, rate7dBytesPerDay: -1 * GIB, days: 70 };
    expect(runwayLatchAction(measured, 30)).toBe("resolve");
    expect(runwayLatchAction({ ...measured, rate7dBytesPerDay: -10 * GIB, days: 7 }, 30)).toBe("notify");
    expect(runwayLatchAction({ ...measured, rate7dBytesPerDay: null }, 30)).toBe("keep");
    expect(runwayLatchAction({ ...measured, rate24hBytesPerDay: null, rate7dBytesPerDay: null, days: null }, 30)).toBe("keep");
    expect(runwayLatchAction({ ...measured, rate24hBytesPerDay: -20 * GIB, rate7dBytesPerDay: null, days: 3.5 }, 7)).toBe("notify");
  });
});

describe("runDbDiskUsageCheck: runway by two medians", () => {
  it("reads 8 days of history for both gauges", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    const { app } = await checkWith({ now, free: () => 100 * GIB });
    const historyReads = executeMock(app).mock.calls
      .map(([query]) => query as { queryChunks?: unknown[] })
      .filter((query) => extractSqlText(query as { queryChunks?: Array<{ value?: string[] }> }).includes("from ops_metric_samples"))
      .map((query) => extractQueryParams(query));
    expect(historyReads.map(([metric]) => metric).sort()).toEqual(["disk_free_bytes", "disk_pg_database_bytes"]);
    for (const params of historyReads) {
      expect(params).toContainEqual(new Date(now.getTime() - 8 * DAY));
    }
  });

  it("a single -15.45 GiB step (2026-12-05) moves neither median: no runway alert, the jump is named", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    // -0.9 GiB a day all week, and one -15.45 GiB step between 17:15 and 18:15.
    const free = (h: number) => 69.35 * GIB + h * (0.9 * GIB / 24) + (h >= 5 ? 15.45 * GIB : 0);
    const { result } = await checkWith({ now, free });
    expect(result.rate24hBytesPerDay! / GIB).toBeCloseTo(-0.9, 6);
    expect(result.rate7dBytesPerDay! / GIB).toBeCloseTo(-0.9, 6);
    expect(result.runwayDays!).toBeGreaterThan(70);
    expect(runwayLatches()).toEqual({ notified: [], resolved: ["runway_critical", "runway_warning"] });

    // The same week over the 80% line: its alert carries the trend and the step.
    incidentMocks.notifyOfapiGlobalIncident.mockReset();
    incidentMocks.resolveOfapiGlobalIncident.mockReset();
    const databaseHistory = hourlyHistory(now, 8, (h) => 120 * GIB - h * (0.58 * GIB / 24));
    await checkWith({ now, free, alertPercent: 70, databaseHistory });
    const summary = summaryOf(undefined);
    expect(summary).toContain("rate 24h median -0.90 GiB/day, 7d median -0.90 GiB/day");
    expect(summary).toContain("runway ~77.1 days");
    expect(summary).toContain("Postgres 7d median +0.58 GiB/day");
    expect(summary).toContain("largest 24h jump -15.45 GiB at 2026-12-05 17:15Z over 1h");
  });

  it("a steady -15 GiB/day leak opens both latches", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    const { result } = await checkWith({ now, free: (h) => 85 * GIB + h * (15 * GIB / 24) });
    expect(result.rate24hBytesPerDay! / GIB).toBeCloseTo(-15, 6);
    expect(result.rate7dBytesPerDay! / GIB).toBeCloseTo(-15, 6);
    expect(runwayLatches()).toEqual({ notified: ["runway_critical", "runway_warning"], resolved: [] });
    expect(summaryOf("runway_critical")).toContain("Disk fills in ~5.7 days (threshold 7 days)");
    expect(summaryOf("runway_critical")).not.toContain("largest 24h jump");
  });

  it("12 h flat then 12 h of a -15 GiB/day leak: the 24h median warns, critical stays clear", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    const free = (h: number) => 85 * GIB + Math.min(h, 12) * (15 * GIB / 24);
    const { result } = await checkWith({ now, free });
    expect(result.rate24hBytesPerDay! / GIB).toBeCloseTo(-7.5, 6);
    expect(result.rate7dBytesPerDay!).toBe(0);
    // The numerator is the median of the newest three readings: the one an hour ago.
    expect(result.runwayDays!).toBeCloseTo((85 + 15 / 24) / 7.5, 6);
    expect(runwayLatches()).toEqual({ notified: ["runway_warning"], resolved: ["runway_critical"] });
  });

  it("a nightly job keeping 2 GiB: the hourly median misses it, the 7d median warns", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    // A -2 GiB step every night between 00:15 and 01:15 (21 h before now, then every 24 h).
    const nightsAfter = (h: number) => Math.floor((h + 2) / 24);
    const free = (h: number) => 50 * GIB + nightsAfter(h) * 2 * GIB;
    const { result } = await checkWith({ now, free });
    expect(result.rate24hBytesPerDay).toBe(0);
    expect(result.rate7dBytesPerDay! / GIB).toBeCloseTo(-2, 6);
    expect(result.runwayDays!).toBeCloseTo(25, 6);
    expect(runwayLatches()).toEqual({ notified: ["runway_warning"], resolved: ["runway_critical"] });
    expect(summaryOf("runway_warning")).toContain("rate 24h median 0.00 GiB/day, 7d median -2.00 GiB/day");
    expect(summaryOf("runway_warning")).toContain("largest 24h jump -2.00 GiB at 2026-12-05 00:15Z over 1h");
  });

  it("a +70 GiB cleanup three days ago does not blind it to a -5 GiB/day leak", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    // The cleanup lands between the readings 73 h and 72 h before now.
    const free = (h: number) => 120 * GIB + h * (5 * GIB / 24) - (h >= 73 ? 70 * GIB : 0);
    const { result } = await checkWith({ now, free });
    expect(result.rate24hBytesPerDay! / GIB).toBeCloseTo(-5, 6);
    expect(result.rate7dBytesPerDay! / GIB).toBeCloseTo(-5, 6);
    expect(result.runwayDays!).toBeCloseTo((120 + 5 / 24) / 5, 6);
    expect(runwayLatches()).toEqual({ notified: ["runway_warning"], resolved: ["runway_critical"] });
  });

  it("measures through gaps and duplicate readings", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    const history = hourlyHistory(now, 8, (h) => 85 * GIB + h * (15 * GIB / 24))
      // A worker down for 4 h this morning (no interval spans it) and for 3 h
      // around the boundary two days back (two daily windows lose an end)…
      .filter((sample) => {
        const hoursAgo = (now.getTime() - sample.sampledAt.getTime()) / HOUR;
        return !(hoursAgo >= 10 && hoursAgo <= 13) && !(hoursAgo >= 47 && hoursAgo <= 49);
      });
    // …and a second, manual check within one hour: the hour's last reading wins.
    history.push({ sampledAt: new Date(now.getTime() - 2 * HOUR + 20 * 60 * 1000), freeBytes: 85 * GIB + 1.9 * (15 * GIB / 24) });
    const series = seriesOf(now, history, 85 * GIB);
    expect(series.some((point) => point.t === now.getTime() - 2 * HOUR)).toBe(false);
    expect(series.some((point) => point.t === now.getTime() - 2 * HOUR + 20 * 60 * 1000)).toBe(true);
    expect(series.some((point) => point.t === now.getTime() - 48 * HOUR)).toBe(false);
    const runway = estimateRunway(series, now);
    expect(runway.rate24hBytesPerDay! / GIB).toBeCloseTo(-15, 0);
    expect(runway.rate7dBytesPerDay! / GIB).toBeCloseTo(-15, 6);
    // The median of the newest three readings (85.79, 85.63, 85 GiB).
    expect(runway.days!).toBeCloseTo((85 + 15 / 24) / 15, 6);
  });

  it("the 80% line pages on its own while the runway is fine", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    // 85% used, and flat all week.
    const { result } = await checkWith({ now, free: () => 0.15 * TOTAL, alertPercent: 80 });
    expect(result).toMatchObject({ breached: true, runwayDays: null, rate24hBytesPerDay: 0, rate7dBytesPerDay: 0 });
    expect(summaryOf(undefined)).toContain("threshold 80%");
    expect(summaryOf(undefined)).toContain("runway n/a (free space flat or growing)");
    expect(runwayLatches()).toEqual({ notified: [], resolved: ["runway_critical", "runway_warning"] });
  });

  it("insufficient data never clears an open latch, and a measured short runway still opens one", async () => {
    const now = new Date("2026-12-05T22:15:00.000Z");
    // 30 h of a flat disk: the 24h rate is measured, the 7d one is not.
    await checkWith({ now, days: 30 / 24, free: () => 100 * GIB });
    expect(runwayLatches()).toEqual({ notified: [], resolved: [] });

    // No history at all.
    incidentMocks.resolveOfapiGlobalIncident.mockReset();
    await checkWith({ now, days: 0, free: () => 100 * GIB });
    expect(runwayLatches()).toEqual({ notified: [], resolved: [] });

    // 30 h of a -40 GiB/day leak: the 24h rate alone opens both latches.
    incidentMocks.resolveOfapiGlobalIncident.mockReset();
    const { result } = await checkWith({ now, days: 30 / 24, free: (h) => 100 * GIB + h * (40 * GIB / 24) });
    expect(result.rate7dBytesPerDay).toBeNull();
    expect(runwayLatches()).toEqual({ notified: ["runway_critical", "runway_warning"], resolved: [] });
    expect(summaryOf("runway_critical")).toContain("7d median insufficient history");
  });
});
