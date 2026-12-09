import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { readPeopleWork, type PersonWork } from "./chatter-shifts.ts";

/**
 * What is going on now, computed live from the minutes (`readPeopleWork`), never from the shift rows (`shifts`, written
 * by a job a few minutes behind): «Сегодня»'s «На смене» and «не вышел» (workboard-today.ts), the live shift's numbers.
 *
 * One read per realm: everyone's work of the last RECENT_WORK_HOURS, every page, reused for RECENT_WORK_TTL_MS by every
 * caller of the same database (every lead's «Сегодня» polled each minute is one read). The live agency's and the test
 * team's are two entries and never meet (0414, sandbox/realm.ts): a caller names its principal's realm, and cuts the
 * answer to its own pages itself. A failed read is not kept: the next caller reads again.
 */

/** A realm of the read: the live agency's people, or the test team's. */
export type WorkRealm = "live" | "test";

/** How far back the read goes: a shift going on is whole unless it began more than a day and two hours ago. */
export const RECENT_WORK_HOURS = 26;
/** How long a realm's read is reused. */
export const RECENT_WORK_TTL_MS = 30_000;

const HOUR_MS = 3_600_000;

export interface RealmCache<T> {
  /** The realm's value read at `now`, or one read less than the TTL before it (the same promise). */
  read(db: Database, realm: WorkRealm, now: Date): Promise<T>;
  /** Forget everything (tests). */
  clear(): void;
}

/**
 * A value per database and realm, read by `load` and reused for `ttlMs`. A read still on its way is shared; a read that
 * failed is dropped as it fails (only if it is still the realm's entry), so the next call reads again. The TTL holds both
 * ways: a caller whose `now` is a little before the entry's (two requests at once, the later one first here) takes the
 * entry and never rolls it back; one a TTL or more away either way reads anew. Pure but for `load`.
 */
export function realmCache<T>(ttlMs: number, load: (db: Database, realm: WorkRealm, now: Date) => Promise<T>): RealmCache<T> {
  type Entry = { at: number; value: Promise<T> };
  let entries = new WeakMap<Database, Map<WorkRealm, Entry>>();
  return {
    read(db, realm, now) {
      let byRealm = entries.get(db);
      if (byRealm === undefined) {
        byRealm = new Map();
        entries.set(db, byRealm);
      }
      const at = now.getTime();
      const known = byRealm.get(realm);
      if (known !== undefined && Math.abs(at - known.at) < ttlMs) return known.value;
      const value = load(db, realm, now);
      const entry: Entry = { at, value };
      const realms = byRealm;
      realms.set(realm, entry);
      value.catch(() => {
        if (realms.get(realm) === entry) realms.delete(realm);
      });
      return value;
    },
    clear() {
      entries = new WeakMap();
    },
  };
}

const recentWork = realmCache(RECENT_WORK_TTL_MS, (db, realm, now) => readPeopleWork(db, {
  from: new Date(now.getTime() - RECENT_WORK_HOURS * HOUR_MS), to: now, now, pages: "all", realm,
}));

/**
 * Everyone's work of the realm over the last RECENT_WORK_HOURS (every page), as of at most RECENT_WORK_TTL_MS ago. The
 * map is shared by every caller: read it, never change it.
 */
export function readRecentPeopleWork(app: Pick<AppContext, "db">, realm: WorkRealm, now: Date = new Date()): Promise<ReadonlyMap<number, PersonWork>> {
  return recentWork.read(app.db, realm, now);
}

/** Forget the cached reads (tests). */
export function clearRecentPeopleWorkCache(): void {
  recentWork.clear();
}

/** A shift going on now, as «Сегодня» names it: its own copy, never the shared read's arrays. */
export interface GoingShift {
  userId: number;
  username: string;
  startedAt: number;
  /** The last minute the read saw (≈ now). */
  endedAt: number;
  /** A break going on now is the last one. */
  pauses: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  /** Every page it worked or wrote on, by label (as a shift row keeps them, shift-rows.ts). */
  pageLabels: string[];
}

/** The shifts going on in a read: a shift (not a look-in) still going, copied out of it. Oldest first. Pure. */
export function goingShiftsOf(people: ReadonlyMap<number, PersonWork>): GoingShift[] {
  return [...people].flatMap(([userId, person]) => person.work
    .filter((one) => one.kind === "shift" && one.ongoing)
    .map((one) => ({
      userId,
      username: person.username,
      startedAt: one.startedAt,
      endedAt: one.endedAt,
      pauses: one.pauses.map((pause) => ({ from: pause.from, to: pause.to })),
      pageLabels: [...new Set([...one.pages.keys(), ...one.messages.keys()])].sort(),
    })))
    .sort((a, b) => a.startedAt - b.startedAt || a.userId - b.userId);
}
