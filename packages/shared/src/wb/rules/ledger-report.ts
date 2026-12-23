import type { WbLedgerDayReport, WbLedgerHubUser, WbLedgerReportPerson, WbLedgerReportPost, WbLedgerReportsDay, WbOwnLedgerReport } from "../kinds/ledgerReport.ts";

export type LedgerReportOfDay = Omit<WbLedgerDayReport, "named">;

/**
 * Everybody's reports of several days as one list. Who a person is may be known from another day: the first of their drafts
 * in the period names their login, and only without one a login of their name is taken.
 */
export function ledgerReportsOf(days: readonly WbLedgerReportsDay[]): { reports: LedgerReportOfDay[]; posts: WbLedgerReportPost[] } {
  const logins = new Map<string, WbLedgerHubUser | null>();
  for (const day of days) for (const { slug, hubUser } of day.logins) if (!logins.has(slug)) logins.set(slug, hubUser);
  const personOf = (person: WbLedgerReportPerson): WbLedgerReportPerson => {
    const hubUser = person.slug === null ? null : logins.get(person.slug) ?? null;
    return hubUser === null ? person : { slug: person.slug, hubUser, name: hubUser.username };
  };
  return {
    reports: days.flatMap((day) => day.reports)
      .map(({ named, ...report }) => (named ? report : { ...report, person: personOf(report.person) }))
      .sort((left, right) => right.reportDate.localeCompare(left.reportDate) || left.person.name.localeCompare(right.person.name) || left.key.localeCompare(right.key)),
    posts: days.flatMap((day) => day.posts)
      .map((post) => ({ ...post, person: personOf(post.person) }))
      .sort((left, right) => right.postedAt.localeCompare(left.postedAt) || right.id - left.id),
  };
}

/** One's own reports, the newest first. */
export const newestReportFirst = (left: WbOwnLedgerReport, right: WbOwnLedgerReport): number => right.reportDate.localeCompare(left.reportDate)
  || (right.windowFrom === null ? 0 : Date.parse(right.windowFrom)) - (left.windowFrom === null ? 0 : Date.parse(left.windowFrom))
  || (right.id ?? 0) - (left.id ?? 0);
