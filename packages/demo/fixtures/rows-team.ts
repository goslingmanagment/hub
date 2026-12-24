import type { KernelOperationResponse } from "@agency_hub_core/contracts";

import { isDemoReply, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS } from "../world.ts";
import { chatterWorld } from "./account-model.ts";
import { answerOf, type DemoRows } from "./rows.ts";
import { demoShiftId } from "./sale-claims.ts";
import { shellHandlers } from "./shell.ts";
import { shiftReportHandlers } from "./shift-reports.ts";
import { teamReportCards } from "./team-shift-reports.ts";
import { mskDay } from "./team-world.ts";

/** The rows of the shifts' reports: each as its review reads it, and beside it what the lists say of it: its line and its card among the team's. */

/** A person's shifts as the reports know them, each with what this reader is answered of it. */
function reportsOf(request: DemoRequest, user: typeof DEMO_CHATTERS[number]) {
  const shifts = chatterWorld(user, request.now).shifts.filter((shift) => !shift.visit);
  const days = { from: mskDay(shifts.at(-1)!.start), to: mskDay(request.now.getTime()) };
  const { enabledSince, shifts: items } = answerOf(shiftReportHandlers, "shiftReportsList", request, { userId: String(user.id), ...days })!;
  const person = { userIds: [user.id], enabledSince };
  return shifts.map((shift) => {
    const shiftId = demoShiftId(shift, user);
    const report = shiftReportHandlers.shiftReport!({ ...request, params: { shiftId: String(shiftId) }, query: {}, body: null });
    const item = items.find((one) => one.shiftId === shiftId);
    return {
      i: String(shiftId), u: user.id, d: mskDay(shift.start), person, item: item === undefined ? null : { ...item, userId: user.id },
      report: isDemoReply(report) ? null : report as KernelOperationResponse<"shiftReport">,
    };
  });
}
const everyReport = (request: DemoRequest) => DEMO_CHATTERS.flatMap((user) => reportsOf(request, user));

/** By the shift. Some are of shifts whose report the demo has nothing of. */
const cardsOf = (request: DemoRequest) => new Map(teamReportCards(request).map((card) => [String(card.shiftId), card]));

const HANDOVER = "Фан из Техаса ждёт видео к выходным, ответ обещан ему до вечера. Новенький спрашивал про скидку, скидок не обещано.";

/** The last shift over on the reader's pages, not their own: whose comment they read. The owner works no page. */
function lastOfColleagues(rows: ReturnType<typeof reportsOf>, request: DemoRequest) {
  const { user } = answerOf(shellHandlers, "me", request)!;
  if (user.role === "owner" || request.scenario === "today-empty") return undefined;
  const own = new Set(user.assignedPages.map((page) => page.label));
  return rows.flatMap(({ i, report }) => {
    if (report === null || report.shift.ongoing || report.shift.userId === user.id) return [];
    const pages = report.shift.pages.filter((page) => own.has(page));
    return pages.length === 0 ? [] : [{ i, name: report.shift.personName, pages, endedAt: report.shift.endedAt }];
  }).sort((left, right) => right.endedAt.localeCompare(left.endedAt))[0];
}

export const teamRows: DemoRows = {
  report: (request) => {
    const cards = cardsOf(request);
    return everyReport(request).map(({ i, u, d, person, report }) => ({
      i, u, d: cards.get(i)?.reportDate ?? d,
      x: report === null ? { is: "closed" } : {
        // The demo's answer is of this very moment: the clock and the person's other shifts have nothing to add to it.
        is: "report", ...person, report, silentAt: null, postDay: mskDay(request.now.getTime()), takeable: [], ownBefore: [], own: null,
      },
    }));
  },
  reportCard: (request) => {
    const [rows, cards] = [everyReport(request), cardsOf(request)];
    const last = lastOfColleagues(rows, request);
    const known = new Set(rows.map(({ i }) => i));
    return [
      ...rows.map(({ i, u, d, person, item }) => {
        const card = cards.get(i) ?? null;
        return {
          i, u, d: card?.reportDate ?? d,
          x: { ...person, item, card, own: null, ...(i === last?.i && { handover: { name: last.name, pages: last.pages, text: HANDOVER } }) },
        };
      }),
      ...[...cards].filter(([i]) => !known.has(i)).map(([i, card]) => ({ i, u: card.userId, d: card.reportDate, x: { userIds: [card.userId], enabledSince: null, item: null, card, own: null } })),
    ];
  },
};
