import { findHandinByShift, listReportDeadlines } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { AppError } from "../services/errors.ts";
import { settleAskedTakes } from "../services/sale-claims.ts";
import { checkReportNow, moveWhenDue } from "../services/shift-handin-check.ts";
import { applyHandInSignature } from "../services/shift-report-board.ts";
import { phaseOf } from "../services/shift-report-board-view.ts";
import { pageCatalog, subjectOf, type PageCatalog } from "../services/shift-report-draft.ts";

/**
 * What is due on the reports, done by a clock and never by a read: Hub's check of a report in «Проверка», its move to
 * «Подтвердите» when both checks are in or Gengar's 10 minutes are up, a take still asked, and the signature of
 * «Сдать смену» on what waits for the person. Every read of a report is a pure read; whoever watches the board sees
 * what stands in the tables, and it stands there within seconds of being due whether anybody watches or not.
 *
 * Two callers: the scheduler's leader (`startReportDeadlines`), for every report, and each write on the board, for its
 * own report after its commit and before its answer — so the person who pressed sees the phase their press led to. The
 * worker's pass (`runShiftReportBoardPass`, `runSaleClaims`, every 10 minutes) stays the backstop, and opens the
 * matters. All three may meet one report at once: every step decides again under the settlements' lock, and only the
 * first changes anything. The rules are the steps' own; the ledger is asked outside every lock and gets 5 s.
 */

type DeadlinesApp = Pick<AppContext, "db" | "config" | "logger">;

/**
 * How often the loop looks. An idle look is one small query over partial indexes, so it keeps this pace always: a report
 * handed in a moment ago is met within 3 s, never after a sleep that was planned before it.
 */
const LOOK_EVERY_MS = 3_000;
/** After a failure (a look, a report's step), and between the tries of the takes the ledger does not answer for. */
const RETRY_MS = 30_000;
/** How long a shutdown waits for the look in progress; its transactions roll back on their own. */
const STOP_WAIT_MS = 5_000;

export interface DeadlinesTally {
  /** Reports moved to «Подтвердите». */
  moved: number;
  /** Takes settled for the one who said them. */
  settled: number;
  /** Reports counted by the signature at «Сдать смену». */
  signed: number;
}

/** What a series of looks remembers: what is not tried again before a moment, and whether to stop between reports. */
interface Looks {
  notBefore: Map<string, number>;
  stopped: () => boolean;
}

/**
 * Everything due by `now`; `only` — one shift's report (a write on it asks this after its commit). A step that fails is
 * logged and waits for the next look: never thrown for `only`, where the write is already done. A gone shift's report
 * (dropped, merged) waits for the owner: nothing is due on it.
 */
export async function runReportDeadlines(app: DeadlinesApp, now: Date = new Date(), only?: { shiftId: number }): Promise<DeadlinesTally> {
  return only === undefined ? lookAtAll(app, now, { notBefore: new Map(), stopped: () => false }) : lookAtOne(app, now, only.shiftId);
}

async function lookAtOne(app: DeadlinesApp, now: Date, shiftId: number): Promise<DeadlinesTally> {
  const tally: DeadlinesTally = { moved: 0, settled: 0, signed: 0 };
  try {
    const subject = await subjectOf(app.db, shiftId);
    const handin = await findHandinByShift(app.db, subject.shift.id);
    if (handin === null) return tally;
    if (phaseOf(handin) === "checking") {
      const { moved } = await checkAndMove(app, { handinId: handin.id, shiftId: subject.shift.id }, await pageCatalog(app.db), now);
      if (moved) tally.moved = 1;
    }
    tally.settled = (await step(app, subject.shift.id, "a take still asked", () => settleAskedTakes(app, { handinId: handin.id, userIds: subject.userIds }, now))) ?? 0;
    if (await step(app, subject.shift.id, "the signature", () => applyHandInSignature(app, { shiftId: subject.shift.id }, now))) tally.signed = 1;
  } catch (error) {
    // No such shift, or it is gone with a report of its own.
    if (!(error instanceof AppError)) warn(app, shiftId, "its deadlines", error);
  }
  return tally;
}

async function lookAtAll(app: DeadlinesApp, now: Date, looks: Looks): Promise<DeadlinesTally> {
  const tally: DeadlinesTally = { moved: 0, settled: 0, signed: 0 };
  for (const [key, at] of looks.notBefore) if (at <= now.getTime()) looks.notBefore.delete(key);
  const waits = (key: string) => looks.notBefore.has(key) || looks.stopped();
  const later = (key: string) => looks.notBefore.set(key, now.getTime() + RETRY_MS);
  const reportKey = (shiftId: number) => `report:${shiftId}`;

  const due = await listReportDeadlines(app.db);
  const signable = [...due.signedShiftIds];
  const checking = due.checking.filter((report) => !waits(reportKey(report.shiftId)));
  if (checking.length > 0) {
    const catalog = await pageCatalog(app.db);
    for (const report of checking) {
      if (looks.stopped()) return tally;
      const { moved, failed } = await checkAndMove(app, report, catalog, now);
      if (failed) later(reportKey(report.shiftId));
      if (moved) {
        tally.moved += 1;
        signable.push(report.shiftId);
      }
    }
  }
  // Takes settle the moment they are said; one still asked waits for the ledger, so it is not asked every 3 s.
  if (due.takesAsked && !waits("takes")) {
    later("takes");
    tally.settled = (await step(app, null, "the takes still asked", () => settleAskedTakes(app, null, now))) ?? 0;
  }
  for (const shiftId of signable) {
    if (waits(reportKey(shiftId))) continue;
    const signed = await step(app, shiftId, "the signature", () => applyHandInSignature(app, { shiftId }, now));
    if (signed === null) later(reportKey(shiftId));
    else if (signed) tally.signed += 1;
  }
  if (tally.moved + tally.settled + tally.signed > 0) app.logger.info(tally, "report deadlines");
  return tally;
}

/** Hub's check of a report in «Проверка», then its move to «Подтвердите» when it is due: a failed check never holds the move. */
async function checkAndMove(app: DeadlinesApp, report: { handinId: number; shiftId: number }, catalog: PageCatalog, now: Date): Promise<{ moved: boolean; failed: boolean }> {
  const checked = await step(app, report.shiftId, "Hub's check", () => checkReportNow(app, { ...report, catalog }, now));
  const moved = await step(app, report.shiftId, "the move to «Подтвердите»", () => moveWhenDue(app.db, { shiftId: report.shiftId }, now));
  return { moved: moved === true, failed: checked === null || moved === null };
}

/** One step: its failure is logged and is null, and the steps and reports after it go on. */
async function step<T>(app: DeadlinesApp, shiftId: number | null, what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    warn(app, shiftId, what, error);
    return null;
  }
}

function warn(app: DeadlinesApp, shiftId: number | null, what: string, error: unknown): void {
  app.logger.warn({ ...(shiftId === null ? {} : { shiftId }), err: error instanceof Error ? error.message : String(error) }, `report deadlines: ${what} failed; the next look will`);
}

/**
 * The clock itself, in the scheduler's leader only: a look every 3 s, the next planned when the last one ended, so two
 * never overlap and a slow one delays nothing but itself. A look that fails whole (the database away) is logged and
 * tried again in 30 s. `stop` — no look after it, and up to 5 s for the one in progress, before the leader lets go.
 */
export function startReportDeadlines(app: DeadlinesApp): { stop(): Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let look: Promise<void> = Promise.resolve();
  const looks: Looks = { notBefore: new Map(), stopped: () => stopped };
  const plan = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      look = lookAtAll(app, new Date(), looks).then(() => plan(LOOK_EVERY_MS), (error: unknown) => {
        warn(app, null, "a look", error);
        plan(RETRY_MS);
      });
    }, delayMs);
  };
  plan(0);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      let waited: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([look, new Promise<void>((resolve) => { waited = setTimeout(resolve, STOP_WAIT_MS); })]);
      clearTimeout(waited);
    },
  };
}
