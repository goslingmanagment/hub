import { moscowDayOfMs, workKeyOf } from "@agency_hub_core/shared";

import { isDemoReply, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS } from "../world.ts";
import { chatterWorld } from "./account-model.ts";
import { peopleHandlers } from "./people.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { demoShiftId } from "./sale-claims.ts";
import { shiftReportHandlers } from "./shift-reports.ts";
import { MIN, isoAt, mskDay, teamViewerPages, teamWorld, workedPages, type DemoShift } from "./team-world.ts";

/** The rows of a shift's review: everyone's work, and the reports of the people who hand their shifts in. */

/** The work up to its last action and the breaks before it: what comes after is counted from the clock (`workAt`). */
function standing({ ongoing, startedAt, endedAt, lastInputAt, workedMinutes, pauses }: DemoShift) {
  if (!ongoing) return { endedAt: isoAt(endedAt), workedMinutes, pauses };
  const before = pauses.filter((pause) => pause.from < lastInputAt);
  return { endedAt: null, workedMinutes: (lastInputAt - startedAt - before.reduce((sum, pause) => sum + pause.to - pause.from, 0)) / MIN, pauses: before };
}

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
      x: isDemoReply(report) ? { is: "closed" as const, ...person, card: null } : {
        is: "report" as const, ...person, item: items.find((item) => item.shiftId === shiftId) ?? null,
        // The team's list of reports stays on its old address here: the demo has no sales among the rows to count it by.
        card: null,
        // The demo's answer is of this very moment: the clock and the person's other shifts have nothing to add to it.
        report, silentAt: null, postDay: mskDay(request.now.getTime()), takeable: [], ownBefore: [], own: null,
      },
    };
  });
}

export const teamRows: DemoRows = {
  work: (request) => {
    const pages = teamViewerPages(request)!;
    const { people } = answerOf(peopleHandlers, "teamPeople", { ...request, role: "owner" })!;
    const personOf = (userId: number) => people.find((person) => person.logins.some((login) => login.userId === userId));
    return teamWorld(request.now).shifts.filter((shift) => shift.pages.some((page) => pages.includes(page.pageLabel))).map((shift) => ({
      i: workKeyOf(shift.user.id, shift.startedAt), u: shift.user.id, d: moscowDayOfMs(shift.startedAt),
      x: {
        username: shift.user.username, name: personOf(shift.user.id)?.displayName ?? shift.user.username, personId: personOf(shift.user.id)?.id ?? null,
        kind: "shift", startedAt: isoAt(shift.startedAt), lastInputAt: isoAt(shift.lastInputAt), lastBeatAt: isoAt(shift.lastBeatAt), silentFrom: null, holdsSales: true,
        ...standing(shift), pauses: standing(shift).pauses.map((pause) => ({ from: isoAt(pause.from), to: isoAt(pause.to) })),
        pages: shift.pages.map(({ pageLabel, activeMinutes, messages }) => ({
          id: pageIdOf(pageLabel), label: pageLabel, activeMinutes, messages, salesSince: workedPages(shift).includes(pageLabel) ? isoAt(shift.startedAt) : null,
        })),
      },
    }));
  },

  report: (request) => DEMO_CHATTERS.flatMap((user) => reportsOf(request, user)),
};
