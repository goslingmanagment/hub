import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbReportPerson, WbShiftReports } from "../kinds/report.ts";
import { draftsOfList } from "../report.ts";
import type { WireRow } from "../types.ts";

const DAY_MS = 86_400_000;

/**
 * A person's shifts begun in a window of Moscow days, with their reports' state: the reader's own by default. Null — the
 * rows hold no shift of theirs at all, so nothing here knows their right.
 */
export const shiftReportsListBuilder: WbBuilder<{ from: string; to: string; userId?: number | undefined }, WbShiftReports | null> = {
  operation: "shiftReportsList",
  build(rows, query, viewer, now) {
    const own = query.userId === undefined || viewer.ownLogins.has(query.userId);
    const asked = own ? [...viewer.ownLogins] : [query.userId!];
    // A shift's day is the one its report is of: a day off its start at most.
    const days = { from: dayAfter(query.from, -1), to: dayAfter(query.to, 1) };
    let found = rows.of("report", { users: asked, days });
    const person = personOf(found) ?? (rows.whole("report", { users: asked, days }) ? personOf(rows.of("report", { users: asked })) : null);
    if (person === null) return null;
    const { userIds, enabledSince } = person;
    if (userIds.some((userId) => !asked.includes(userId))) found = rows.of("report", { users: userIds, days });
    const serverNow = now.toISOString();
    if (own && enabledSince === null) return { enabled: false, enabledSince: null, shifts: [], serverNow };

    const [from, to] = [Date.parse(`${query.from}T00:00:00+03:00`), Date.parse(`${query.to}T00:00:00+03:00`) + DAY_MS];
    const shifts = found.flatMap(({ x }) => (x.is === "report" && x.item !== null ? [x.item] : []))
      .filter(({ startedAt }) => Date.parse(startedAt) >= from && Date.parse(startedAt) < to)
      .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt) || left.shiftId - right.shiftId);
    const drafts = new Set(own ? draftsOfList(shifts, enabledSince === null ? null : new Date(enabledSince)) : []);
    return {
      enabled: enabledSince !== null, enabledSince,
      shifts: shifts.map((item) => (drafts.has(item) ? item : { ...item, draftTotalMills: null })),
      serverNow,
    };
  },
};

const personOf = (rows: readonly WireRow<"report">[]): WbReportPerson | null => rows.flatMap(({ x }) => (x.is === "joined" ? [] : [x]))[0] ?? null;
const dayAfter = (day: string, days: number) => moscowDayOfMs(Date.parse(`${day}T12:00:00+03:00`) + days * DAY_MS);
