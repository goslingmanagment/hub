import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbShiftReports } from "../kinds/report.ts";
import { draftsOfList } from "../report.ts";

const DAY_MS = 86_400_000;

interface WbShiftReportsQuery {
  from: string;
  to: string;
  userId?: number | undefined;
  /** Days the caller reads the reader's own reports of anyway: whose they are is told by any of them. */
  beside?: { from: string; to: string };
}

/**
 * A person's shifts begun in a window of Moscow days, with their reports' state: the reader's own by default. Null — the
 * rows hold no shift of theirs at all, so nothing here knows their right.
 */
export const shiftReportsListBuilder: WbBuilder<WbShiftReportsQuery, WbShiftReports | null> = {
  operation: "shiftReportsList",
  build(rows, query, viewer, now) {
    const own = query.userId === undefined || viewer.ownLogins.has(query.userId);
    const asked = own ? [...viewer.ownLogins] : [query.userId!];
    const days = reportDays(query);
    let found = rows.of("reportCard", { users: asked, days });
    // A window with no shift tells nothing of the person: the days beside it do, before every report they ever had.
    const wide = query.beside === undefined ? days : reportDays(query.beside);
    const some = found[0] ?? rows.of("reportCard", { users: asked, days: wide })[0]
      ?? (rows.whole("reportCard", { users: asked, days: wide }) ? rows.of("reportCard", { users: asked })[0] : undefined);
    if (some === undefined) return null;
    const { userIds, enabledSince } = some.x;
    if (userIds.some((userId) => !asked.includes(userId))) found = rows.of("reportCard", { users: userIds, days });
    const serverNow = now.toISOString();
    if (own && enabledSince === null) return { enabled: false, enabledSince: null, shifts: [], serverNow };

    const [from, to] = [Date.parse(`${query.from}T00:00:00+03:00`), Date.parse(`${query.to}T00:00:00+03:00`) + DAY_MS];
    const shifts = found.flatMap(({ x }) => x.item ?? [])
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

/** A shift's day is the one its report is of: a day off its start at most. */
const reportDays = ({ from, to }: { from: string; to: string }) => ({ from: dayAfter(from, -1), to: dayAfter(to, 1) });
const dayAfter = (day: string, days: number) => moscowDayOfMs(Date.parse(`${day}T12:00:00+03:00`) + days * DAY_MS);
