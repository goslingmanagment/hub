import { setTimeout as sleep } from "node:timers/promises";

import {
  beginWbPass, distrustWbRows, doubtWbKind, endWbPass, listAskedWbKeys, listUnevenWbDays, listWbRowContents, listWbRowDays, listWbTrackDrift,
  markWbKeys, moveWbPass, readWbKinds, readWbMarks, readWbState, recordWbDrift, recordWbMismatches, settleAllWbMistakes, settleRecoveredWbDays,
  settleRecoveredWbRows,
  type WbKindState, type WbRowContent,
} from "@agency_hub_core/db";
import { moscowDayOfMs, type WbKindName, type WbLane, type WorkboardRowsMode } from "@agency_hub_core/shared";
import type { Pool } from "pg";

import type { AppContext } from "../bootstrap.ts";
import { differingPaths } from "../services/workboard-compare/paths.ts";
import { sayWorkboardMistakes } from "../services/workboard-matters.ts";
import { WB_CATALOG } from "../services/workboard-words.ts";
import { wbContentHash } from "./content-hash.ts";
import { WB_DAY_KIND } from "./days.ts";
import { inSavepoint, isRowsFault } from "./faults.ts";
import { isFilled, workboardQueues } from "./health.ts";
import { readsByTimer, type WbComputed, type WbKind } from "./kind.ts";
import { SLICE } from "./lane.ts";
import { withProjectorRead, type WbRead } from "./read.ts";
import { assertComputed } from "./registry.ts";

/**
 * The auditor of Workboard's rows, beside the lanes: computes every row anew and compares it with the stored one, for ever,
 * a portion at a time. A mark that never came, a rule with a hidden input, a document somebody edited by hand: it finds
 * them, and nothing else does.
 *
 * A WHOLE PASS goes through every key the data names and every key there is a row for, in the order of the keys, and
 * remembers the last one in `wb_kinds`: a restart goes on from there. Only a pass that found nothing makes the kind
 * «сверено», as of the moment it began; any mistake meanwhile, the lane's too, takes its beginning away (`doubtWbKind`),
 * and it proves nothing, though it goes on to the end and finds the rest. A kind of the calendar is gone through once a
 * day, its last two weeks every half an hour besides.
 *
 * WHAT IS NOT A MISTAKE. The row, the marks that lead to it and the data are read of one snapshot. A row that differs while
 * a mark leads to it or its moment came is the lane's to compute, and so is one that differs only in what it reads by a
 * timer, which waits for its moment; one that differs with nothing on its way is looked at again in two seconds, and only
 * then it is wrong.
 *
 * A MISTAKE: the lane is asked for the row (its one writer), the kind is no longer «сверено», the journal says which fields
 * differed and never what they held, the owner hears of the kind once (services/workboard-matters.ts).
 *
 * THE SUM. The rows are looked at one by one, each by its own rule: a sale neither names nor holds is seen by none of that.
 * So once a minute the sales of the last two weeks are added up and stand against what the days' money says (kinds/dayPage.ts).
 *
 * THE COST: a twentieth of one connection's time, and none while its lane has something older than a second to do.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface Pace {
  /** From the beginning of one whole pass to the next. */
  whole: number;
  /** The last days, more often: rows of these days and of no day. */
  recent?: { days: number; every: number };
}
const CALENDAR: Pace = { whole: DAY_MS, recent: { days: 14, every: 30 * MINUTE_MS } };
const STATE: Pace = { whole: HOUR_MS };

/** How often every kind is gone through. */
export const WB_PACES: Record<WbKindName, Pace> = {
  work: CALENDAR, sale: CALENDAR, shift: CALENDAR, shiftQuality: CALENDAR, dayPage: CALENDAR, report: CALENDAR, reportNote: CALENDAR, pot: CALENDAR,
  moneyTask: CALENDAR, ledgerPay: CALENDAR, ledgerReport: CALENDAR, ledgerQuestion: CALENDAR, guide: CALENDAR,
  page: STATE, person: STATE, team: STATE, shiftLive: STATE, custom: STATE, customBoard: STATE, customDetail: STATE, finding: STATE,
  matter: STATE, matterCheck: STATE, waitingOrders: STATE, question: STATE, heldSend: STATE,
  sourceHealth: STATE, presence: STATE, burst: STATE, pulse: STATE, pulsePage: STATE, sourceFan: STATE, source: STATE,
  sourceView: STATE, sourceSync: STATE, sourceTexts: STATE,
};

/** After a pass that proved nothing. */
const AGAIN_MS = MINUTE_MS;
const RECHECK_MS = 2_000;
/** Rest after a portion, in its own durations. */
const REST = 19;
const IDLE_MS = 2_000;
/** The lane has work older than this: the auditor waits. */
const LANE_BUSY_MS = 1_000;
/** A lane says it lives every five seconds. */
const LANE_SILENT_MS = 3 * MINUTE_MS;
/** What a row holds of an input nobody marks is right again at the row's moment, if that is not far off. */
const TIMER_MS = HOUR_MS;
/** More marks than this in the lane: whatever differs is on its way. */
const MARKS_MAX = 500;
const PATHS_MAX = 20;
/** The days whose sales are added up: those a pass looks at more often. */
const SUMMED_DAYS = 14;

export interface WbAuditOptions {
  app: Pick<AppContext, "db" | "config" | "logger">;
  /** The projector's connections: the auditor computes as it does. */
  pool: Pool;
  kinds: readonly WbKind[];
  ruleHashOf(kind: string): string;
  mode(): Promise<WorkboardRowsMode>;
  /** A row was asked for. */
  wake(lane: WbLane): void;
  onFatal(error: unknown): void;
  now?: () => Date;
}

interface Pass {
  whole: boolean;
  keys: readonly string[];
  at: number;
  /** The last key looked at, as `wb_kinds` has it. */
  cursor: string;
}

/** What is wrong with a row. */
interface Finding {
  /** Null — there is no row. */
  rev: number | null;
  paths: string[];
  detail: string | null;
  /** It cannot be computed: nobody knows whether it is right. */
  failing: boolean;
}

/** What the auditor does. `startWbAudit` calls `portion` and `minute`, each in a loop of its own. */
export class WbAuditor {
  private readonly now: () => Date;
  private turn = 0;
  private readonly passes = new Map<string, Pass>();
  /** When this process ended a kind's last whole pass, and began its last one of the recent days. */
  private readonly wholeEnded = new Map<string, number>();
  private readonly recentBegan = new Map<string, number>();
  private onSince: number | null = null;
  /** The days whose sales did not add up a minute ago. */
  private uneven: ReadonlySet<string> = new Set();

  /** `pause` false — it was cut short, the process stops. */
  constructor(private readonly options: Omit<WbAuditOptions, "mode">, private readonly pause: (ms: number) => Promise<boolean>) {
    this.now = options.now ?? (() => new Date());
  }

  /** One slice of one kind's pass; the kinds take turns. The milliseconds the database worked, null — there was nothing to do. */
  async portion(): Promise<number | null> {
    const { kinds, app } = this.options;
    const began = performance.now();
    const states = await readWbKinds(app.db);
    const queues = await workboardQueues(app.db, kinds, this.now());
    for (let step = 0; step < kinds.length; step += 1) {
      const turn = (this.turn + step) % kinds.length;
      const kind = kinds[turn]!;
      const state = states.get(kind.kind);
      if (!isFilled(kind, state, this.options.ruleHashOf(kind.kind))) {
        this.passes.delete(kind.kind);
        continue;
      }
      if (queues[kind.lane].oldestMs > LANE_BUSY_MS) continue;
      const pass = await this.passOf(kind, state);
      if (pass === null) continue;
      this.turn = turn + 1;
      const waited = await this.advance(kind, pass);
      return performance.now() - began - waited;
    }
    return null;
  }

  /** The pass under way, or the one whose time came. */
  private async passOf(kind: WbKind, state: WbKindState): Promise<Pass | null> {
    const { db } = this.options.app;
    const now = this.now();
    const pace = WB_PACES[kind.kind];
    const known = this.passes.get(kind.kind);
    let cursor = state.passCursor;
    if (cursor === null) {
      const due = state.verified && state.verifiedAt !== null ? state.verifiedAt.getTime() + pace.whole : (this.wholeEnded.get(kind.kind) ?? 0) + AGAIN_MS;
      if (due <= now.getTime()) {
        await beginWbPass(db, kind.kind, now);
        cursor = "";
      }
    }
    let pass: Pass | null = null;
    if (cursor !== null) {
      if (known?.whole === true && known.cursor === cursor) return known;
      const from = cursor;
      pass = { whole: true, keys: (await this.keysOf(kind, null)).filter((key) => key > from), at: 0, cursor };
    } else if (known !== undefined && !known.whole) {
      return known;
    } else if (pace.recent !== undefined && (this.recentBegan.get(kind.kind) ?? 0) + pace.recent.every <= now.getTime()) {
      this.recentBegan.set(kind.kind, now.getTime());
      pass = { whole: false, keys: await this.keysOf(kind, moscowDayOfMs(now.getTime() - (pace.recent.days - 1) * DAY_MS)), at: 0, cursor: "" };
    }
    if (pass !== null) this.passes.set(kind.kind, pass);
    return pass;
  }

  /** The keys of the data and of the rows, sorted. `since` — without the rows of the days before. */
  private keysOf(kind: WbKind, since: string | null): Promise<string[]> {
    return withProjectorRead(this.options.pool, async (db) => {
      const stored = await listWbRowDays(db, kind.kind);
      const keys = new Set([...await kind.allKeys(db, this.now()), ...stored.map((row) => row.key)]);
      if (since !== null) for (const row of stored) if (row.day !== null && row.day < since) keys.delete(row.key);
      return [...keys].sort();
    }, { readOnly: true });
  }

  /** The next slice of the pass, and its end. The milliseconds it only waited. */
  private async advance(kind: WbKind, pass: Pass): Promise<number> {
    const { db } = this.options.app;
    const keys = pass.keys.slice(pass.at, pass.at + Math.min(SLICE[kind.lane], kind.atOnce ?? Infinity));
    let waited = 0;
    const suspects = await this.look(kind, keys);
    if (suspects.size > 0) {
      const from = performance.now();
      if (!await this.pause(RECHECK_MS)) return 0;
      waited = performance.now() - from;
      const found = await this.look(kind, [...suspects.keys()]);
      if (found.size > 0) await this.repair(kind, found);
    }
    pass.at += keys.length;
    if (pass.at < pass.keys.length) {
      if (pass.whole) {
        pass.cursor = keys.at(-1)!;
        await moveWbPass(db, kind.kind, pass.cursor);
      }
      return waited;
    }
    this.passes.delete(kind.kind);
    if (pass.whole) {
      this.wholeEnded.set(kind.kind, this.now().getTime());
      await endWbPass(db, kind.kind);
    }
    return waited;
  }

  /** The rows of these keys that are not what the data gives, with nothing on its way to them. */
  private look(kind: WbKind, keys: readonly string[]): Promise<Map<string, Finding>> {
    if (keys.length === 0) return Promise.resolve(new Map());
    return withProjectorRead(this.options.pool, async (db) => {
      const now = this.now();
      const stored = new Map((await listWbRowContents(db, kind.kind, keys)).map((row) => [row.key, row]));
      const fresh = await this.compute(db, kind, keys, now);
      const found = new Map<string, Finding>();
      for (const key of keys) {
        const finding = compared(stored.get(key), fresh.get(key));
        if (finding !== null) found.set(key, finding);
      }
      if (found.size === 0) return found;
      const coming = await this.coming(db, kind, found, stored, now);
      // A row that fails is asked for each minute: that it is on its way again says nothing.
      return new Map([...found].filter(([key, finding]) => finding.failing || !coming.has(key)));
    }, { readOnly: true });
  }

  /** What the kind answers now for each key; `failed` — nothing, it throws. A key it does not name has no row to be. */
  private async compute(db: WbRead, kind: WbKind, keys: readonly string[], now: Date): Promise<Map<string, Fresh | "failed">> {
    try {
      const rows = await inSavepoint(db, (inner) => kind.compute(inner, keys, now));
      assertComputed(kind, keys, rows);
      return new Map(rows.map((row) => [row.key, { row, hash: wbContentHash(row) }]));
    } catch (error) {
      if (!isRowsFault(error)) throw error;
      if (keys.length === 1) return new Map([[keys[0]!, "failed"]]);
      const all = new Map<string, Fresh | "failed">();
      for (const key of keys) for (const [name, row] of await this.compute(db, kind, [key], now)) all.set(name, row);
      return all;
    }
  }

  /**
   * Which of these the lane is about to compute. Only the kind's own marks: what it reads of the stages below are their
   * rows, and the lane writes both in one transaction.
   */
  private async coming(
    db: WbRead, kind: WbKind, found: ReadonlyMap<string, Finding>, stored: ReadonlyMap<string, WbRowContent>, now: Date,
  ): Promise<ReadonlySet<string>> {
    const keys = [...found.keys()];
    const marks = await readWbMarks(db, kind.lane, MARKS_MAX);
    const all = new Set(keys);
    if (marks.length === MARKS_MAX) return all;
    const coming = new Set(await listAskedWbKeys(db, kind.lane, kind.kind, keys));
    for (const input of kind.inputs) {
      const own = marks.filter((mark) => mark.src === input.table);
      if (input.table === undefined || own.length === 0) continue;
      if (own.some((mark) => mark.op === "T")) return all;
      try {
        for (const key of await inSavepoint(db, async (inner) => [...await input.keysOf(own, inner, now), ...await input.later?.keysOf(own, inner, now) ?? []])) coming.add(key);
      } catch (error) {
        if (!isRowsFault(error)) throw error;
        return all;
      }
    }
    const timed = timedPaths(kind);
    for (const [key, { paths }] of found) {
      const dueAt = stored.get(key)?.dueAt ?? null;
      if (dueAt !== null && dueAt.getTime() <= now.getTime() + (timed(paths) ? TIMER_MS : 0)) coming.add(key);
    }
    return coming;
  }

  /** Asks the lane for the rows and says the kind is not sure. */
  private async repair(kind: WbKind, found: ReadonlyMap<string, Finding>): Promise<void> {
    const { app, wake } = this.options;
    const now = this.now();
    const wrong = [...found].filter(([, finding]) => !finding.failing);
    await app.db.transaction(async (tx) => {
      const db = tx as unknown as AppContext["db"];
      const asked = new Set(await listAskedWbKeys(db, kind.lane, kind.kind, [...found.keys()]));
      await distrustWbRows(db, kind.kind, wrong.flatMap(([key, { rev }]) => (rev === null ? [] : [{ key, rev }])));
      await markWbKeys(db, { lane: kind.lane, kind: kind.kind, keys: [...found.keys()].filter((key) => !asked.has(key)), at: now });
      await recordWbMismatches(db, wrong.map(([key, { rev, paths, detail }]) => ({ kind: kind.kind, key, rev, paths: paths.slice(0, PATHS_MAX), detail })));
      await doubtWbKind(db, kind.kind, now);
    });
    wake(kind.lane);
    if (wrong.length === 0) return;
    const paths = [...new Set(wrong.flatMap(([, finding]) => finding.paths))].slice(0, PATHS_MAX);
    app.logger.error({ kind: kind.kind, rows: wrong.length, paths }, "Workboard's rows are not what the data gives; the lane computes them anew");
  }

  /** What is asked once a minute: the tables' triggers and rights, the lanes' lives, what of the mistakes the owner is to hear. */
  async minute(mode: WorkboardRowsMode): Promise<void> {
    const { app, kinds } = this.options;
    const now = this.now();
    if (mode === "off") {
      this.onSince = null;
      await settleAllWbMistakes(app.db);
    } else {
      this.onSince ??= now.getTime();
      const state = await readWbState(app.db);
      for (const lane of new Set(kinds.map((kind) => kind.lane))) {
        if (now.getTime() - Math.max(state[lane].beatAt.getTime(), this.onSince) > LANE_SILENT_MS) {
          this.options.onFatal(new Error(`The lane ${lane} of Workboard's rows has been silent since ${state[lane].beatAt.toISOString()}`));
          return;
        }
      }
      const drift = await listWbTrackDrift(app.db);
      await recordWbDrift(app.db, WB_CATALOG, drift.map(({ table, column, what }) => `${column === null ? table : `${table}.${column}`}: ${what}`));
      // A column the role cannot read is in no row; one whose changes nobody hears of may be.
      const deaf = new Set(drift.flatMap(({ table, what }) => (what === "trigger" || what === "granted" ? [table] : [])));
      for (const kind of kinds) if (kind.inputs.some((input) => input.table !== undefined && deaf.has(input.table))) await doubtWbKind(app.db, kind.kind, now);
      await settleRecoveredWbRows(app.db, kinds.map((kind) => kind.kind));
      await settleRecoveredWbDays(app.db, WB_DAY_KIND, now);
      await this.addUp(now);
    }
    await sayWorkboardMistakes(app, now);
  }

  /** A day whose sales do not add up for a minute, with nothing on its way, is a mistake; which of them it is the rows' own passes find. */
  private async addUp(now: Date): Promise<void> {
    const { app: { db, logger }, kinds, ruleHashOf } = this.options;
    const states = await readWbKinds(db);
    const [sale, dayPage] = (["sale", "dayPage"] as const).map((name) => kinds.find((kind) => kind.kind === name && isFilled(kind, states.get(name), ruleHashOf(name))));
    if (sale === undefined || dayPage === undefined || (await workboardQueues(db, kinds, now)).work.oldestMs > LANE_BUSY_MS) return;
    const days = await listUnevenWbDays(db, moscowDayOfMs(now.getTime() - (SUMMED_DAYS - 1) * DAY_MS));
    const wrong = days.filter((day) => this.uneven.has(day));
    this.uneven = new Set(days);
    if (wrong.length === 0) return;
    await doubtWbKind(db, "sale", now);
    if (await recordWbMismatches(db, wrong.map((key) => ({ kind: "sale", key, rev: null, paths: ["doc.netMills"], detail: "the day's sales do not add up" }))) === 0) return;
    for (const kind of [sale, dayPage]) this.recentBegan.delete(kind.kind);
    logger.error({ days: wrong }, "The sales of Workboard's rows do not add up to their days");
  }
}

/** Whether a row that differs in these fields may differ by its timer alone. */
function timedPaths(kind: WbKind): (paths: readonly string[]) => boolean {
  const timers = kind.inputs.flatMap((input) => (!readsByTimer(input) ? [] : [input.view === undefined ? undefined : input.feeds]));
  if (timers.includes(undefined)) return () => true;
  const fields = timers.flatMap((feeds) => feeds ?? []);
  return (paths) => paths.length > 0 && paths.every((path) => fields.some((field) => path.startsWith(field) && ["", ".", "["].includes(path.charAt(field.length))));
}

interface Fresh {
  row: WbComputed;
  hash: Buffer;
}

/** Null — the row is as it should be. */
function compared(stored: WbRowContent | undefined, fresh: Fresh | "failed" | undefined): Finding | null {
  const rev = stored?.rev ?? null;
  if (fresh === "failed" || stored?.failedAt != null) return { rev, paths: [], detail: null, failing: true };
  if (stored === undefined) return fresh === undefined ? null : { rev, paths: [], detail: "no row", failing: false };
  if (fresh === undefined) return { rev, paths: [], detail: "a row of nothing", failing: false };
  // The document itself, not only the hash beside it: one edited by hand keeps the old hash.
  if (fresh.hash.equals(stored.contentHash) && holds(stored, fresh.hash)) return null;
  const paths = [...new Set([...differingPaths(contentOf(stored), contentOf(fresh.row)).keys()].map(withoutKeys))];
  return { rev, paths, detail: paths.length === 0 ? "the hash alone" : null, failing: false };
}

function holds(stored: WbRowContent, hash: Buffer): boolean {
  try {
    return hash.equals(wbContentHash(stored));
  } catch {
    // No lane wrote what has no canonical text.
    return false;
  }
}

const contentOf = ({ doc, ownerDoc, audience, pageId, userId, day }: WbComputed | WbRowContent) => ({ doc, ownerDoc, audience, pageId, userId, day });

/** A document may be a map by a fan's or a person's number: the number is data, not a field. */
const withoutKeys = (path: string) => path.split(".").map((part) => (/^[A-Za-z_]\w*(\[\])*$/.test(part) ? part : "*")).join(".");

export function startWbAudit(options: WbAuditOptions): { stop(): Promise<void> } {
  const { logger } = options.app;
  const stopping = new AbortController();
  const pause = async (ms: number) => {
    await sleep(ms, undefined, { signal: stopping.signal }).catch(() => undefined);
    return !stopping.signal.aborted;
  };
  const auditor = new WbAuditor(options, pause);
  /** Runs `turn` until the process stops; it answers how long to rest. */
  const loop = async (what: string, turn: () => Promise<number>) => {
    let rest = 0;
    while (await pause(rest)) {
      try {
        rest = await turn();
      } catch (error) {
        logger.warn({ err: error }, `The auditor of Workboard's rows: ${what} failed; tried again`);
        rest = MINUTE_MS;
      }
    }
  };
  const running = Promise.all([
    loop("a portion", async () => {
      if (await options.mode() === "off") return IDLE_MS;
      const worked = await auditor.portion();
      return worked === null ? IDLE_MS : worked * REST;
    }),
    loop("its minute", async () => {
      await auditor.minute(await options.mode());
      return MINUTE_MS;
    }),
  ]);
  return {
    async stop() {
      stopping.abort();
      await running;
    },
  };
}
