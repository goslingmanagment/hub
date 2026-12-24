import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { DEMO_PAGES, demoUserByRole } from "../world.ts";
import { teamRows } from "./rows-team.ts";
import { answerOf, type DemoRows } from "./rows.ts";
import { DEMO_BOARD_SHIFTS, demoBoardReport } from "./shift-report-board.ts";
import { shiftReportHandlers } from "./shift-reports.ts";

/** The rows of «Отчёт»: the boards of the demo's scenarios beside the reports of its shifts, and that no page is stopped. */

const DAY_MS = 86_400_000;
const NO_HASH = "0".repeat(64);
const dayOf = (now: Date, back = 0) => moscowDayOfMs(now.getTime() - back * DAY_MS);
/** Since when the demo's chatter hands their shifts in. */
const enabledSinceOf = (request: DemoRequest) =>
  answerOf(shiftReportHandlers, "shiftReportsList", { ...request, role: "chatter" }, { from: dayOf(request.now), to: dayOf(request.now) })!.enabledSince;
/** The one of `/report`: the reader's shift of last evening, whatever day its board tells of. */
const isCurrent = (request: DemoRequest, shiftId: number) => request.role === "chatter" && shiftId === DEMO_BOARD_SHIFTS.draft;

/** Every scenario's board as this reader is answered of it, without the moment of the answer. */
export function boardRows(request: DemoRequest): ReturnType<NonNullable<DemoRows["report"]>> {
  const { now } = request;
  const enabledSince = enabledSinceOf(request);
  return Object.values(DEMO_BOARD_SHIFTS).map((shiftId) => {
    const report = demoBoardReport(request, shiftId)!;
    const { board, gone, shift, view } = report;
    const current = isCurrent(request, shiftId);
    const userId = request.role === "chatter" ? demoUserByRole(request.role).id : shift.userId;
    return {
      i: String(shiftId), u: userId, d: current ? dayOf(now, 1) : shift.reportDate,
      x: {
        is: "report", userIds: [userId], enabledSince, silentAt: null, takeable: [], ownBefore: [],
        postDay: dayOf(now, board!.post?.late === true ? 3 : 0),
        report: {
          ...report, serverNow: "", view: view && { ...view, computedAt: "" },
          // The demo agency has no page of these names: Hub is asked about one of them (beside.ts of the screen) only where it is stopped.
          shift: { ...shift, pages: board!.collectionStops!.length === 0 ? [] : shift.pages },
          board: { ...board!, collectionStops: undefined, post: board!.post && { ...board!.post, seen: null } },
          gone: gone && { ...gone, dayPaid: gone.dayPaid === true ? true : null },
        },
        own: current ? { contentHash: NO_HASH, lineHashes: {} } : null,
      },
    };
  });
}

/** The demo's board names the person's other shifts itself: only which of them is the current one is made of the cards. */
function currentCard(request: DemoRequest): ReturnType<NonNullable<DemoRows["reportCard"]>> {
  const shiftId = DEMO_BOARD_SHIFTS.draft;
  if (!isCurrent(request, shiftId)) return [];
  const [userId, day] = [demoUserByRole(request.role).id, dayOf(request.now, 1)];
  const shift = { shiftId, startedAt: `${day}T15:00:00.000Z`, endedAt: `${day}T23:00:00.000Z`, words: "", ongoing: false, phase: "draft" as const, count: 0, mills: 0 };
  return [{ i: String(shiftId), u: userId, d: day, x: { userIds: [userId], enabledSince: enabledSinceOf(request), item: null, card: null, own: { shift, arriving: null } } }];
}

export const reportRows: DemoRows = {
  report: (request) => [...teamRows.report!(request), ...boardRows(request)],
  reportCard: (request) => [...teamRows.reportCard!(request), ...currentCard(request)],
  sourceHealth: () => DEMO_PAGES.map((page) => ({ i: String(page.id), p: page.id, x: { state: "live", reason: null, since: null } })),
};
