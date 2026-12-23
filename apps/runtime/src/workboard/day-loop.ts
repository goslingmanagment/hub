import { finishWbDay, listWbDayMarks, recordWbAudit, type WbDayMark } from "@agency_hub_core/db";
import type { WorkboardRowsMode } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { refreshSaleHomesForDay } from "../services/sale-homes.ts";
import { WB_DAY_KIND } from "./days.ts";
import { detailOf, isRowsFault, pgErrorOf, whatOf } from "./faults.ts";

/**
 * The days of sales the marks ask for (days.ts), computed one at a time beside the lanes: `refreshSaleHomesForDay` in its
 * own transaction with its own locks (the day's, then the pots'), so a day being computed holds back no row.
 *
 * THE MARKS SEEN BEFORE A DAY BEGAN go once it is committed, those only: one made meanwhile asks for the day again. A
 * process that dies in between computes the day once more and writes nothing.
 *
 * WHOSE TURN. The freshest day and the one that waits longest take turns: today's sale waits for one old day at most,
 * however many a schedule's edit has asked for, and every second day computed is of the old ones, however busy today is.
 * After a day that is neither today nor yesterday the loop rests as long as the day took (a fresh one ends the rest):
 * a good part of a day is JavaScript, on the thread the chat lane runs on too.
 *
 * A DAY THAT FAILS says so in `wb_audit` once and is tried again in a minute; the others go on.
 */

const POLL_MS = 1_000;
const RETRY_DAY_MS = 60_000;
/** The day's lock was held too long, or two transactions met: soon again. */
const RETRY_LOCK_MS = 2_000;
const DAY_MS = 86_400_000;

export interface WbDayStep {
  day: string;
  /** Its sales changed. */
  written: number;
  retracted: number;
  /** Neither today nor yesterday. */
  old: boolean;
  /** Null — computed. */
  error: unknown;
}

export interface WbDayStepsOptions {
  app: Pick<AppContext, "db" | "logger">;
  now?: () => Date;
  /** Test seam. */
  refresh?: typeof refreshSaleHomesForDay;
}

/** What the loop does, a day for each call. `startWbDays` calls it. */
export class WbDaySteps {
  private readonly now: () => Date;
  private readonly refresh: typeof refreshSaleHomesForDay;
  private freshTurn = true;
  private readonly notBefore = new Map<string, number>();
  /** Days that fail now: the journal hears of each once. */
  private readonly failing = new Map<string, string>();

  constructor(private readonly options: WbDayStepsOptions) {
    this.now = options.now ?? (() => new Date());
    this.refresh = options.refresh ?? refreshSaleHomesForDay;
  }

  /** Computes a day whose moment came. Null — none. */
  async step(): Promise<WbDayStep | null> {
    const { db, logger } = this.options.app;
    const now = this.now();
    const all = await listWbDayMarks(db);
    const day = turnOf(all, now, this.notBefore, this.freshTurn);
    if (day === null) return null;
    this.freshTurn = !this.freshTurn;
    const marks = all.filter((mark) => mark.day === day && mark.at <= now);
    const old = Date.parse(`${day}T00:00:00+03:00`) < now.getTime() - 2 * DAY_MS;
    try {
      const { written, retracted, changesAt } = await this.refresh(db, day, this.now, { asProjector: true });
      await finishWbDay(db, { day, marks, alarmAt: changesAt });
      this.notBefore.delete(day);
      this.failing.delete(day);
      if (written + retracted > 0) logger.info({ day, written, retracted }, "Sale homes of the day refreshed by its marks");
      return { day, written, retracted, old, error: null };
    } catch (error) {
      const met = /^(40|55P03)/.test(pgErrorOf(error)?.code ?? "");
      if (!met && !isRowsFault(error)) throw error;
      this.notBefore.set(day, now.getTime() + (met ? RETRY_LOCK_MS : RETRY_DAY_MS));
      if (!met) await this.journal(day, error);
      return { day, written: 0, retracted: 0, old, error };
    }
  }

  /** Once for each day and reason. */
  private async journal(day: string, error: unknown): Promise<void> {
    const detail = detailOf(error);
    if (this.failing.get(day) === detail) return;
    this.failing.set(day, detail);
    await recordWbAudit(this.options.app.db, [{ kind: WB_DAY_KIND, key: day, what: whatOf(error, "failed"), detail }]);
    this.options.app.logger.error({ err: error, day }, "The sales of a day could not be computed; tried again in a minute");
  }
}

/** The day to compute: the freshest of those whose moment came, or the one that waits longest. Pure. */
export function turnOf(marks: readonly WbDayMark[], now: Date, notBefore: ReadonlyMap<string, number>, fresh: boolean): string | null {
  const waiting = marks.filter((mark) => mark.at <= now && (notBefore.get(mark.day) ?? 0) <= now.getTime());
  const first = (before: (left: WbDayMark, right: WbDayMark) => boolean) =>
    waiting.reduce<WbDayMark | null>((best, mark) => (best === null || before(mark, best) ? mark : best), null)?.day ?? null;
  return fresh
    ? first((left, right) => left.day > right.day)
    : first((left, right) => left.at < right.at || (left.at.getTime() === right.at.getTime() && left.day > right.day));
}

export interface WbDaysRunner {
  /** The lane asked for a day. */
  wake(): void;
  /** The day under way is let finish. */
  stop(): Promise<void>;
}

export function startWbDays(options: WbDayStepsOptions & { mode(): Promise<WorkboardRowsMode> }): WbDaysRunner {
  const { logger } = options.app;
  const steps = new WbDaySteps(options);
  let stopped = false;
  let woken = false;
  let rouse: (() => void) | null = null;

  const pause = async (ms: number) => {
    if (stopped || woken) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      rouse = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    rouse = null;
  };

  const run = async () => {
    let failures = 0;
    while (!stopped) {
      woken = false;
      try {
        const began = Date.now();
        const step = await options.mode() === "off" ? null : await steps.step();
        failures = 0;
        await pause(step === null ? POLL_MS : step.old ? Date.now() - began : 0);
      } catch (error) {
        // The database is not there for us: the lanes beside answer for the process, the days only wait.
        failures += 1;
        logger.warn({ err: error, failures }, "A day of sales could not be taken; tried again");
        woken = false;
        await pause(Math.min(failures, 30) * POLL_MS);
      }
    }
  };
  const running = run();

  return {
    wake() {
      woken = true;
      rouse?.();
    },
    async stop() {
      stopped = true;
      rouse?.();
      await running;
    },
  };
}
