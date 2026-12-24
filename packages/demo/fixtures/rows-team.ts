import { isDemoReply, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS } from "../world.ts";
import { chatterWorld } from "./account-model.ts";
import { answerOf, type DemoRows } from "./rows.ts";
import { demoShiftId } from "./sale-claims.ts";
import { shellHandlers } from "./shell.ts";
import { shiftReportHandlers } from "./shift-reports.ts";
import { teamReportCards } from "./team-shift-reports.ts";
import { mskDay } from "./team-world.ts";

/** The rows of the shifts' reports: each as its review reads it, and its card in the list of the team's. */

/** A person's shifts as the reports know them, each with what this reader is answered of it. */
function reportsOf(request: DemoRequest, user: typeof DEMO_CHATTERS[number]) {
  const shifts = chatterWorld(user, request.now).shifts.filter((shift) => !shift.visit);
  const days = { from: mskDay(shifts.at(-1)!.start), to: mskDay(request.now.getTime()) };
  const { enabledSince, shifts: items } = answerOf(shiftReportHandlers, "shiftReportsList", request, { userId: String(user.id), ...days })!;
  const person = { userIds: [user.id], enabledSince };
  return shifts.map((shift) => {
    const shiftId = demoShiftId(shift, user);
    const report = shiftReportHandlers.shiftReport!({ ...request, params: { shiftId: String(shiftId) }, query: {}, body: null });
    const reportDate = mskDay(shift.start);
    return {
      i: String(shiftId), u: user.id, d: reportDate,
      x: isDemoReply(report) ? { is: "closed" as const, ...person } : {
        is: "report" as const, ...person, item: items.find((item) => item.shiftId === shiftId) ?? null,
        // The demo's answer is of this very moment: the clock and the person's other shifts have nothing to add to it.
        report, silentAt: null, postDay: mskDay(request.now.getTime()), takeable: [], ownBefore: [], own: null,
      },
    };
  });
}

/** Each beside its card in the team's list, and the cards of the shifts whose report the demo has nothing of. */
function withCards(request: DemoRequest, rows: ReturnType<typeof reportsOf>): ReturnType<NonNullable<DemoRows["report"]>> {
  const cards = new Map(teamReportCards(request).map((card) => [String(card.shiftId), card]));
  const known = new Set(rows.map((row) => row.i));
  return [
    ...rows.map((row) => {
      const card = cards.get(row.i) ?? null;
      return { ...row, d: card?.reportDate ?? row.d, x: { ...row.x, card } };
    }),
    ...[...cards].filter(([id]) => !known.has(id)).map(([i, card]) => ({ i, u: card.userId, d: card.reportDate, x: { is: "closed" as const, userIds: [card.userId], enabledSince: null, card } })),
  ];
}

const HANDOVER = "Фан из Техаса ждёт видео к выходным, ответ обещан ему до вечера. Новенький спрашивал про скидку, скидок не обещано.";

/** The last shift over on the reader's pages, not their own: whose comment they read. The owner works no page. */
function lastOfColleagues(rows: ReturnType<typeof reportsOf>, request: DemoRequest) {
  const { user } = answerOf(shellHandlers, "me", request)!;
  if (user.role === "owner" || request.scenario === "today-empty") return undefined;
  const own = new Set(user.assignedPages.map((page) => page.label));
  return rows.flatMap(({ i, x }) => {
    if (x.is !== "report" || x.report.shift.ongoing || x.report.shift.userId === user.id) return [];
    const pages = x.report.shift.pages.filter((page) => own.has(page));
    return pages.length === 0 ? [] : [{ i, pages, endedAt: x.report.shift.endedAt }];
  }).sort((left, right) => right.endedAt.localeCompare(left.endedAt))[0];
}

export const teamRows: DemoRows = {
  report: (request) => {
    const rows = DEMO_CHATTERS.flatMap((user) => reportsOf(request, user));
    const last = lastOfColleagues(rows, request);
    return withCards(request, rows).map((row) => (row.i === last?.i && row.x.is === "report" ? { ...row, x: { ...row.x, handover: { pages: last.pages, text: HANDOVER } } } : row));
  },
};
