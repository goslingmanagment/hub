import type { ClientAccountRegistration } from "@agency_hub_core/contracts";
import {
  listOnlyfansRegistrationActivity,
  listOnlyfansRegistrationAnchors,
  readOnlyfansRegistrationFan,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { asRecord, idToString } from "./ofapi-payloads.ts";

/**
 * «Регистрация» on OnlyFans (owner, 2026-12-05; arena «OF registration date»): the day a fan's OnlyFans account was
 * made, the one place it is told and computed.
 *
 * EXACT. OnlyFans says it as `joinDate` (a UTC midnight) on the user objects of three answers Hub already gets: the
 * chats list (`dm_conversations`), the account check (`users/list`) and the `subscriptions.expired` webhook. Each
 * writer binds the date to the user object it sits on (`joinDateOfOfapiUser`), never to a date found elsewhere in the
 * envelope, and stores it in `fans.created_at_external` (repositories/fans.ts: a stored day is never replaced nor
 * taken away). A one-off backfill reads the same answers from the archive (onlyfans-registration-backfill.ts).
 *
 * ESTIMATE. OnlyFans numbers accounts in the order they are made, so an account with no known day lies between its
 * nearest numbers with one: interpolated between them, never earlier than the lower one's day, never later than the
 * upper one's, than any later account's first sign in Hub (the envelope `U(id)`), than its own first sign on the page
 * and than today. Above the newest known number it follows the last 30 days' pace while the newest known day is at
 * most 21 days old, else it says «not later than». Computed per read, never stored. Measured on production
 * (2026-12-05): 99.9% within a day, and every truth inside its corridor.
 *
 * PRIVACY. A page learns the stored day only of a fan linked to it; any other fan is estimated from its neighbours
 * alone, as if Hub knew nothing of it (another page's activity and exact day included).
 *
 * WATCH. The known days must grow with the numbers: out of order beyond a day, or more than a few times, the estimate
 * is off (exact days only) until they do (onlyfans-registration-watch.ts opens the owner's matter).
 */

const DAY_MS = 86_400_000;
/** The earliest registration day accepted from OnlyFans. */
const JOIN_DATE_FLOOR_DAY = Date.UTC(2016, 0, 1) / DAY_MS;
/** The earliest account Hub knows (2016-09-02): a sign of activity before it is broken data. */
const ACTIVITY_FLOOR_DAY = Date.UTC(2016, 8, 2) / DAY_MS;
/** Stand-in and test accounts (999000000001+) are no OnlyFans accounts. */
const SYNTHETIC_UID_FLOOR = 999_000_000_000;
/** The newest known day this many days old or more: above it the estimate says «not later than». */
export const ONLYFANS_REGISTRATION_STALE_DAYS = 21;
/** The pace above the newest known number: the last 30 days of known days. */
const PACE_WINDOW_DAYS = 30;
/** Known days out of order by one day at most, tolerated this many times; any more, or one by more, turn the estimate off. */
export const ONLYFANS_REGISTRATION_INVERSIONS_TOLERATED = 3;
/** How many inversions a calibration keeps as samples (the owner's matter). */
const INVERSION_SAMPLES = 5;

function dayOfMs(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

function dayOf(date: Date): number {
  return dayOfMs(date.getTime());
}

/** `YYYY-MM-DD` of a day counted from the epoch, UTC. */
export function utcDayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** An OnlyFans account number the registration may be told for: 1–10 digits, no leading zero, no stand-in id. */
export function isOnlyfansRegistrationUid(value: string): boolean {
  return /^[1-9]\d{0,9}$/.test(value) && Number(value) < SYNTHETIC_UID_FLOOR;
}

const JOIN_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/**
 * OnlyFans' `joinDate` as the UTC midnight of its day, or null: a real calendar date (`YYYY-MM-DD`, or a timestamp of
 * one, read by its UTC day), not before 2016-01-01 and not after a day from `now`.
 */
export function parseOnlyfansJoinDate(value: unknown, now: Date = new Date()): Date | null {
  if (typeof value !== "string") return null;
  const match = JOIN_DATE_PATTERN.exec(value.trim());
  if (match === null) return null;
  const [, year, month, day, hours, minutes, seconds, zone] = match;
  const calendar = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const asText = new Date(calendar).toISOString().slice(0, 10);
  if (asText !== `${year}-${month}-${day}`) return null;
  let instant = calendar;
  if (hours !== undefined) {
    if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds ?? 0) > 59) return null;
    // No zone is UTC, as OnlyFans writes its days; an offset moves the moment to its UTC day.
    const offset = zone === undefined || zone === "Z" ? null : /^([+-])(\d{2}):?(\d{2})?$/.exec(zone);
    const offsetMinutes = offset === null ? 0 : (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0));
    if (Math.abs(offsetMinutes) > 14 * 60) return null;
    instant += ((Number(hours) * 60 + Number(minutes) - offsetMinutes) * 60 + Number(seconds ?? 0)) * 1000;
  }
  const utcDay = dayOfMs(instant);
  if (utcDay < JOIN_DATE_FLOOR_DAY || utcDay * DAY_MS > now.getTime() + DAY_MS) return null;
  return new Date(utcDay * DAY_MS);
}

/** The account number and registration day an OnlyFans user object carries about ITSELF; null without either. */
export function joinDateOfOfapiUser(user: Record<string, unknown> | null, now: Date = new Date()): { platformUserId: string; day: Date } | null {
  const platformUserId = idToString(user?.id);
  if (user === null || platformUserId === null || !isOnlyfansRegistrationUid(platformUserId)) return null;
  const day = parseOnlyfansJoinDate(user.joinDate, now);
  return day === null ? null : { platformUserId, day };
}

/**
 * The registration days of a `users/list` answer (`{data: {<id>: <profile>}}`): a profile counts only under its own
 * id's key, and, given the ids asked for, only one of them.
 */
export function joinDatesFromUsersList(
  body: unknown,
  askedIds: readonly string[] | null,
  now: Date = new Date(),
): Map<string, Date> {
  const out = new Map<string, Date>();
  const data = asRecord(asRecord(body)?.data);
  if (data === null) return out;
  const asked = askedIds === null ? null : new Set(askedIds);
  for (const [key, value] of Object.entries(data)) {
    const found = joinDateOfOfapiUser(asRecord(value), now);
    if (found === null || found.platformUserId !== key || (asked !== null && !asked.has(key))) continue;
    out.set(key, found.day);
  }
  return out;
}

// ── The calibration: the known days by number, and the envelope ─────────────

export interface OnlyfansRegistrationInversion {
  lowerUid: string;
  lowerOn: string;
  upperUid: string;
  upperOn: string;
}

export interface OnlyfansCalibration {
  /** Known days by account number, ascending numbers. */
  anchorUids: readonly number[];
  anchorDays: readonly number[];
  /** Signs of activity by account number, ascending, and the least day from each one on (`U`). */
  envelopeUids: readonly number[];
  envelopeMin: readonly number[];
  /** Neighbouring known days out of order, and those out of order by more than a day. */
  inversions: number;
  severeInversions: number;
  inversionSamples: readonly OnlyfansRegistrationInversion[];
  /** The estimate is off: the known days do not grow with the numbers. */
  quarantined: boolean;
  /** The newest known day; null with none. */
  newestDay: number | null;
}

/** The first index whose value is greater than `value` (`values` ascending). */
function firstAbove(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! > value) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** The first index whose value is at least `value` (`values` ascending). */
function firstAtLeast(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! >= value) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** Inversions of neighbouring known days, ascending numbers: how many, how many by more than a day, a few samples. */
export function onlyfansAnchorInversions(uids: readonly number[], days: readonly number[]): {
  inversions: number;
  severe: number;
  samples: OnlyfansRegistrationInversion[];
} {
  let inversions = 0;
  let severe = 0;
  const samples: OnlyfansRegistrationInversion[] = [];
  for (let index = 1; index < uids.length; index += 1) {
    const lower = days[index - 1]!;
    const upper = days[index]!;
    if (upper >= lower) continue;
    inversions += 1;
    if (lower - upper > 1) severe += 1;
    if (samples.length < INVERSION_SAMPLES) {
      samples.push({
        lowerUid: String(uids[index - 1]), lowerOn: utcDayString(lower),
        upperUid: String(uids[index]), upperOn: utcDayString(upper),
      });
    }
  }
  return { inversions, severe, samples };
}

/** Whether these inversions turn the estimate off. */
export function onlyfansInversionsQuarantine(inversions: number, severe: number): boolean {
  return severe > 0 || inversions > ONLYFANS_REGISTRATION_INVERSIONS_TOLERATED;
}

/**
 * The calibration from the known days and the signs of activity. A sign is dropped as broken data when it is before
 * 2016-09-02, after tomorrow, or more than a day before the known day of the nearest number at or below its own: one
 * bad row must not pull the envelope down. Pure.
 */
export function buildOnlyfansCalibration(input: {
  anchors: Iterable<{ platformUserId: string; createdAtExternal: Date }>;
  activity: Iterable<{ platformUserId: string; earliestAt: Date }>;
  now: Date;
}): OnlyfansCalibration {
  const anchors = new Map<number, number>();
  for (const anchor of input.anchors) {
    if (!isOnlyfansRegistrationUid(anchor.platformUserId)) continue;
    const uid = Number(anchor.platformUserId);
    if (!anchors.has(uid)) anchors.set(uid, dayOf(anchor.createdAtExternal));
  }
  const anchorUids = [...anchors.keys()].sort((left, right) => left - right);
  const anchorDays = anchorUids.map((uid) => anchors.get(uid)!);
  const { inversions, severe, samples } = onlyfansAnchorInversions(anchorUids, anchorDays);

  const today = dayOf(input.now);
  const signs: Array<[number, number]> = [];
  for (const sign of input.activity) {
    if (!isOnlyfansRegistrationUid(sign.platformUserId)) continue;
    const uid = Number(sign.platformUserId);
    const day = dayOf(sign.earliestAt);
    if (!Number.isFinite(day) || day < ACTIVITY_FLOOR_DAY || day > today + 1) continue;
    const below = firstAbove(anchorUids, uid) - 1;
    if (below >= 0 && day < anchorDays[below]! - 1) continue;
    signs.push([uid, day]);
  }
  signs.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const envelopeUids = signs.map(([uid]) => uid);
  const envelopeMin = signs.map(([, day]) => day);
  for (let index = envelopeMin.length - 2; index >= 0; index -= 1) {
    envelopeMin[index] = Math.min(envelopeMin[index]!, envelopeMin[index + 1]!);
  }

  return {
    anchorUids,
    anchorDays,
    envelopeUids,
    envelopeMin,
    inversions,
    severeInversions: severe,
    inversionSamples: samples,
    quarantined: onlyfansInversionsQuarantine(inversions, severe),
    newestDay: anchorDays.length === 0 ? null : Math.max(...anchorDays),
  };
}

/** The pace above `index` (account numbers a day), from the known days of the 30 days up to it; null without a span. */
function paceAt(calibration: OnlyfansCalibration, index: number): number | null {
  const uids = calibration.anchorUids;
  const days = calibration.anchorDays;
  const top = days[index]!;
  let start = index;
  while (start > 0 && days[start - 1]! >= top - PACE_WINDOW_DAYS) start -= 1;
  // One day's numbers alone are no pace: reach one known day further back.
  if (days[start]! >= top && start > 0) start -= 1;
  const span = top - days[start]!;
  const numbers = uids[index]! - uids[start]!;
  return span > 0 && numbers > 0 ? numbers / span : null;
}

export interface OnlyfansRegistrationInput {
  /** The fan's OnlyFans account number (`fanRef`). */
  platformUserId: string;
  /** The stored day (`fans.created_at_external`); null when none. */
  exactAt: Date | null;
  /** The fan is linked to the page that asks: only then is its stored day told. */
  pageFanKnown: boolean;
  /** The fan's earliest sign on the page that asks (subscription, follow, sale); null when none. */
  pageActivityAt: Date | null;
  calibration: OnlyfansCalibration | null;
  now: Date;
}

/**
 * The fan's OnlyFans registration, exact or estimated (see the file's head); null for a number that is no OnlyFans
 * account's, with no calibration or an estimate turned off (and no exact day to tell), or when its bounds contradict
 * each other by more than a day. Pure.
 */
export function onlyfansRegistrationOf(input: OnlyfansRegistrationInput): ClientAccountRegistration | null {
  if (!isOnlyfansRegistrationUid(input.platformUserId)) return null;
  if (input.pageFanKnown && input.exactAt !== null) return { kind: "exact", on: utcDayString(dayOf(input.exactAt)) };
  const calibration = input.calibration;
  if (calibration === null || calibration.quarantined) return null;

  const uid = Number(input.platformUserId);
  const today = dayOf(input.now);
  const uids = calibration.anchorUids;
  // The neighbours strictly below and above: the fan's own known day, if any, is never one of them.
  const right = firstAbove(uids, uid);
  const left = firstAtLeast(uids, uid) - 1;
  const hasLeft = left >= 0;
  const hasRight = right < uids.length;
  if (!hasLeft && !hasRight) return null;
  const leftDay = hasLeft ? calibration.anchorDays[left]! : null;
  const rightDay = hasRight ? calibration.anchorDays[right]! : null;

  // U: the least sign of a LATER account (never the fan's own, which may be another page's).
  const envelopeIndex = firstAbove(calibration.envelopeUids, uid);
  const envelope = envelopeIndex < calibration.envelopeUids.length ? calibration.envelopeMin[envelopeIndex]! : null;
  let own = input.pageActivityAt === null ? null : dayOf(input.pageActivityAt);
  if (own !== null && (own < ACTIVITY_FLOOR_DAY || own > today + 1 || (leftDay !== null && own < leftDay - 1))) own = null;

  const notEarlier = leftDay;
  let notLater = Math.min(...[today, envelope, own, rightDay].filter((day): day is number => day !== null));
  if (notEarlier !== null && notLater < notEarlier) {
    if (notLater < notEarlier - 1) return null;
    notLater = notEarlier;
  }

  let on: number;
  if (hasLeft && hasRight) {
    const leftUid = uids[left]!;
    const span = uids[right]! - leftUid;
    on = Math.round(leftDay! + (uid - leftUid) * (rightDay! - leftDay!) / span);
  } else if (hasLeft) {
    const pace = today - leftDay! > ONLYFANS_REGISTRATION_STALE_DAYS ? null : paceAt(calibration, left);
    on = pace === null ? notLater : Math.round(leftDay! + (uid - uids[left]!) / pace);
  } else {
    on = notLater;
  }
  on = Math.min(notLater, notEarlier === null ? on : Math.max(notEarlier, on));
  return {
    kind: "estimate",
    on: utcDayString(on),
    notEarlier: notEarlier === null ? null : utcDayString(notEarlier),
    notLater: utcDayString(notLater),
  };
}

// ── The calibration as the server holds it ──────────────────────────────────

/** Rebuilt from the database this often; a failed build is retried after a minute, the last good one kept. */
const CALIBRATION_TTL_MS = 20 * 60_000;
const CALIBRATION_RETRY_MS = 60_000;

interface CalibrationCache {
  calibration: OnlyfansCalibration | null;
  builtAtMs: number;
  failedAtMs: number | null;
  pending: Promise<OnlyfansCalibration | null> | null;
}

/** One cache per database handle: a process holds one, each test's app its own. */
const caches = new WeakMap<object, CalibrationCache>();

/** The calibration from the database as it is now (the watch builds it fresh every pass). */
export async function buildOnlyfansCalibrationFromDb(db: Database, now: Date = new Date()): Promise<OnlyfansCalibration> {
  const [anchors, activity] = await Promise.all([
    listOnlyfansRegistrationAnchors(db),
    listOnlyfansRegistrationActivity(db),
  ]);
  return buildOnlyfansCalibration({ anchors, activity, now });
}

/** The calibration this process holds, rebuilt when older than 20 minutes; null while none could be built. */
export async function loadOnlyfansCalibration(app: Pick<AppContext, "db" | "logger">): Promise<OnlyfansCalibration | null> {
  const nowMs = Date.now();
  let cache = caches.get(app.db);
  if (cache === undefined) {
    cache = { calibration: null, builtAtMs: 0, failedAtMs: null, pending: null };
    caches.set(app.db, cache);
  }
  if (cache.calibration !== null && nowMs - cache.builtAtMs < CALIBRATION_TTL_MS) return cache.calibration;
  if (cache.pending !== null) return cache.pending;
  if (cache.failedAtMs !== null && nowMs - cache.failedAtMs < CALIBRATION_RETRY_MS) return cache.calibration;
  const held = cache;
  held.pending = (async () => {
    try {
      const calibration = await buildOnlyfansCalibrationFromDb(app.db, new Date(nowMs));
      held.calibration = calibration;
      held.builtAtMs = Date.now();
      held.failedAtMs = null;
      if (calibration.quarantined) {
        app.logger.warn({
          anchors: calibration.anchorUids.length,
          inversions: calibration.inversions,
          severeInversions: calibration.severeInversions,
        }, "OnlyFans registration: known days out of order, the estimate is off");
      }
      return calibration;
    } catch (error) {
      held.failedAtMs = Date.now();
      app.logger.warn({ err: error }, "OnlyFans registration calibration failed; keeping the last one");
      return held.calibration;
    } finally {
      held.pending = null;
    }
  })();
  return held.pending;
}

/**
 * The fan's registration as the page asks it (`clientDeletedMessages`): database only, nothing written, and for a
 * fan Hub has no row of too (an estimate by the number alone).
 */
export async function readOnlyfansRegistration(
  app: Pick<AppContext, "db" | "logger">,
  input: { pageId: number; fanRef: string },
  now: Date = new Date(),
): Promise<ClientAccountRegistration | null> {
  if (!isOnlyfansRegistrationUid(input.fanRef)) return null;
  const [fan, calibration] = await Promise.all([
    readOnlyfansRegistrationFan(app.db, { pageId: input.pageId, platformUserId: input.fanRef }),
    loadOnlyfansCalibration(app),
  ]);
  return onlyfansRegistrationOf({
    platformUserId: input.fanRef,
    exactAt: fan?.createdAtExternal ?? null,
    pageFanKnown: fan?.linked ?? false,
    pageActivityAt: fan?.pageActivityAt ?? null,
    calibration,
    now,
  });
}

// ── What arrives: the writers' log ──────────────────────────────────────────

export interface OnlyfansJoinDateArrivals {
  /** Which answer brought them. */
  source: "dm_conversations" | "users_list" | "subscriptions_expired";
  /** The days the answer told, by account number. */
  told: ReadonlyMap<string, Date>;
  /** What Hub held for those accounts before the write (readOnlyfansJoinDays): absent, no row; null, no day. */
  stored: ReadonlyMap<string, Date | null>;
}

/** What the arrivals mean: how many are new to Hub, how many confirm a stored day, how many differ from it (kept). */
export function classifyOnlyfansJoinDates(arrivals: Pick<OnlyfansJoinDateArrivals, "told" | "stored">): {
  fresh: Array<{ platformUserId: string; day: Date }>;
  same: number;
  differing: number;
} {
  const fresh: Array<{ platformUserId: string; day: Date }> = [];
  let same = 0;
  let differing = 0;
  for (const [platformUserId, day] of arrivals.told) {
    const stored = arrivals.stored.get(platformUserId) ?? null;
    if (stored === null) fresh.push({ platformUserId, day });
    else if (dayOf(stored) === dayOf(day)) same += 1;
    else differing += 1;
  }
  return { fresh, same, differing };
}

/**
 * The writers' one log line of the days an answer told (never a fan's number or name): new, confirmed, differing
 * from a stored day (the stored one kept), and for each new one how far the estimate Hub would have given was
 * (`deltaDays`: the true day minus the estimate) and whether the truth was inside its corridor. Never throws.
 */
export async function noteOnlyfansJoinDates(
  app: Pick<AppContext, "db" | "logger">,
  arrivals: OnlyfansJoinDateArrivals,
  now: Date = new Date(),
): Promise<void> {
  if (arrivals.told.size === 0) return;
  try {
    const { fresh, same, differing } = classifyOnlyfansJoinDates(arrivals);
    const calibration = fresh.length > 0 ? await loadOnlyfansCalibration(app) : null;
    const deltaDays: number[] = [];
    let outsideCorridor = 0;
    for (const arrival of fresh) {
      const estimate = onlyfansRegistrationOf({
        platformUserId: arrival.platformUserId, exactAt: null, pageFanKnown: false, pageActivityAt: null, calibration, now,
      });
      if (estimate === null || estimate.kind !== "estimate") continue;
      const truth = utcDayString(dayOf(arrival.day));
      deltaDays.push(Math.round((Date.parse(truth) - Date.parse(estimate.on)) / DAY_MS));
      if ((estimate.notEarlier !== null && truth < estimate.notEarlier) || truth > estimate.notLater) outsideCorridor += 1;
    }
    const fields = {
      source: arrivals.source,
      told: arrivals.told.size,
      fresh: fresh.length,
      same,
      differing,
      estimated: deltaDays.length,
      maxAbsDeltaDays: deltaDays.reduce((max, delta) => Math.max(max, Math.abs(delta)), 0),
      outsideCorridor,
      deltaDays: deltaDays.slice(0, 50),
    };
    if (differing > 0 || outsideCorridor > 0) app.logger.warn(fields, "OnlyFans join dates: some differ from the stored day or the estimate's corridor");
    else app.logger.info(fields, "OnlyFans join dates arrived");
  } catch (error) {
    app.logger.warn({ err: error, source: arrivals.source }, "OnlyFans join dates: the log failed");
  }
}
