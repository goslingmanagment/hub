import type { WbBuilder } from "../builder.ts";
import { lastDaysOf } from "../own-window.ts";
import type { WbRowSource } from "../rows.ts";
import { numbersOf, type ShownShiftNumbers } from "../shift-numbers.ts";
import { shiftsForJournal, shiftsWithNumbers } from "../shift-quality.ts";
import type { WbViewer } from "../types.ts";
import { middleOfWork, type WorkOfRows } from "../work.ts";

export interface WbChatterNumbers {
  userId: number;
  username: string;
  personId: number | null;
  userIds: number[];
  week: ShownShiftNumbers & { shifts: number; unconfirmedShifts: number };
  shifts: Array<{
    userId: number; startedAt: string; endedAt: string; ongoing: boolean; pages: string[]; confirmed: boolean; numbers: ShownShiftNumbers;
  }>;
}

interface WbTeamChatterNumbersQuery {
  from?: string | undefined;
  to?: string | undefined;
  userId?: number | undefined;
}

export interface WbTeamChatterNumbers {
  from: string;
  to: string;
  chatters: WbChatterNumbers[];
  serverNow: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

export interface WbJournalNumbers extends Omit<WbTeamChatterNumbers, "chatters"> {
  chatters: Array<Omit<WbChatterNumbers, "week">>;
}

type ReadShift = WorkOfRows & { numbers: ShownShiftNumbers };

/** A person with two logins is one line, led by the login with the most shifts (the first on a tie). */
function chattersOfShifts<T extends ReadShift, Extra extends object>(shifts: readonly T[], total: (mine: T[]) => Extra) {
  const people = new Map<string, T[]>();
  for (const shift of shifts) {
    const key = shift.personId === null ? `login:${shift.userId}` : `person:${shift.personId}`;
    const known = people.get(key);
    if (known === undefined) people.set(key, [shift]);
    else known.push(shift);
  }
  return [...people.values()].map((mine) => {
    const shiftsOf = (userId: number) => mine.filter((one) => one.userId === userId).length;
    const logins = [...new Set(mine.map((one) => one.userId))].sort((a, b) => a - b);
    const lead = [...logins].sort((a, b) => shiftsOf(b) - shiftsOf(a) || a - b)[0]!;
    return {
      userId: lead,
      username: mine.find((one) => one.userId === lead)!.username,
      personId: mine[0]!.personId,
      userIds: [lead, ...logins.filter((id) => id !== lead)],
      ...total(mine),
      shifts: mine
        .sort((a, b) => b.work.startedAt - a.work.startedAt || a.userId - b.userId)
        .map((one) => ({
          userId: one.userId,
          startedAt: iso(one.work.startedAt),
          endedAt: iso(one.work.endedAt),
          ongoing: one.work.ongoing,
          pages: [...one.work.pages.keys()].sort(),
          confirmed: false,
          numbers: one.numbers,
        })),
    };
  }).sort((a, b) => a.username.localeCompare(b.username));
}

/** The public period counts shifts by their middle. A journal looks them up by login and start, including both edges. */
function readNumbers<T extends ReadShift, Extra extends object>(
  membership: "overlap" | "middle",
  read: (rows: WbRowSource, input: Parameters<typeof shiftsWithNumbers>[1]) => T[],
  total: (mine: T[]) => Extra,
) {
  return (rows: WbRowSource, query: WbTeamChatterNumbersQuery, viewer: WbViewer, now: Date) => {
    const { from, to } = lastDaysOf(query, now);
    const [start, end] = [from.getTime(), to.getTime()];
    const all = read(rows, { from: start, to: end, now: now.getTime(), pages: viewer.pages });
    const personId = query.userId === undefined ? null : personOfLogin(rows, viewer, query.userId, all);
    const shifts = all.filter((shift) => {
      if (membership === "middle") {
        const middle = middleOfWork(shift.work);
        if (middle < start || middle >= end) return false;
      }
      return query.userId === undefined || shift.userId === query.userId || (personId !== null && shift.personId === personId);
    });
    return { from: from.toISOString(), to: to.toISOString(), chatters: chattersOfShifts(shifts, total), serverNow: now.toISOString() };
  };
}

/** The journal and report cards read each shift, never a weekly union of fan sets. */
export const teamJournalNumbersBuilder: WbBuilder<WbTeamChatterNumbersQuery, WbJournalNumbers> = {
  operation: "teamChatterNumbers",
  build: readNumbers("overlap", shiftsForJournal, () => ({})),
};

/** The public operation keeps its exact week. A fan in several shifts still counts once. */
export const teamChatterNumbersBuilder: WbBuilder<WbTeamChatterNumbersQuery, WbTeamChatterNumbers> = {
  operation: "teamChatterNumbers",
  build: readNumbers("middle",
    (rows, input) => shiftsWithNumbers(rows, input).map((one) => {
      const counted = { ...one, workedMinutes: one.work.workedMinutes };
      return { ...counted, numbers: numbersOf([counted]) };
    }),
    (mine) => ({ week: { ...numbersOf(mine), shifts: mine.length, unconfirmedShifts: mine.length } }),
  ),
};

/** Whose the login is, as far as this reader may know: their own, one of their teams', or one that worked here. */
function personOfLogin(rows: WbRowSource, viewer: WbViewer, userId: number, shifts: readonly WorkOfRows[]): number | null {
  if (viewer.ownLogins.has(userId)) return viewer.personId;
  const person = rows.of("person").find((row) => row.x.logins.some((login) => login.userId === userId));
  return person === undefined ? shifts.find((shift) => shift.userId === userId)?.personId ?? null : Number(person.i);
}
