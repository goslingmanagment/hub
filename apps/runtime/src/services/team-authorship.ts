import type { TeamAuthorshipQuery, TeamAuthorshipResponse } from "@agency_hub_core/contracts";
import { readTeamStatNames } from "@agency_hub_core/db";
import { addUtcDays, startOfBusinessDay } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { AUTHORSHIP_STAT, readTeamStat, type AuthorshipDay } from "./team-stat-days.ts";
import { requireTeamReader } from "./teams.ts";
import { together } from "./together.ts";

/**
 * Chat Memory week 1 (docs/plans/2026-10-24-chat-memory/plan.md §1, «Доля без
 * автора»): how many of each page's personal outgoing messages have an author
 * (`teamAuthorship`), per Moscow day — the number the roadmap's «at least 95 %
 * of outgoing messages from team browsers have an author» is read from.
 * What counts as personal and as «in a shift» is the repository's
 * (packages/db repositories/message-authorship.ts); a day of it is counted once
 * and kept (team-stat-days.ts).
 *
 * Database only and read-only.
 */
export async function readTeamAuthorship(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamAuthorshipQuery; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamAuthorshipResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const from = addUtcDays(startOfBusinessDay(now), -(input.query.days - 1));
  const [{ rows, asOf }, names] = await together(app.db, [
    () => readTeamStat(app, AUTHORSHIP_STAT, { from, to: now, now, scope: input.pageScope, signal: input.signal }),
    () => readTeamStatNames(app.db),
  ]);

  // The pages that had either: personal messages, or messages with an author. A deleted page is nobody's to look at any more.
  const pages = new Map<number, Array<AuthorshipDay & { day: string }>>();
  for (const { day, pageId, doc } of rows) {
    if (names.pages.get(pageId)?.deleted === true) continue;
    pages.set(pageId, [...(pages.get(pageId) ?? []), { ...doc, day }]);
  }

  return {
    from: from.toISOString(),
    to: asOf.toISOString(),
    pages: [...pages.entries()]
      .map(([pageId, own]) => {
        const days = own.flatMap(({ day, counts }) => (counts === null ? [] : [{ day, ...counts }]));
        const sum = (key: "personal" | "authored" | "inShift" | "inShiftAuthored") => days.reduce((total, day) => total + day[key], 0);
        const authors = new Map<number, number>();
        for (const day of own) {
          for (const [userId, messages] of Object.entries(day.authors)) authors.set(Number(userId), (authors.get(Number(userId)) ?? 0) + messages);
        }
        return {
          pageLabel: names.pages.get(pageId)?.label ?? "",
          platform: names.pages.get(pageId)?.platform ?? "",
          total: { personal: sum("personal"), authored: sum("authored"), inShift: sum("inShift"), inShiftAuthored: sum("inShiftAuthored") },
          days,
          authors: [...authors.entries()]
            .map(([userId, messages]) => ({ userId, username: names.usernames.get(userId) ?? "", messages }))
            .sort((a, b) => b.messages - a.messages || a.username.localeCompare(b.username)),
        };
      })
      .sort((a, b) => b.total.personal - a.total.personal || a.pageLabel.localeCompare(b.pageLabel)),
    serverNow: now.toISOString(),
  };
}
