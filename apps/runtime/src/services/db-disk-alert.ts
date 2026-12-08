import { statfs } from "node:fs/promises";

import { sql } from "drizzle-orm";

import {
  insertOpsMetricSamples,
  listOpsMetricSamplesSince,
  recordStorageRelationCensus,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import {
  notifyOfapiGlobalIncident,
  resolveOfapiGlobalIncident,
} from "./notification-incidents.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

// Retention stand-down containment: fact tables now grow forever, so
// the worker checks server disk usage hourly and pages the owner (via the
// notification-incident layer — one alert per state change) when the volume
// crosses the configured threshold.
export const DB_DISK_USAGE_CHECK_QUEUE = "db.disk-usage.check";

// The worker's root filesystem lives on the same VPS disk as the Postgres
// volume, so statfs("/") reflects the disk the fact tables grow on.
const DISK_USAGE_CHECK_PATH = "/";

const DEFAULT_DISK_USAGE_ALERT_PERCENT = 80;

// G1.5 days-to-full. The 80% gauge only fires once the disk is nearly gone;
// the rate at which `disk_free_bytes` falls says WHEN it will be gone, which is
// the number that decides whether a purge can wait for a maintenance window.
// No config knobs: these are containment thresholds, not tuning surface.
const RUNWAY_WARNING_DAYS = 30;
const RUNWAY_CRITICAL_DAYS = 7;
const HOUR_MS = 60 * 60 * 1000;
const MS_PER_DAY = 24 * HOUR_MS;
const BYTES_PER_GIB = 1024 ** 3;
/** Eight days, not seven: the seventh daily window of the 7d rate starts at
 * now − 7d and needs a sample within the boundary tolerance on both sides. */
const RUNWAY_HISTORY_WINDOW_MS = 8 * MS_PER_DAY;
/** The 24h rate: the median of the rates between neighbouring hourly samples.
 * A single step (a dump written, a cleanup) is one interval of ~24 and moves a
 * median not at all, where a least-squares line through it was pulled to a
 * false «full in 5 days» (2026-12-05: one −15.45 GiB step). */
const RATE_24H_WINDOW_MS = MS_PER_DAY;
const RATE_24H_MIN_INTERVAL_MS = HOUR_MS / 2;
const RATE_24H_MAX_INTERVAL_MS = 2 * HOUR_MS;
const RATE_24H_MIN_INTERVALS = 6;
const RATE_24H_MIN_SPAN_MS = 6 * HOUR_MS;
/** The 7d rate: the median of the net change of 7 whole days counted back from
 * now. It sees what happens once a day (a nightly job that keeps 2 GiB), which
 * the hourly median misses, and one day's step or cleanup moves it not at all. */
const RATE_7D_DAYS = 7;
const RATE_7D_MIN_WINDOWS = 4;
const RATE_7D_BOUNDARY_TOLERANCE_MS = 1.5 * HOUR_MS;
/** The free bytes divided by the rate: the median of the newest readings, so
 * one odd reading moves neither way. */
const RUNWAY_FREE_SAMPLES = 3;
/** The largest single change of the last day, printed beside the rates
 * (`largestJump`). */
const JUMP_MIN_BYTES = 2 * BYTES_PER_GIB;
const JUMP_MAX_SPAN_MS = 3 * HOUR_MS;
/** Half of the 0.01 GiB the alert prints. */
const JUMP_STEP_FLOOR_BYTES = 0.005 * BYTES_PER_GIB;

export interface RunwaySample {
  valueMs: number;
  sampledAt: Date;
}

export interface SeriesPoint {
  /** Epoch milliseconds. */
  t: number;
  y: number;
}

/** A gauge series fit to measure: no NaN, negative or future reading, oldest
 * first, and one reading per UTC hour (the last one of it). */
export function cleanGaugeSeries(samples: readonly RunwaySample[], now: Date): SeriesPoint[] {
  const nowMs = now.getTime();
  const valid = samples
    .map((sample) => ({ t: sample.sampledAt.getTime(), y: sample.valueMs }))
    .filter((point) =>
      Number.isFinite(point.t) && Number.isFinite(point.y) && point.y >= 0 && point.t <= nowMs
    );
  // Stable: of two readings at the same instant the later in the input wins.
  valid.sort((a, b) => a.t - b.t);
  const byHour = new Map<number, SeriesPoint>();
  for (const point of valid) {
    byHour.set(Math.floor(point.t / HOUR_MS), point);
  }
  return [...byHour.values()];
}

export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Bytes a day, the median of the neighbouring hourly rates of the last 24 h;
 * null when fewer than 6 such intervals or less than 6 h are covered. */
export function computeRate24h(series: readonly SeriesPoint[], now: Date): number | null {
  const from = now.getTime() - RATE_24H_WINDOW_MS;
  const points = series.filter((point) => point.t >= from && point.t <= now.getTime());
  const rates: number[] = [];
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dt = b.t - a.t;
    if (dt < RATE_24H_MIN_INTERVAL_MS || dt > RATE_24H_MAX_INTERVAL_MS) {
      continue;
    }
    rates.push(((b.y - a.y) / dt) * MS_PER_DAY);
    first = Math.min(first, a.t);
    last = Math.max(last, b.t);
  }
  if (rates.length < RATE_24H_MIN_INTERVALS || last - first < RATE_24H_MIN_SPAN_MS) {
    return null;
  }
  return medianOf(rates);
}

function nearestPoint(series: readonly SeriesPoint[], at: number): SeriesPoint | null {
  let best: SeriesPoint | null = null;
  for (const point of series) {
    const distance = Math.abs(point.t - at);
    if (distance > RATE_7D_BOUNDARY_TOLERANCE_MS) {
      continue;
    }
    if (best === null || distance < Math.abs(best.t - at)) {
      best = point;
    }
  }
  return best;
}

/** Bytes a day, the median of the net change of the 7 days
 * [now − (k+1)·24h, now − k·24h]; a day counts when both of its ends have a
 * reading within ±1.5 h. null when fewer than 4 days count. */
export function computeRate7d(series: readonly SeriesPoint[], now: Date): number | null {
  const rates: number[] = [];
  for (let k = 0; k < RATE_7D_DAYS; k += 1) {
    const end = nearestPoint(series, now.getTime() - k * MS_PER_DAY);
    const start = nearestPoint(series, now.getTime() - (k + 1) * MS_PER_DAY);
    if (!end || !start || end.t <= start.t) {
      continue;
    }
    rates.push(((end.y - start.y) / (end.t - start.t)) * MS_PER_DAY);
  }
  return rates.length >= RATE_7D_MIN_WINDOWS ? medianOf(rates) : null;
}

export interface GaugeJump {
  /** The change beyond the trend, bytes (negative: free space lost). */
  bytes: number;
  from: Date;
  to: Date;
}

/** The largest change of the last 24 h beyond the trend (|Δ| ≥ 2 GiB): each
 * hourly step (readings ≤ 2 h apart) less what the trend (bytes a day) moves
 * in it; neighbouring steps of one direction coalesce while they span ≤ 3 h.
 * A step whose excess prints as 0.00 GiB (under 5 MiB) neither starts nor
 * extends a jump, so the background trickle does not stretch it. */
export function largestJump(
  series: readonly SeriesPoint[],
  now: Date,
  trendBytesPerDay: number | null,
): GaugeJump | null {
  const from = now.getTime() - RATE_24H_WINDOW_MS;
  const points = series.filter((point) => point.t >= from && point.t <= now.getTime());
  const trendPerMs = (trendBytesPerDay ?? 0) / MS_PER_DAY;
  const steps: Array<{ from: number; to: number; dy: number }> = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (b.t - a.t > RATE_24H_MAX_INTERVAL_MS) {
      continue;
    }
    const excess = b.y - a.y - trendPerMs * (b.t - a.t);
    steps.push({ from: a.t, to: b.t, dy: Math.abs(excess) < JUMP_STEP_FLOOR_BYTES ? 0 : excess });
  }
  let best: GaugeJump | null = null;
  for (let i = 0; i < steps.length; i += 1) {
    const sign = Math.sign(steps[i]!.dy);
    if (sign === 0) {
      continue;
    }
    let sum = 0;
    for (let j = i; j < steps.length; j += 1) {
      const step = steps[j]!;
      if (j > i && step.from !== steps[j - 1]!.to) break;
      if (Math.sign(step.dy) !== sign) break;
      if (step.to - steps[i]!.from > JUMP_MAX_SPAN_MS) break;
      sum += step.dy;
      if (Math.abs(sum) >= JUMP_MIN_BYTES && (best === null || Math.abs(sum) > Math.abs(best.bytes))) {
        best = { bytes: sum, from: new Date(steps[i]!.from), to: new Date(step.to) };
      }
    }
  }
  return best;
}

export interface RunwayEstimate {
  /** Median of the newest readings: the numerator of the runway. */
  freeBytes: number | null;
  /** Bytes a day by the 24h median (negative: shrinking); null: not enough data. */
  rate24hBytesPerDay: number | null;
  /** Bytes a day by the 7d median; null: not enough data. */
  rate7dBytesPerDay: number | null;
  /** The worst (smallest) runway of the measured rates that shrink; null when
   * none is measured or none shrinks. */
  days: number | null;
}

/** Both rates over one free-bytes series, and the runway the worse of them
 * gives. Pure: `now` is the check's own clock, so a replayed history is
 * deterministic. */
export function estimateRunway(series: readonly SeriesPoint[], now: Date): RunwayEstimate {
  const freeBytes = medianOf(series.slice(-RUNWAY_FREE_SAMPLES).map((point) => point.y));
  const rate24hBytesPerDay = computeRate24h(series, now);
  const rate7dBytesPerDay = computeRate7d(series, now);
  let days: number | null = null;
  if (freeBytes !== null) {
    for (const rate of [rate24hBytesPerDay, rate7dBytesPerDay]) {
      if (rate === null || !(rate < 0)) continue;
      const candidate = freeBytes / -rate;
      if (Number.isFinite(candidate) && (days === null || candidate < days)) {
        days = candidate;
      }
    }
  }
  return { freeBytes, rate24hBytesPerDay, rate7dBytesPerDay, days };
}

/** What one runway latch does on this check. A runway under the threshold by
 * either rate opens it; it is resolved only when BOTH rates are measured and
 * neither says under: missing or insufficient data never clears an open latch
 * (a restarted worker with a gap in its series must not silently clear a
 * critical). */
export function runwayLatchAction(
  runway: RunwayEstimate,
  thresholdDays: number,
): "notify" | "resolve" | "keep" {
  if (runway.days !== null && runway.days < thresholdDays) {
    return "notify";
  }
  if (runway.rate24hBytesPerDay !== null && runway.rate7dBytesPerDay !== null) {
    return "resolve";
  }
  return "keep";
}

export function resolveDiskUsageAlertPercent(
  config?: Pick<AppContext["config"], "diskUsageAlertPercent">,
) {
  return config?.diskUsageAlertPercent ?? DEFAULT_DISK_USAGE_ALERT_PERCENT;
}

export interface DiskUsageStats {
  bsize: number;
  blocks: number;
  bavail: number;
}

/**
 * Free bytes on the volume the fact tables grow on — THE one reader.
 *
 * G5's historical rewrite (services/capture-rewrite) needs the same number this
 * gauge has been trending all along, and for a while it had its own private
 * `statfs("/")` beside this one with a comment claiming they agreed. Two
 * implementations of "how much room is left" is one more than a containment
 * project can afford: the day the gauge learns about a second volume, a bind
 * mount, or a reserved-blocks correction, the rewrite's headroom law must learn
 * it in the same commit or it starts admitting runs the alarm would refuse.
 *
 * Node's `statfs` rather than PostgreSQL: `pg_stat_file` and friends need
 * superuser, and this number is about the FILESYSTEM, not the database.
 */
export async function readDiskFreeBytes(
  statfsImpl: (path: string) => Promise<DiskUsageStats> = (path) => statfs(path),
): Promise<number> {
  const stats = await statfsImpl(DISK_USAGE_CHECK_PATH);
  return Number(stats.bavail) * Number(stats.bsize);
}

export function evaluateDiskUsage(stats: DiskUsageStats, thresholdPercent: number) {
  const totalBytes = stats.blocks * stats.bsize;
  const availableBytes = stats.bavail * stats.bsize;
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0
    ? (1 - availableBytes / totalBytes) * 100
    : 0;
  return {
    usedPercent,
    usedBytes,
    totalBytes,
    availableBytes,
    breached: usedPercent >= thresholdPercent,
  };
}

export async function ensureDbDiskUsageQueue(
  boss: QueueCreationClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(boss, DB_DISK_USAGE_CHECK_QUEUE, {
    policy: "standard",
  }, createdQueues);
}

export async function ensureDbDiskUsageSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) {
    return;
  }
  // Hourly at :15, clear of the 02:00/02:30 cleanup slots.
  await boss.schedule(DB_DISK_USAGE_CHECK_QUEUE, "15 * * * *", null, { tz: "UTC" });
}

function formatGib(bytes: number) {
  return (bytes / (1024 ** 3)).toFixed(1);
}

async function persistStorageHealthSample(
  app: Pick<AppContext, "db">,
  input: {
    healthy: boolean;
    breached: boolean;
    checkedAt: Date;
    usedBytes: number | null;
    freeBytes: number | null;
    totalBytes: number | null;
    error: string | null;
  },
) {
  await app.db.execute(sql`
    insert into ofapi_storage_health_state (
      id, healthy, breached, checked_at,
      used_bytes, free_bytes, total_bytes, error, updated_at
    ) values (
      1, ${input.healthy}, ${input.breached}, ${input.checkedAt},
      ${input.usedBytes}, ${input.freeBytes}, ${input.totalBytes}, ${input.error}, ${input.checkedAt}
    )
    on conflict (id) do update set
      healthy = excluded.healthy,
      breached = excluded.breached,
      checked_at = excluded.checked_at,
      used_bytes = excluded.used_bytes,
      free_bytes = excluded.free_bytes,
      total_bytes = excluded.total_bytes,
      error = excluded.error,
      updated_at = excluded.updated_at
  `);
}

/** Basis points (percent × 100) so the gauge stays an integer: value_ms is
 * BIGINT and insertOpsMetricSamples rounds, so a fractional percent would be
 * silently truncated to whole percents — too coarse for a days-to-full slope. */
function toBasisPoints(percent: number) {
  return Math.round(percent * 100);
}

/** Capacity history for a later days-to-full slope. Three point gauges per
 * hourly check, all under quantile 'p50' (these are single readings, not
 * distributions). Deliberately alert-free: none of these metrics appears in
 * GOLDEN_SIGNAL_THRESHOLDS_MS, so nothing evaluates or pages on them here.
 * The sampler deadman skips `disk_*` rows (getLatestOpsMetricSampleAt) — an
 * hourly writer must never stand in for the minutely sampler.
 * Best-effort: a failed insert must not cost us the disk alert itself. */
async function persistDiskCapacityGauges(
  app: Pick<AppContext, "db" | "logger">,
  input: {
    checkedAt: Date;
    usedBytes: number;
    availableBytes: number;
    usedPercent: number;
  },
) {
  try {
    await insertOpsMetricSamples(app.db, [
      {
        metric: "disk_free_bytes",
        quantile: "p50",
        valueMs: Math.round(input.availableBytes),
        sampledAt: input.checkedAt,
      },
      {
        metric: "disk_used_bytes",
        quantile: "p50",
        valueMs: Math.round(input.usedBytes),
        sampledAt: input.checkedAt,
      },
      {
        metric: "disk_used_percent_bp",
        quantile: "p50",
        valueMs: toBasisPoints(input.usedPercent),
        sampledAt: input.checkedAt,
      },
    ]);
  } catch (error) {
    app.logger.warn({ err: error }, "Disk usage check failed to record capacity gauges; continuing");
  }
}

/** `disk_pg_database_bytes`, hourly, beside the disk gauges and under the same
 * rules: a `disk_` name the sampler deadman skips, no alert threshold.
 * Best-effort like them. */
async function persistDatabaseSizeGauge(
  app: Pick<AppContext, "db" | "logger">,
  input: { checkedAt: Date; databaseBytes: number },
) {
  try {
    await insertOpsMetricSamples(app.db, [{
      metric: "disk_pg_database_bytes",
      quantile: "p50",
      valueMs: Math.round(input.databaseBytes),
      sampledAt: input.checkedAt,
    }]);
  } catch (error) {
    app.logger.warn({ err: error }, "Disk usage check failed to record the database size gauge; continuing");
  }
}

/** Once a UTC day: every table's size and write counters (0285,
 * storage_relation_daily). Later checks of the day find it recorded. Catalog
 * reads only. Best-effort: a failed census never costs the disk alert. */
async function recordDailyStorageCensus(
  app: Pick<AppContext, "db" | "logger">,
  checkedAt: Date,
) {
  try {
    const rows = await recordStorageRelationCensus(app.db, checkedAt);
    if (rows !== null) {
      app.logger.info({ rows }, "Daily storage census recorded");
    }
  } catch (error) {
    app.logger.warn({ err: error }, "Daily storage census failed; continuing");
  }
}

/** Best-effort: a history read that fails leaves runway UNKNOWN (empty series
 * ⇒ no latch is opened and none is resolved), never breaks the disk alert. */
async function loadGaugeHistory(
  app: Pick<AppContext, "db" | "logger">,
  metric: "disk_free_bytes" | "disk_pg_database_bytes",
  checkedAt: Date,
): Promise<RunwaySample[]> {
  try {
    return await listOpsMetricSamplesSince(app.db, {
      metric,
      quantile: "p50",
      since: new Date(checkedAt.getTime() - RUNWAY_HISTORY_WINDOW_MS),
    });
  } catch (error) {
    app.logger.warn({ err: error, metric }, "Disk usage check failed to read capacity history; runway unknown");
    return [];
  }
}

/** GiB with its sign, two decimals: «+0.58», «-15.45». */
function formatSignedGib(bytes: number) {
  const gib = bytes / BYTES_PER_GIB;
  return `${gib > 0 ? "+" : ""}${gib.toFixed(2)}`;
}

function formatUtcMinute(at: Date) {
  return `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** The trend in words, for every alert of this check: both rates, the runway
 * they give, the database's own 7d rate and the largest change of the day. */
function describeTrend(input: {
  runway: RunwayEstimate;
  databaseRate7d: number | null;
  jump: GaugeJump | null;
}): string[] {
  const { runway } = input;
  const rate = (value: number | null) =>
    value === null ? "insufficient history" : `${formatSignedGib(value)} GiB/day`;
  const parts = [`rate 24h median ${rate(runway.rate24hBytesPerDay)}, 7d median ${rate(runway.rate7dBytesPerDay)}`];
  if (runway.days !== null) {
    parts.push(`runway ~${runway.days.toFixed(1)} days`);
  } else if (runway.rate24hBytesPerDay === null && runway.rate7dBytesPerDay === null) {
    parts.push("runway insufficient history");
  } else {
    parts.push("runway n/a (free space flat or growing)");
  }
  if (input.databaseRate7d !== null) {
    parts.push(`Postgres 7d median ${formatSignedGib(input.databaseRate7d)} GiB/day`);
  }
  if (input.jump) {
    const hours = (input.jump.to.getTime() - input.jump.from.getTime()) / HOUR_MS;
    parts.push(
      `largest 24h jump ${formatSignedGib(input.jump.bytes)} GiB`
      + ` at ${formatUtcMinute(input.jump.from)} over ${Number(hours.toFixed(1))}h`,
    );
  }
  return parts;
}

/**
 * One runway threshold = one latch of its own (`db_disk_usage:global:<subKey>`).
 * The plain `db_disk_usage` latch cannot carry these: it is already open at 88%
 * and the incident layer returns 'existing' without re-paging, so runway text
 * appended to that alert reaches nobody. What each check does to a latch:
 * `runwayLatchAction`.
 */
async function driveRunwayLatch(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    subKey: "runway_warning" | "runway_critical";
    thresholdDays: number;
    runway: RunwayEstimate;
    context: readonly string[];
    checkedAt: Date;
  },
) {
  const action = runwayLatchAction(input.runway, input.thresholdDays);
  if (action === "notify") {
    await notifyOfapiGlobalIncident(app, {
      kind: "db_disk_usage",
      subKey: input.subKey,
      errorSummary: [
        `Disk fills in ~${input.runway.days!.toFixed(1)} days (threshold ${input.thresholdDays} days)`,
        ...input.context,
      ].join("; "),
      occurredAt: input.checkedAt,
    });
    return;
  }
  if (action === "resolve") {
    await resolveOfapiGlobalIncident(app, {
      kind: "db_disk_usage",
      subKey: input.subKey,
      recoveredAt: input.checkedAt,
    });
  }
}

export async function runDbDiskUsageCheck(
  app: Pick<AppContext, "config" | "db" | "logger">,
  options?: {
    now?: Date;
    statfsImpl?: (path: string) => Promise<DiskUsageStats>;
  },
) {
  const checkedAt = options?.now ?? new Date();
  const thresholdPercent = resolveDiskUsageAlertPercent(app.config);
  const statfsImpl = options?.statfsImpl ?? ((path: string) => statfs(path));

  let stats: DiskUsageStats;
  try {
    stats = await statfsImpl(DISK_USAGE_CHECK_PATH);
  } catch (error) {
    const errorSummary = error instanceof Error ? error.message : String(error);
    await persistStorageHealthSample(app, {
      healthy: false,
      breached: false,
      checkedAt,
      usedBytes: null,
      freeBytes: null,
      totalBytes: null,
      error: errorSummary,
    });
    app.logger.warn({ err: error }, "Disk usage check failed to stat the filesystem");
    await notifyOfapiGlobalIncident(app, {
      kind: "db_disk_usage",
      errorSummary: `Disk health unavailable: ${errorSummary}`,
      occurredAt: checkedAt,
    });
    return {
      healthy: false,
      breached: false,
      checkedAt,
      usedBytes: null,
      totalBytes: null,
      availableBytes: null,
      usedPercent: null,
      thresholdPercent,
      databaseBytes: null,
      // No reading this pass ⇒ no runway and no latch traffic: the runway
      // latches are driven only from a measured series (see below).
      runwayDays: null,
      rate24hBytesPerDay: null,
      rate7dBytesPerDay: null,
      error: errorSummary,
    };
  }

  const usage = evaluateDiskUsage(stats, thresholdPercent);
  // A full disk pages the owner; it never refuses anyone's work. The sample is
  // the operator console's view of the disk, nothing reads it as a gate.
  await persistStorageHealthSample(app, {
    healthy: !usage.breached,
    breached: usage.breached,
    checkedAt,
    usedBytes: usage.usedBytes,
    freeBytes: usage.availableBytes,
    totalBytes: usage.totalBytes,
    error: null,
  });
  await persistDiskCapacityGauges(app, {
    checkedAt,
    usedBytes: usage.usedBytes,
    availableBytes: usage.availableBytes,
    usedPercent: usage.usedPercent,
  });

  // Postgres size: context for the alert text, and its own hourly gauge so
  // the database's slope is known apart from the disk's (logs, images and
  // page browsers share the disk). Best-effort.
  let databaseBytes: number | null = null;
  try {
    const result = await app.db.execute<{ bytes: string }>(
      sql`select pg_database_size(current_database())::text as bytes`,
    );
    const raw = result.rows[0]?.bytes;
    databaseBytes = raw == null ? null : Number(raw);
  } catch (error) {
    app.logger.warn({ err: error }, "Disk usage check failed to read pg_database_size; continuing");
  }
  if (databaseBytes !== null) {
    await persistDatabaseSizeGauge(app, { checkedAt, databaseBytes });
  }

  // G1.5: the gauges this check just wrote plus the last 8 days of them. This
  // pass's own reading joins the series even when its insert failed.
  const series = cleanGaugeSeries(
    [
      ...(await loadGaugeHistory(app, "disk_free_bytes", checkedAt)),
      { valueMs: usage.availableBytes, sampledAt: checkedAt },
    ],
    checkedAt,
  );
  const runway = estimateRunway(series, checkedAt);
  const databaseRate7d = computeRate7d(
    cleanGaugeSeries(
      [
        ...(await loadGaugeHistory(app, "disk_pg_database_bytes", checkedAt)),
        ...(databaseBytes !== null ? [{ valueMs: databaseBytes, sampledAt: checkedAt }] : []),
      ],
      checkedAt,
    ),
    checkedAt,
  );
  const capacityContext = [
    `free ${formatGib(usage.availableBytes)} GiB of ${formatGib(usage.totalBytes)} GiB`,
    ...(databaseBytes !== null ? [`Postgres ${formatGib(databaseBytes)} GiB`] : []),
    ...describeTrend({
      runway,
      databaseRate7d,
      jump: largestJump(series, checkedAt, runway.rate24hBytesPerDay),
    }),
  ];

  // The absolute threshold stands on its own: whatever the runway says.
  if (usage.breached) {
    await notifyOfapiGlobalIncident(app, {
      kind: "db_disk_usage",
      errorSummary: [
        `Disk ${usage.usedPercent.toFixed(1)}% used (threshold ${thresholdPercent}%)`,
        // Context only: this latch is already open at this point on most
        // passes, so nothing here pages by itself — the subKey latches below do.
        ...capacityContext,
      ].join("; "),
      occurredAt: checkedAt,
    });
  } else {
    await resolveOfapiGlobalIncident(app, {
      kind: "db_disk_usage",
      recoveredAt: checkedAt,
    });
  }

  // Warning and critical are independent latches, which costs exactly ONE
  // extra page when a warning escalates to critical (both end up open) —
  // deliberate: a single latch cannot re-page on severity without dropping the
  // latch that keeps it from paging hourly.
  await driveRunwayLatch(app, {
    subKey: "runway_warning",
    thresholdDays: RUNWAY_WARNING_DAYS,
    runway,
    context: capacityContext,
    checkedAt,
  });
  await driveRunwayLatch(app, {
    subKey: "runway_critical",
    thresholdDays: RUNWAY_CRITICAL_DAYS,
    runway,
    context: capacityContext,
    checkedAt,
  });

  // Last, after every alert: the census is context, never on the alert's path.
  await recordDailyStorageCensus(app, checkedAt);

  return {
    healthy: !usage.breached,
    ...usage,
    checkedAt,
    thresholdPercent,
    databaseBytes,
    runwayDays: runway.days,
    rate24hBytesPerDay: runway.rate24hBytesPerDay,
    rate7dBytesPerDay: runway.rate7dBytesPerDay,
    error: null,
  };
}
