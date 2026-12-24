import { moscowDayOfMs as moscowDayOf } from "../time.ts";
import type { WbTeamDoc, WbTeamMember } from "./kinds/team.ts";
import { ruleSlotsOf, scheduleSpansOf, slotOccurrencesOf, slotRuns, type RuleSlot, type ScheduleLine } from "./schedule.ts";

/**
 * A team on «Сегодня» at a moment: who is on a shift on its pages, whom the schedule names and who is not at work, the
 * hours nobody covers. One rule for Hub's read (apps/runtime services/workboard-today.ts) and the rows. Pure.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A slot that began less than this ago does not yet make a person «не вышел». */
const LATE_AFTER_MS = 15 * MINUTE_MS;
/** The gaps' step and horizon. */
const GAP_STEP_MS = 30 * MINUTE_MS;
const GAP_HORIZON_MS = 3 * DAY_MS;

/** The swaps' days a team is read with: a line of the evening before still runs, the gaps look so far ahead. */
export const TODAY_LINE_DAYS = { before: 1, after: 4 };

function clock(at: number): string {
  const minutes = Math.floor((at - Date.parse(`${moscowDayOf(at)}T00:00:00+03:00`)) / MINUTE_MS);
  return slotClock(minutes);
}

/** A slot's edge as `HH:MM` (an end of 24:00 stays so). */
function slotClock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

type Member = Pick<WbTeamMember, "personId" | "name" | "userIds" | "pageIds">;

/** The members' lines as the rule reads them: once under each login. */
const slotsOf = (members: readonly Member[], lines: readonly ScheduleLine[], now: number): RuleSlot[] => ruleSlotsOf({
  slots: lines, logins: members.flatMap(({ personId, userIds }) => userIds.map((userId) => ({ personId, userId }))),
  from: new Date(now - TODAY_LINE_DAYS.before * DAY_MS), to: new Date(now + TODAY_LINE_DAYS.after * DAY_MS),
});

/**
 * Whom the schedule names at `now` (their slot on a page of the team began at least 15 minutes ago and still runs) and
 * who is not on a shift, with the line that runs. Pure.
 */
export function absentNow<One extends Member & { onShift: boolean }>(
  input: { members: readonly One[]; lines: readonly ScheduleLine[]; now: number },
): Array<{ member: One; start: string; end: string }> {
  const { members, lines, now } = input;
  const slots = slotsOf(members, lines, now);
  return members.filter((member) => !member.onShift).flatMap((member) => {
    for (const userId of member.userIds) {
      for (const pageId of member.pageIds) {
        const runs = (at: number) => slotRuns(slots, { personId: userId, pageId, at });
        if (!runs(now) || !runs(now - LATE_AFTER_MS)) continue;
        // The line that runs, for its clock: the person's lines of the page, else the every-page ones.
        const own = lines.filter((line) => line.personId === member.personId);
        const line = [...own.filter((one) => one.pageId === pageId), ...own.filter((one) => one.pageId === null)]
          .find((one) => slotRuns(slotsOf([member], [one], now), { personId: userId, pageId, at: now }));
        return [{ member, start: line ? slotClock(line.startMinute) : "", end: line ? slotClock(line.endMinute) : "" }];
      }
    }
    return [];
  });
}

/**
 * The hours from `now` over the next three days that no slot of the team covers: stepped by half an hour from the next
 * half hour, a step covered when a member's slot runs on a page of the team in it; uncovered steps joined into ranges
 * and cut at Moscow midnights. Pure.
 */
export function scheduleGaps(input: { members: readonly Member[]; lines: readonly ScheduleLine[]; now: number }): Array<{ day: string; start: string; end: string }> {
  const slots = slotsOf(input.members, input.lines, input.now);
  const first = Math.ceil(input.now / GAP_STEP_MS) * GAP_STEP_MS;
  const gaps: Array<{ day: string; start: string; end: string }> = [];
  let open: { day: string; from: number } | null = null;
  const close = (at: number) => {
    if (open === null) return;
    const ends = clock(at);
    gaps.push({ day: open.day, start: clock(open.from), end: ends === "00:00" ? "24:00" : ends });
    open = null;
  };
  for (let at = first; at < first + GAP_HORIZON_MS; at += GAP_STEP_MS) {
    const day = moscowDayOf(at);
    if (open !== null && open.day !== day) close(at);
    // Covered: in the middle of the step, any member on any page of the team they work.
    const middle = at + GAP_STEP_MS / 2;
    const covered = input.members.some((member) => member.userIds.some((userId) => member.pageIds.some((pageId) => slotRuns(slots, { personId: userId, pageId, at: middle }))));
    if (covered) close(at);
    else if (open === null) open = { day, from: at };
  }
  close(first + GAP_HORIZON_MS);
  return gaps;
}

/** The same schedule as «График», of the team's pages alone. A night shift keeps a piece on each side of midnight. */
function teamSchedule(members: readonly Member[], lines: readonly ScheduleLine[], now: number): WbTodayTeam["schedule"] {
  const slots = slotsOf(members, lines, now);
  const from = Date.parse(`${moscowDayOf(now)}T00:00:00+03:00`);
  const to = from + GAP_HORIZON_MS;
  const rows: WbTodayTeam["schedule"] = [];
  for (const member of members) {
    const userId = member.userIds[0];
    if (userId === undefined) continue;
    const runs = slotOccurrencesOf(slots, { userIds: new Set(member.userIds), from, to, pagesOfAll: member.pageIds });
    const here = runs.filter((run) => run.pageId !== null && member.pageIds.includes(run.pageId));
    for (const run of scheduleSpansOf(here)) {
      for (let midnight = from; midnight < to; midnight += DAY_MS) {
        const start = Math.max(midnight, run.start);
        const end = Math.min(midnight + DAY_MS, run.end);
        if (start >= end) continue;
        rows.push({ userId, name: member.name, day: moscowDayOf(midnight), start: clock(start), end: end === midnight + DAY_MS ? "24:00" : clock(end) });
      }
    }
  }
  return rows.sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));
}

/** A shift going on. */
export interface TodayShift {
  userId: number;
  name: string;
  startedAt: number;
  /** The last moment it was looked at (≈ now). */
  endedAt: number;
  /** A break going on now is the last one. */
  pauses: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  /** Every page it worked or wrote on, by label. */
  pageLabels: readonly string[];
}

export interface WbTodayTeam {
  modelId: number;
  name: string;
  leadName: string | null;
  people: number;
  onShift: Array<{ userId: number; name: string; startedAt: string; endedAt: string; pauses: Array<{ from: string; to: string }>; pages: string[] }>;
  absent: Array<{ userId: number; name: string; start: string; end: string }>;
  schedule: Array<{ userId: number; name: string; day: string; start: string; end: string }>;
  gaps: Array<{ day: string; start: string; end: string }>;
  noSchedule: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The teams at `now`, by name. `going` — everyone's shifts going on, oldest first: each is shown with the team's pages alone. Pure. */
export function todayTeams(teams: readonly { modelId: number; team: WbTeamDoc }[], going: readonly TodayShift[], now: number): WbTodayTeam[] {
  return [...teams].sort((a, b) => a.team.name.localeCompare(b.team.name, "ru")).map(({ modelId, team }) => {
    const labels = new Set(team.pages.map((page) => page.label));
    const { members, lines } = team;
    return {
      modelId,
      name: team.name,
      leadName: team.leadName,
      people: members.length,
      onShift: going.filter((shift) => shift.pageLabels.some((label) => labels.has(label))).map((shift) => ({
        userId: shift.userId,
        name: shift.name,
        startedAt: iso(shift.startedAt),
        endedAt: iso(shift.endedAt),
        pauses: shift.pauses.map((pause) => ({ from: iso(pause.from), to: iso(pause.to) })),
        pages: shift.pageLabels.filter((label) => labels.has(label)),
      })),
      absent: absentNow({ members, lines, now }).map(({ member, start, end }) => ({ userId: member.userIds[0] ?? 0, name: member.name, start, end })),
      schedule: teamSchedule(members, lines, now),
      gaps: scheduleGaps({ members, lines, now }),
      noSchedule: !team.scheduled,
    };
  });
}

/** A lead record this fresh (or none yet) shows the card «Первый день». */
const FIRST_DAY_MS = 3 * DAY_MS;
export const isFirstDay = (grantedAt: readonly string[], now: number): boolean => grantedAt.every((at) => now - Date.parse(at) < FIRST_DAY_MS);

/**
 * How long «От прошлой смены» is said, on the board and on «Сегодня»: a day from the end of the shift that wrote it. In
 * a day every shift of the page has read it once; a page whose shifts leave no comment showed the last one for days.
 */
export const HANDOVER_MS = DAY_MS;
/** The newest reports whose comments «Сегодня» looks at. */
export const HANDOVERS = 5;
