import {
  CHATTER_SHIFT_END_IDLE_MINUTES,
  MASS_SEND_MIN_CHATS,
  TEAM_BROADCASTS_MAX,
  TEAM_COVERAGE_MAX_DAYS,
  type TeamEmptyHoursResponse,
  type TeamGreetingsResponse,
} from "@agency_hub_core/contracts";
import { listBroadcasts, listEmptyHours, listGreetings } from "@agency_hub_core/db";
import { addUtcDays } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { salesWindow, type SalesPeriod } from "./team-sales.ts";
import { requireTeamReader } from "./teams.ts";

/**
 * Chat Memory week 6, «Покрытие» (docs/plans/2026-10-24-chat-memory/week-6.md
 * §В–Г): the owner's and team leads' analytics of who the team leaves waiting.
 * The rules live in the repository (packages/db repositories/team-coverage.ts).
 * A guide, not a basis for pay. Database only and read-only.
 */

/** How long after subscribing a fan's purchases are counted (`listGreetings`), days. */
const GREETING_RESULT_DAYS = 7;

export async function readTeamEmptyHours(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined },
): Promise<TeamEmptyHoursResponse> {
  // A cookie session of the owner or a team lead; a chatter and every device token are refused.
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to } = salesWindow(input.query, now, TEAM_COVERAGE_MAX_DAYS);
  const rows = await listEmptyHours(app.db, {
    from, to, pages: input.pageScope ?? "all", burstMinFans: MASS_SEND_MIN_CHATS, idleEndMinutes: CHATTER_SHIFT_END_IDLE_MINUTES,
  });
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    pages: rows.map((row) => ({
      pageLabel: row.pageLabel,
      platform: row.platform,
      shiftsSince: row.shiftsSince?.toISOString() ?? null,
      hoursWithFans: row.hoursWithFans,
      emptyHours: row.emptyHours,
      emptyByHour: row.emptyByHour,
      fans: row.fans,
      payers: row.payers,
      waitedOverHour: row.waitedOverHour,
      waitedNetMills: row.waitedNetMills,
    })),
    serverNow: now.toISOString(),
  };
}

export async function readTeamGreetings(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined },
): Promise<TeamGreetingsResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to } = salesWindow(input.query, now, TEAM_COVERAGE_MAX_DAYS);
  const pages = input.pageScope ?? "all";
  const greetings = await listGreetings(app.db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS });
  // Whose days are not over yet is told by now. The read tells it by the period's end: the same moment, unless that is past.
  const young = addUtcDays(now, -GREETING_RESULT_DAYS);
  const recent = to >= now ? greetings.map((row) => ({ ...row, newSubscribers: row.recent }))
    : to <= young ? [] : await listGreetings(app.db, { from: young > from ? young : from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS });
  const recentOf = new Map(recent.map((row) => [row.pageLabel, row.newSubscribers]));
  const broadcasts = await listBroadcasts(app.db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS });

  const catalog = new Map<string, { platform: string }>();
  for (const row of [...greetings, ...broadcasts]) catalog.set(row.pageLabel, { platform: row.platform });
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    pages: [...catalog.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([pageLabel, { platform }]) => {
        const greeting = greetings.find((row) => row.pageLabel === pageLabel);
        const own = broadcasts.filter((row) => row.pageLabel === pageLabel);
        const sum = (key: "deliveries" | "replied" | "bought") => own.reduce((total, row) => total + row[key], 0);
        return {
          pageLabel,
          platform,
          newSubscribers: greeting?.newSubscribers ?? 0,
          autoWelcomed: greeting?.autoWelcomed ?? 0,
          greeted: greeting?.greeted ?? 0,
          greetingMedianSeconds: greeting?.greetingMedianSeconds ?? null,
          repliedWithinHour: greeting?.repliedWithinHour ?? 0,
          boughtGreeted: greeting?.boughtGreeted ?? 0,
          boughtNotGreeted: greeting?.boughtNotGreeted ?? 0,
          recent: recentOf.get(pageLabel) ?? 0,
          broadcasts: { sent: own.length, deliveries: sum("deliveries"), replied: sum("replied"), bought: sum("bought") },
        };
      }),
    broadcasts: broadcasts.slice(0, TEAM_BROADCASTS_MAX).map((row) => ({
      pageLabel: row.pageLabel,
      sentAt: row.sentAt.toISOString(),
      preview: row.preview,
      priceMills: row.priceMills,
      files: row.files,
      massMessage: row.massMessage,
      deliveries: row.deliveries,
      replied: row.replied,
      bought: row.bought,
      ppvBought: row.ppvBought,
    })),
    serverNow: now.toISOString(),
  };
}
