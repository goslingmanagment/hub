import { describe, expect, it } from "vitest";

import { workboardHomePreferencesSchema } from "@agency_hub_core/contracts";
import type { Database, PersonScheduleSlotRow, TeamFacts } from "@agency_hub_core/db";
import type { ComputedWork, PersonWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { RECENT_WORK_TTL_MS, goingShiftsOf, realmCache, type GoingShift } from "../apps/runtime/src/services/recent-work.ts";
import { ruleSlotsOf } from "../apps/runtime/src/services/sale-homes.ts";
import { absentNow, ledModelsOf, membersOf, scheduleGaps, todayTeamsOf, type TodayTeamMember } from "../apps/runtime/src/services/workboard-today.ts";
import { teamsOf } from "../apps/workboard/src/screens/shifts/scheduleTeams.ts";
import { legacyHome } from "../apps/workboard/src/screens/today/legacyHome.ts";

describe("personal home preferences", () => {
  const saved = { selected: ["reply", "pace", "hour", "orders"], showGoal: false, showRecords: true, showQuality: false };
  it("keeps the metric order, hidden sections and exact goal, never a browser-wide flag by itself", () => {
    for (const goal of [{ metric: "sales", amount: 1234560 }, { metric: "ppv", amount: 57.23 }, { metric: "pace", amount: 7.1 }]) {
      const raw = JSON.stringify({ ...saved, goal, obsolete: "do not upload" });
      expect(legacyHome(raw, true)).toEqual({ ...saved, salesCollapsed: true, goal });
    }
    expect(legacyHome(null, true)).toBeUndefined();
    expect(legacyHome("{", false)).toBeUndefined();
    expect(legacyHome(JSON.stringify({ ...saved, selected: ["pace", "pace", "hour", "avg"] }), false)).toBeUndefined();
  });
  it("rejects amounts the editor cannot represent without losing the rest of the old layout", () => {
    const preferences = { ...saved, salesCollapsed: false };
    for (const goal of [{ metric: "ppv", amount: 101 }, { metric: "pace", amount: -1 }, { metric: "sales", amount: 50001 }]) {
      expect(workboardHomePreferencesSchema.safeParse({ ...preferences, goal }).success).toBe(false);
      expect(legacyHome(JSON.stringify({ ...saved, goal }), false)).toEqual(preferences);
    }
  });
});

// Workboard «Сегодня» of a team lead: whom the schedule names now and who is not on a shift, and the hours of the
// next three days no slot covers. The slots are read as the «whose sale» rule reads them (`slotRuns`).

const msk = (day: string, time: string) => Date.parse(`${day}T${time}:00+03:00`);

function slot(id: number, personId: number, start: number, end: number, pageId: number | null = null): PersonScheduleSlotRow {
  return { id, personId, pageId, pageLabel: null, startMinute: start * 60, endMinute: end * 60, weekdays: null, validFrom: "2026-11-01", validTo: null, kind: null, questionId: null };
}

const members: TodayTeamMember[] = [
  { personId: 1, name: "Аня", userIds: [11], pageIds: [100] },
  { personId: 2, name: "Боря", userIds: [12], pageIds: [100] },
];
// Аня 10:00–18:00, Боря 18:00–02:00: the night 02:00–10:00 is nobody's.
const rows = [slot(1, 1, 10, 18), slot(2, 2, 18, 2)];
const slots = ruleSlotsOf({ slots: rows, logins: [{ personId: 1, userId: 11 }, { personId: 2, userId: 12 }], from: new Date(msk("2026-11-14", "00:00")), to: new Date(msk("2026-11-20", "00:00")) });

describe("absentNow", () => {
  it("names a person whose slot began a quarter of an hour ago or more and who is not on a shift, with the slot's clock", () => {
    const now = msk("2026-11-15", "18:30");
    expect(absentNow({ members, slots, rows, going: new Set(), now }).map((one) => [one.member.name, one.start, one.end])).toEqual([["Боря", "18:00", "02:00"]]);
    // On a shift: not absent. Ten minutes into the slot: not yet.
    expect(absentNow({ members, slots, rows, going: new Set([12]), now })).toEqual([]);
    expect(absentNow({ members, slots, rows, going: new Set(), now: msk("2026-11-15", "18:10") })).toEqual([]);
  });
});

describe("scheduleGaps", () => {
  it("joins the uncovered half hours into ranges, cut at Moscow midnight, over the next three days", () => {
    const gaps = scheduleGaps({ members, slots, now: msk("2026-11-15", "12:00") });
    expect(gaps).toEqual([
      { day: "2026-11-16", start: "02:00", end: "10:00" },
      { day: "2026-11-17", start: "02:00", end: "10:00" },
      { day: "2026-11-18", start: "02:00", end: "10:00" },
    ]);
  });

  it("says the whole day is open when nobody has a slot", () => {
    const gaps = scheduleGaps({ members, slots: [], now: msk("2026-11-15", "23:10") });
    expect(gaps[0]).toEqual({ day: "2026-11-15", start: "23:30", end: "24:00" });
    expect(gaps[1]).toEqual({ day: "2026-11-16", start: "00:00", end: "24:00" });
  });
});

describe("the chat team: a content manager with working pages is not on it", () => {
  const facts = {
    pages: [{ pageId: 100, modelId: 1, test: false }],
    models: [{ modelId: 1, slug: "alfa", name: "Alfa", test: false }],
    working: [{ personId: 1, pageId: 100 }, { personId: 2, pageId: 100 }, { personId: 3, pageId: 100 }],
    roles: [],
    logins: [{ userId: 11, personId: 1, role: "chatter" }, { userId: 12, personId: 2, role: "team_lead" }, { userId: 13, personId: 3, role: "chatter" }],
    people: [
      { personId: 1, name: "Аня", test: false, role: "chatter" },
      { personId: 2, name: "Лена", test: false, role: "team_lead" },
      { personId: 3, name: "КМ", test: false, role: "content_manager" },
    ],
  };

  it("«Сегодня»'s schedule (who is due, the gaps) reads the chat team alone", () => {
    expect(membersOf(facts as never, 1).map((member) => member.name).sort()).toEqual(["Аня", "Лена"]);
  });

  it("«График» lists the chat team alone", () => {
    const person = (code: string, role: string) => ({
      id: code.length, code, displayName: code, kind: "human", role, state: "working", leftOn: null,
      telegram: { userId: null, handle: null, reportTag: null }, logins: [], agentKeys: [],
      workingPages: [{ pageLabel: "alfa-1", platform: "fansly", modelSlug: "alfa", modelName: "Alfa" }],
      schedule: null, pageSchedules: [], rights: [], onboarding: [], note: null, importNotes: [], origin: "owner", openProposals: 0,
    });
    const teams = teamsOf([person("anya", "chatter"), person("lena", "team_lead"), person("km", "content_manager")] as never);
    expect(teams.flatMap((team) => team.people.map((one) => one.person.code)).sort()).toEqual(["anya", "lena"]);
  });
});

describe("«Сегодня» with a swap for part of a slot", () => {
  const swapDay = "2026-11-16";
  const line = (id: number, personId: number, start: number, end: number, kind: "cover" | "off"): PersonScheduleSlotRow => ({
    id, personId, pageId: 100, pageLabel: null, startMinute: start * 60, endMinute: end * 60, weekdays: null,
    validFrom: swapDay, validTo: swapDay, kind, questionId: 7,
  });
  const logins = [{ personId: 1, userId: 11 }, { personId: 2, userId: 12 }];
  const window = { from: new Date(msk("2026-11-14", "00:00")), to: new Date(msk("2026-11-20", "00:00")) };

  it("names whoever the swap's hours name: the absent person before them, the covering one inside them", () => {
    // Аня 10:00–18:00; on the 16th Боря covers 14:00–18:00 on her page.
    const swapRows = [...rows, line(10, 1, 14, 18, "off"), line(11, 2, 14, 18, "cover")];
    const swapSlots = ruleSlotsOf({ slots: swapRows, logins, ...window });
    const due = (time: string) => absentNow({ members, slots: swapSlots, rows: swapRows, going: new Set(), now: msk(swapDay, time) })
      .map((one) => [one.member.name, one.start, one.end]);
    expect(due("11:00")).toEqual([["Аня", "10:00", "18:00"]]);
    expect(due("15:00")).toEqual([["Боря", "14:00", "18:00"]]);
  });

  it("opens a gap of exactly the hours an absent person was taken off when nobody covers them", () => {
    const offRows = [...rows, line(10, 1, 14, 18, "off")];
    const offSlots = ruleSlotsOf({ slots: offRows, logins, ...window });
    expect(scheduleGaps({ members, slots: offSlots, now: msk("2026-11-15", "12:00") })).toContainEqual({ day: swapDay, start: "14:00", end: "18:00" });
    expect(scheduleGaps({ members, slots: offSlots, now: msk("2026-11-15", "12:00") }).filter((gap) => gap.day === swapDay))
      .toEqual([{ day: swapDay, start: "02:00", end: "10:00" }, { day: swapDay, start: "14:00", end: "18:00" }]);
  });
});

// «Сегодня»'s «На смене» and «не вышел» are computed live from the minutes (recent-work.ts), one read per realm reused
// for 30 seconds, and cut to the teams the reader leads.

function work(kind: ComputedWork["kind"], startedAt: number, endedAt: number, ongoing: boolean, pages: Record<string, number>): ComputedWork {
  return {
    kind, startedAt, endedAt, ongoing, workedMinutes: Math.round((endedAt - startedAt) / 60_000), pauses: [], lastInputAt: endedAt, lastBeatAt: endedAt,
    pages: new Map(Object.entries(pages)), messages: new Map(Object.entries(pages)), salesSince: new Map(),
  };
}

describe("goingShiftsOf", () => {
  it("takes the shifts going on alone: never a closed shift, never a look-in going on", () => {
    const now = msk("2026-11-15", "15:30");
    const people = new Map<number, PersonWork>([
      [11, { username: "c1", pageIds: new Map(), work: [
        work("shift", msk("2026-11-14", "10:00"), msk("2026-11-14", "18:00"), false, { "alfa-1": 300 }),
        work("shift", msk("2026-11-15", "12:00"), now, true, { "beta-1": 20, "alfa-1": 150 }),
      ] }],
      [12, { username: "c2", pageIds: new Map(), work: [work("visit", msk("2026-11-15", "15:00"), now, true, { "alfa-1": 30 })] }],
      [13, { username: "c3", pageIds: new Map(), work: [work("shift", msk("2026-11-15", "09:00"), msk("2026-11-15", "13:00"), false, { "beta-1": 200 })] }],
    ]);
    expect(goingShiftsOf(people)).toEqual([{
      userId: 11, username: "c1", startedAt: msk("2026-11-15", "12:00"), endedAt: now, pauses: [], pageLabels: ["alfa-1", "beta-1"],
    }]);
  });
});

describe("a shift going on, out of the shared read", () => {
  it("is a copy: changing its breaks changes neither the read nor what the next caller is given", async () => {
    const now = msk("2026-11-15", "15:30");
    const pause = { from: msk("2026-11-15", "13:00"), to: msk("2026-11-15", "13:20") };
    const going = { ...work("shift", msk("2026-11-15", "12:00"), now, true, { "alfa-1": 150 }), pauses: [pause] };
    const cache = realmCache(RECENT_WORK_TTL_MS, async () => new Map<number, PersonWork>([[11, { username: "c1", pageIds: new Map(), work: [going] }]]));
    const db = {} as Database;

    const [first] = goingShiftsOf(await cache.read(db, "live", new Date(now)));
    (first!.pauses as Array<{ from: number; to: number }>)[0]!.to = now;
    (first!.pauses as Array<{ from: number; to: number }>).push({ from: now, to: now });

    expect(going.pauses).toEqual([{ from: msk("2026-11-15", "13:00"), to: msk("2026-11-15", "13:20") }]);
    const [again] = goingShiftsOf(await cache.read(db, "live", new Date(now + 1)));
    expect(again!.pauses).toEqual([{ from: msk("2026-11-15", "13:00"), to: msk("2026-11-15", "13:20") }]);
  });
});

describe("«Сегодня» of a lead: who is on a shift now, who is due and is not", () => {
  const lead = (id: number, personId: number, modelId: number) => ({ id, personId, modelId, kind: "lead" as const, grantedByUserId: null, grantedAt: new Date("2026-11-01T00:00:00Z") });
  const facts: TeamFacts = {
    pages: [{ pageId: 100, modelId: 1, test: false }, { pageId: 200, modelId: 2, test: false }, { pageId: 900, modelId: 9, test: true }],
    models: [
      { modelId: 1, slug: "alfa", name: "Alfa", test: false },
      { modelId: 2, slug: "beta", name: "Beta", test: false },
      { modelId: 9, slug: "t-gamma", name: "Gamma", test: true },
    ],
    working: [{ personId: 1, pageId: 100 }, { personId: 2, pageId: 100 }, { personId: 3, pageId: 200 }, { personId: 9, pageId: 900 }],
    // Person 2 leads Alfa (and holds a stray record on the test model), person 3 leads Beta.
    roles: [lead(1, 2, 1), lead(2, 3, 2), lead(3, 2, 9)],
    logins: [{ userId: 11, personId: 1, role: "chatter" }, { userId: 12, personId: 2, role: "team_lead" }, { userId: 13, personId: 3, role: "team_lead" }, { userId: 19, personId: 9, role: "chatter" }],
    people: [
      { personId: 1, name: "Чаттер 1", test: false, role: "chatter" },
      { personId: 2, name: "Лид 1", test: false, role: "team_lead" },
      { personId: 3, name: "Лид 2", test: false, role: "team_lead" },
      { personId: 9, name: "Тест", test: true, role: "chatter" },
    ],
  };
  const labels = new Map([[100, "alfa-1"], [200, "beta-1"], [900, "t-gamma-1"]]);
  const labelsOfIds = (pageIds: readonly number[]) => new Set(pageIds.map((id) => labels.get(id)!));
  // Чаттер 1 10:00–18:00, Лид 1 14:00–22:00: at 15:30 both are due.
  const standing = [slot(11, 1, 10, 18), slot(12, 2, 14, 22)];
  const daySlots = ruleSlotsOf({ slots: standing, logins: [{ personId: 1, userId: 11 }, { personId: 2, userId: 12 }], from: new Date(msk("2026-11-14", "00:00")), to: new Date(msk("2026-11-20", "00:00")) });
  const now = msk("2026-11-15", "15:30");
  const going = (userId: number, username: string, pageLabels: string[]): GoingShift => ({
    userId, username, startedAt: msk("2026-11-15", "11:58"), endedAt: now - 60_000, pauses: [{ from: msk("2026-11-15", "13:00"), to: msk("2026-11-15", "13:20") }], pageLabels,
  });
  const teams = (led: number[], shifts: GoingShift[]) => todayTeamsOf({ facts, led, going: shifts, slots: daySlots, scheduled: standing, standing, labelsOfIds, now });

  it("a lead leads their own teams of their realm alone; the owner every team of his realm; a chatter none", () => {
    expect(ledModelsOf(facts, { owner: false, test: false, personId: 2 })).toEqual([1]);
    expect(ledModelsOf(facts, { owner: false, test: false, personId: 3 })).toEqual([2]);
    expect(ledModelsOf(facts, { owner: false, test: false, personId: 1 })).toEqual([]);
    expect(ledModelsOf(facts, { owner: true, test: false, personId: null }).sort()).toEqual([1, 2]);
    expect(ledModelsOf(facts, { owner: true, test: true, personId: null })).toEqual([9]);
  });

  it("names who is on a shift now on the team's pages only, with those pages, and never another team's people", () => {
    const [alfa, ...rest] = teams([1], [going(11, "c1", ["alfa-1", "beta-1"]), going(13, "c3", ["beta-1"])]);
    expect(rest).toEqual([]);
    expect(alfa!.name).toBe("Alfa");
    expect(alfa!.onShift).toEqual([{
      userId: 11, name: "Чаттер 1", startedAt: "2026-11-15T08:58:00.000Z", endedAt: new Date(now - 60_000).toISOString(),
      pauses: [{ from: "2026-11-15T10:00:00.000Z", to: "2026-11-15T10:20:00.000Z" }], pages: ["alfa-1"],
    }]);
  });

  it("a person on a shift now is never «не вышел», on any page; a person due and on no shift is", () => {
    const [onAlfa] = teams([1], [going(11, "c1", ["alfa-1"])]);
    expect(onAlfa!.absent.map((one) => one.name)).toEqual(["Лид 1"]);
    // On a shift of another team's page: still at work, not «не вышел» here (and not on Alfa's «На смене»).
    const [elsewhere] = teams([1], [going(11, "c1", ["beta-1"])]);
    expect(elsewhere!.onShift).toEqual([]);
    expect(elsewhere!.absent.map((one) => one.name)).toEqual(["Лид 1"]);
    // Nobody on a shift: both due are named.
    const [nobody] = teams([1], []);
    expect(nobody!.absent.map((one) => one.name).sort()).toEqual(["Лид 1", "Чаттер 1"]);
  });
});

describe("the realm's recent work: one read per realm for 30 seconds", () => {
  const t0 = msk("2026-11-15", "15:30");
  const at = (ms: number) => new Date(t0 + ms);

  it("reuses a realm's read within the TTL and reads again after it", async () => {
    const db = {} as Database;
    const loads: Array<[string, number]> = [];
    const cache = realmCache(RECENT_WORK_TTL_MS, async (_db, realm, now) => {
      loads.push([realm, now.getTime() - t0]);
      return `${realm}@${now.getTime() - t0}`;
    });
    expect(await cache.read(db, "live", at(0))).toBe("live@0");
    expect(await cache.read(db, "live", at(RECENT_WORK_TTL_MS - 1))).toBe("live@0");
    expect(await cache.read(db, "live", at(RECENT_WORK_TTL_MS))).toBe(`live@${RECENT_WORK_TTL_MS}`);
    expect(loads).toEqual([["live", 0], ["live", RECENT_WORK_TTL_MS]]);
    cache.clear();
    expect(await cache.read(db, "live", at(RECENT_WORK_TTL_MS + 1))).toBe(`live@${RECENT_WORK_TTL_MS + 1}`);
  });

  it("gives a caller a little behind the read (two at once, the later one first) the read, and never rolls it back", async () => {
    const db = {} as Database;
    const loads: number[] = [];
    const cache = realmCache(RECENT_WORK_TTL_MS, async (_db, realm, now) => {
      loads.push(now.getTime() - t0);
      return `${realm}@${now.getTime() - t0}`;
    });
    const later = at(RECENT_WORK_TTL_MS);
    expect(await cache.read(db, "live", later)).toBe(`live@${RECENT_WORK_TTL_MS}`);
    // A request begun 50 ms earlier comes after it: the same read.
    expect(await cache.read(db, "live", at(RECENT_WORK_TTL_MS - 50))).toBe(`live@${RECENT_WORK_TTL_MS}`);
    // The read keeps its own moment: a TTL less a millisecond after it is still it.
    expect(await cache.read(db, "live", at(2 * RECENT_WORK_TTL_MS - 1))).toBe(`live@${RECENT_WORK_TTL_MS}`);
    expect(loads).toEqual([RECENT_WORK_TTL_MS]);
    // A TTL or more back reads anew, as a TTL or more on does.
    expect(await cache.read(db, "live", at(0))).toBe("live@0");
    expect(loads).toEqual([RECENT_WORK_TTL_MS, 0]);
  });

  it("never gives one realm the other's read, nor one database another's", async () => {
    const live = {} as Database;
    const other = {} as Database;
    const cache = realmCache(RECENT_WORK_TTL_MS, async (db, realm) => `${db === live ? "db1" : "db2"}:${realm}`);
    expect(await cache.read(live, "live", at(0))).toBe("db1:live");
    expect(await cache.read(live, "test", at(1))).toBe("db1:test");
    expect(await cache.read(live, "live", at(2))).toBe("db1:live");
    expect(await cache.read(other, "live", at(3))).toBe("db2:live");
    expect(await cache.read(live, "test", at(4))).toBe("db1:test");
  });

  it("shares a read on its way, drops a failed one at once, and a late failure never drops the read after it", async () => {
    const db = {} as Database;
    const pending: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = [];
    const cache = realmCache(RECENT_WORK_TTL_MS, () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })));

    const first = cache.read(db, "live", at(0));
    expect(cache.read(db, "live", at(10))).toBe(first);
    expect(pending).toHaveLength(1);
    pending[0]!.reject(new Error("db down"));
    await expect(first).rejects.toThrow("db down");
    // Within the TTL, yet the failure is not kept: a new read.
    const second = cache.read(db, "live", at(20));
    expect(second).not.toBe(first);
    expect(pending).toHaveLength(2);
    pending[1]!.resolve("fresh");
    expect(await second).toBe("fresh");

    // A read that expired and fails late does not drop the newer one.
    const old = cache.read(db, "test", at(0));
    const newer = cache.read(db, "test", at(RECENT_WORK_TTL_MS));
    expect(pending).toHaveLength(4);
    pending[3]!.resolve("newer");
    pending[2]!.reject(new Error("late"));
    await expect(old).rejects.toThrow("late");
    expect(await newer).toBe("newer");
    expect(await cache.read(db, "test", at(RECENT_WORK_TTL_MS + 1))).toBe("newer");
    expect(pending).toHaveLength(4);
  });
});
