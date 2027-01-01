import { customOrderCode } from "../../custom-order-rules.ts";
import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { liveOrdersOn } from "../kinds/custom.ts";
import { ownWorkDay } from "../own-window.ts";
import type { WbRowSource } from "../rows.ts";
import { HANDOVER_MS, HANDOVERS, isFirstDay, todayTeams, type WbTodayTeam } from "../today.ts";
import type { WbViewer, WireRow } from "../types.ts";
import { parseWorkKey, WORK_LONGEST_MS, workOfDoc } from "../work.ts";
import { ownPerson } from "./accountStart.ts";

const DAY_MS = 86_400_000;

export interface WbWorkboardToday {
  handover: Array<{ shiftId: number; person: { userId: number; name: string }; pages: string[]; endedAt: string; comment: string }>;
  customsToGive: Array<{ code: string; pageLabel: string | null; fanName: string | null; since: string }>;
  team: {
    firstDay: boolean;
    teams: WbTodayTeam[];
    reviews: Array<{ userId: number; name: string; startedAt: string; endedAt: string; pages: string[]; workedMinutes: number }>;
  } | null;
  serverNow: string;
}

/** What «Сегодня» shows beyond the person's own shifts. */
export const workboardTodayBuilder: WbBuilder<Record<never, never>, WbWorkboardToday> = {
  operation: "workboardToday",
  build: (rows, _query, viewer, now) => ({
    handover: handoverOf(rows, viewer, now.getTime()),
    customsToGive: customsToGive(rows, viewer),
    team: teamPart(rows, viewer, now.getTime()),
    serverNow: now.toISOString(),
  }),
};

/** The leader's teams of it alone («График»): the rest takes the cards of the colleagues' reports, by far its heaviest rows. */
export const teamsTodayBuilder: WbBuilder<Record<never, never>, Pick<WbWorkboardToday, "team">> = {
  operation: "workboardToday (the teams)",
  build: (rows, _query, viewer, now) => ({ team: teamPart(rows, viewer, now.getTime()) }),
};

/** «От прошлой смены»: what a colleague's report of the last day says to whoever works the reader's pages. */
function handoverOf(rows: WbRowSource, viewer: WbViewer, now: number): WbWorkboardToday["handover"] {
  if (viewer.assignedPages === null || viewer.assignedPages.size === 0) return [];
  // A report is of the day before the shift ended at the earliest.
  const days = { from: moscowDayOfMs(now - HANDOVER_MS - DAY_MS), to: moscowDayOfMs(now + DAY_MS) };
  return rows.of("reportCard", { days })
    .flatMap(({ x: { item, handover } }) => (item === null || handover === undefined || Date.parse(item.endedAt) < now - HANDOVER_MS || viewer.ownLogins.has(item.userId) ? [] : [{ item, handover }]))
    .sort((a, b) => b.item.endedAt.localeCompare(a.item.endedAt) || b.item.shiftId - a.item.shiftId)
    .slice(0, HANDOVERS)
    .filter(({ handover }) => handover.text !== "")
    .map(({ item, handover }) => ({
      shiftId: item.shiftId, person: { userId: item.userId, name: handover.name }, pages: handover.pages, endedAt: item.endedAt, comment: handover.text,
    }));
}

/** Numbers of direct links on each home, also used to prepare the orders behind them. */
export const WB_PERSONAL_LINKS = { matters: 3, orders: 3 };
export const WB_TEAM_LINKS = { matters: 5, orders: 4 };

/** The orders shot and not given yet, the longest waiting first. */
export function ordersToGive(rows: readonly WireRow<"custom">[]) {
  return rows
    .filter((row) => row.x.state === "shot")
    .map((row) => ({ id: Number(row.i), order: row.x, since: row.x.firstPaidAt ?? row.x.stateAt }))
    .sort((a, b) => a.since.localeCompare(b.since) || a.id - b.id);
}

function customsToGive(rows: WbRowSource, viewer: WbViewer): WbWorkboardToday["customsToGive"] {
  if (viewer.assignedPages === null || viewer.assignedPages.size === 0) return [];
  return ordersToGive(rows.of("custom", liveOrdersOn(viewer.assignedPages)))
    .map(({ id, order, since }) => ({
      code: customOrderCode(id), pageLabel: order.pageLabel, fanName: order.fan?.displayName ?? order.fan?.username ?? order.buyer, since,
    }));
}

/** Whoever leads a team, a login of a lead who has none yet, and the owner. */
function teamPart(rows: WbRowSource, viewer: WbViewer, now: number): WbWorkboardToday["team"] {
  const own = viewer.owner ? undefined : ownPerson(rows, viewer)?.own;
  const teams = rows.of("team");
  if (teams.length === 0 && viewer.role !== "team_lead" && !viewer.owner) return null;
  const leads = (own?.teams.records ?? []).filter((record) => record.personId === viewer.personId && record.kind === "lead");
  const labels = new Set(teams.flatMap((row) => row.x.pages.map((page) => page.label)));
  const yesterday = moscowDayOfMs(now - DAY_MS);

  const going: Parameters<typeof todayTeams>[1][number][] = [];
  const reviews: NonNullable<WbWorkboardToday["team"]>["reviews"] = [];
  for (const row of rows.of("work", { days: { from: moscowDayOfMs(now - DAY_MS - WORK_LONGEST_MS), to: moscowDayOfMs(now) } })) {
    const work = workOfDoc(row.x, now);
    const { userId } = parseWorkKey(row.i);
    const pageLabels = row.x.pages.map((page) => page.label).sort();
    if (work.ongoing) {
      if (work.kind === "shift") going.push({ userId, name: row.x.name, startedAt: work.startedAt, endedAt: work.endedAt, pauses: work.pauses, pageLabels });
    } else if (row.x.review === "waits" && !viewer.ownLogins.has(userId) && ownWorkDay({ ...work, kind: "shift" }) === yesterday) {
      const pages = pageLabels.filter((label) => labels.has(label));
      if (pages.length > 0) reviews.push({ userId, name: row.x.name, startedAt: row.x.startedAt, endedAt: row.x.endedAt!, pages, workedMinutes: work.workedMinutes });
    }
  }
  return {
    firstDay: !viewer.owner && isFirstDay(leads.map((record) => record.grantedAt), now),
    teams: todayTeams(teams.map((row) => ({ modelId: Number(row.i), team: row.x })), going.sort((a, b) => a.startedAt - b.startedAt || a.userId - b.userId), now),
    reviews: reviews.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.userId - b.userId),
  };
}
