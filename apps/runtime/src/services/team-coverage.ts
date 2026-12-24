import { TEAM_BROADCASTS_MAX, TEAM_COVERAGE_MAX_DAYS, type TeamEmptyHoursResponse, type TeamGreetingsResponse } from "@agency_hub_core/contracts";
import { listFirstShiftMinutes, readTeamStatNames, sumFanPayments } from "@agency_hub_core/db";
import { addUtcDays, millsToNumber, sumMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { salesWindow, type SalesPeriod } from "./team-sales.ts";
import { EMPTY_HOURS_STAT, GREETINGS_STAT, earlier, readTeamStat, type EmptyHoursDay, type GreetingsDay } from "./team-stat-days.ts";
import { requireTeamReader } from "./teams.ts";
import { together } from "./together.ts";

/**
 * Chat Memory week 6, «Покрытие» (docs/plans/2026-10-24-chat-memory/week-6.md
 * §В–Г): the owner's and team leads' analytics of who the team leaves waiting.
 * The rules live in the repository (packages/db repositories/team-coverage.ts), a day
 * of them is counted once and kept (team-stat-days.ts); here the days are added up.
 * A guide, not a basis for pay. Database only and read-only.
 */

/** How long after subscribing a fan's purchases are counted (`listNewSubscribers`), days. */
const GREETING_RESULT_DAYS = 7;
/** A payer of `teamEmptyHours` paid on the page within these days before the period's end. */
const PAYER_DAYS = 30;

/** The rows' days put under their page. */
function byPageOf<Doc>(rows: ReadonlyArray<{ pageId: number; doc: Doc }>): Map<number, Doc[]> {
  const pages = new Map<number, Doc[]>();
  for (const { pageId, doc } of rows) pages.set(pageId, [...(pages.get(pageId) ?? []), doc]);
  return pages;
}

export async function readTeamEmptyHours(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamEmptyHoursResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to: end } = salesWindow(input.query, now, TEAM_COVERAGE_MAX_DAYS);
  const [{ rows, asOf }, names, since] = await together(app.db, [
    () => readTeamStat(app, EMPTY_HOURS_STAT, { from, to: end, now, scope: input.pageScope, signal: input.signal }),
    () => readTeamStatNames(app.db),
    () => listFirstShiftMinutes(app.db),
  ]);
  const to = asOf < end ? asOf : end;
  const days = byPageOf<EmptyHoursDay>(rows);
  // A page nobody has worked on in the extension is shown while fans write to it: nothing of it can be counted.
  const shown = [...names.pages.entries()].filter(([pageId]) => (input.pageScope === undefined || input.pageScope.includes(pageId))
    && (since.has(pageId) || (days.get(pageId) ?? []).some((day) => day.unknown.length > 0)));
  const paid = await sumFanPayments(app.db, { from: addUtcDays(to, -PAYER_DAYS), to, pages: shown.map(([pageId]) => pageId) });
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    pages: shown.map(([pageId, page]) => {
      const own = days.get(pageId) ?? [];
      const emptyByHour = Array.from({ length: 24 }, () => 0);
      for (const hour of own.flatMap((day) => day.empty)) emptyByHour[hour]! += 1;
      const emptyHours = own.reduce((sum, day) => sum + day.empty.length, 0);
      const chats = new Map<string, { fanId: number | null; overAt: number | null }>();
      for (const [conv, fanId, overAt] of own.flatMap((day) => day.chats)) {
        chats.set(conv, { fanId, overAt: earlier(chats.get(conv)?.overAt ?? null, overAt) });
      }
      const fans = [...chats.values()].map(({ fanId, overAt }) => ({ paid: paid.get(`${pageId}:${fanId}`) ?? 0n, waited: overAt !== null && overAt < to.getTime() }));
      return {
        pageLabel: page.label,
        platform: page.platform,
        shiftsSince: since.get(pageId)?.toISOString() ?? null,
        hoursWithFans: emptyHours + own.reduce((sum, day) => sum + day.worked.length, 0),
        emptyHours,
        emptyByHour,
        fans: fans.length,
        payers: fans.filter((fan) => fan.paid > 0n).length,
        waitedOverHour: fans.filter((fan) => fan.waited).length,
        waitedNetMills: millsToNumber(sumMills(fans.filter((fan) => fan.waited).map((fan) => fan.paid))),
      };
    }).sort((a, b) => a.pageLabel.localeCompare(b.pageLabel)),
    serverNow: now.toISOString(),
  };
}

/** The middle one, the earlier of the two of an even number; null — of none. Pure. */
export function medianOf(values: readonly number[]): number | null {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? null;
}

export async function readTeamGreetings(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamGreetingsResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to: end } = salesWindow(input.query, now, TEAM_COVERAGE_MAX_DAYS);
  const [{ rows, asOf }, { pages: names }] = await together(app.db, [
    () => readTeamStat(app, GREETINGS_STAT, { from, to: end, now, scope: input.pageScope, signal: input.signal }),
    () => readTeamStatNames(app.db),
  ]);
  const pages = [...byPageOf<GreetingsDay>(rows).entries()].map(([pageId, own]) => ({
    pageLabel: names.get(pageId)?.label ?? "",
    platform: names.get(pageId)?.platform ?? "",
    subscribers: own.flatMap((day) => day.subscribers),
    broadcasts: own.flatMap((day) => day.broadcasts),
  }));
  // Whose seven days are not over yet is told by now, not by the period's end.
  const young = addUtcDays(now, -GREETING_RESULT_DAYS).getTime();
  return {
    from: from.toISOString(),
    to: (asOf < end ? asOf : end).toISOString(),
    pages: pages
      .map(({ pageLabel, platform, subscribers, broadcasts }) => {
        const greeted = subscribers.filter((one) => one.greeted !== null);
        const sum = (key: "deliveries" | "replied" | "bought") => broadcasts.reduce((total, row) => total + row[key], 0);
        return {
          pageLabel,
          platform,
          newSubscribers: subscribers.length,
          autoWelcomed: subscribers.filter((one) => one.auto).length,
          greeted: greeted.length,
          greetingMedianSeconds: medianOf(greeted.map((one) => one.greeted!)),
          repliedWithinHour: greeted.filter((one) => one.replied).length,
          boughtGreeted: greeted.filter((one) => one.bought).length,
          boughtNotGreeted: subscribers.filter((one) => one.greeted === null && one.bought).length,
          recent: subscribers.filter((one) => one.at > young).length,
          broadcasts: { sent: broadcasts.length, deliveries: sum("deliveries"), replied: sum("replied"), bought: sum("bought") },
        };
      })
      .sort((a, b) => a.pageLabel.localeCompare(b.pageLabel)),
    broadcasts: pages
      .flatMap(({ pageLabel, broadcasts }) => broadcasts.map((row) => ({ pageLabel, ...row })))
      .sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt) || a.pageLabel.localeCompare(b.pageLabel))
      .slice(0, TEAM_BROADCASTS_MAX),
    serverNow: now.toISOString(),
  };
}
