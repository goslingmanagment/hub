import { describe, expect, it } from "vitest";

import { workboardHomePreferencesSchema } from "@agency_hub_core/contracts";
import type { PersonScheduleSlotRow, TeamFacts } from "@agency_hub_core/db";
import { absentNow, scheduleGaps, todayTeams } from "@agency_hub_core/shared";
import { membersOf, teamDocOf } from "../apps/runtime/src/services/team-rules.ts";
import { ledModelsOf } from "../apps/runtime/src/services/workboard-today.ts";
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

const membersWith = (...onShift: number[]) => [
  { personId: 1, name: "Аня", userIds: [11], pageIds: [100], onShift: onShift.includes(11) },
  { personId: 2, name: "Боря", userIds: [12], pageIds: [100], onShift: onShift.includes(12) },
];
const members = membersWith();
// Аня 10:00–18:00, Боря 18:00–02:00: the night 02:00–10:00 is nobody's.
const lines = [slot(1, 1, 10, 18), slot(2, 2, 18, 2)];

describe("absentNow", () => {
  it("names a person whose slot began a quarter of an hour ago or more and who is not on a shift, with the slot's clock", () => {
    const now = msk("2026-11-15", "18:30");
    expect(absentNow({ members, lines, now }).map((one) => [one.member.name, one.start, one.end])).toEqual([["Боря", "18:00", "02:00"]]);
    // On a shift: not absent. Ten minutes into the slot: not yet.
    expect(absentNow({ members: membersWith(12), lines, now })).toEqual([]);
    expect(absentNow({ members, lines, now: msk("2026-11-15", "18:10") })).toEqual([]);
  });
});

describe("scheduleGaps", () => {
  it("joins the uncovered half hours into ranges, cut at Moscow midnight, over the next three days", () => {
    const gaps = scheduleGaps({ members, lines, now: msk("2026-11-15", "12:00") });
    expect(gaps).toEqual([
      { day: "2026-11-16", start: "02:00", end: "10:00" },
      { day: "2026-11-17", start: "02:00", end: "10:00" },
      { day: "2026-11-18", start: "02:00", end: "10:00" },
    ]);
  });

  it("says the whole day is open when nobody has a slot", () => {
    const gaps = scheduleGaps({ members, lines: [], now: msk("2026-11-15", "23:10") });
    expect(gaps[0]).toEqual({ day: "2026-11-15", start: "23:30", end: "24:00" });
    expect(gaps[1]).toEqual({ day: "2026-11-16", start: "00:00", end: "24:00" });
  });
});

describe("the chat team: a content manager with working pages is not on it", () => {
  const facts = {
    pages: [{ pageId: 100, modelId: 1 }],
    models: [{ modelId: 1, slug: "alfa", name: "Alfa" }],
    working: [{ personId: 1, pageId: 100 }, { personId: 2, pageId: 100 }, { personId: 3, pageId: 100 }],
    roles: [],
    logins: [{ userId: 11, personId: 1, role: "chatter" }, { userId: 12, personId: 2, role: "team_lead" }, { userId: 13, personId: 3, role: "chatter" }],
    people: [
      { personId: 1, name: "Аня", role: "chatter" },
      { personId: 2, name: "Лена", role: "team_lead" },
      { personId: 3, name: "КМ", role: "content_manager" },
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

  it("names whoever the swap's hours name: the absent person before them, the covering one inside them", () => {
    // Аня 10:00–18:00; on the 16th Боря covers 14:00–18:00 on her page.
    const swapped = [...lines, line(10, 1, 14, 18, "off"), line(11, 2, 14, 18, "cover")];
    const due = (time: string) => absentNow({ members, lines: swapped, now: msk(swapDay, time) })
      .map((one) => [one.member.name, one.start, one.end]);
    expect(due("11:00")).toEqual([["Аня", "10:00", "18:00"]]);
    expect(due("15:00")).toEqual([["Боря", "14:00", "18:00"]]);
  });

  it("opens a gap of exactly the hours an absent person was taken off when nobody covers them", () => {
    const off = [...lines, line(10, 1, 14, 18, "off")];
    expect(scheduleGaps({ members, lines: off, now: msk("2026-11-15", "12:00") })).toContainEqual({ day: swapDay, start: "14:00", end: "18:00" });
    expect(scheduleGaps({ members, lines: off, now: msk("2026-11-15", "12:00") }).filter((gap) => gap.day === swapDay))
      .toEqual([{ day: swapDay, start: "02:00", end: "10:00" }, { day: swapDay, start: "14:00", end: "18:00" }]);
  });
});

describe("«Сегодня» of a lead: who is on a shift now, who is due and is not", () => {
  const lead = (id: number, personId: number, modelId: number) => ({ id, personId, modelId, kind: "lead" as const, grantedByUserId: null, grantedAt: new Date("2026-11-01T00:00:00Z") });
  const facts: TeamFacts = {
    pages: [{ pageId: 100, modelId: 1, label: "alfa-1" }, { pageId: 200, modelId: 2, label: "beta-1" }],
    models: [
      { modelId: 1, slug: "alfa", name: "Alfa" },
      { modelId: 2, slug: "beta", name: "Beta" },
    ],
    working: [{ personId: 1, pageId: 100 }, { personId: 2, pageId: 100 }, { personId: 3, pageId: 200 }],
    // Person 2 leads Alfa, person 3 leads Beta.
    roles: [lead(1, 2, 1), lead(2, 3, 2)],
    logins: [{ userId: 11, personId: 1, role: "chatter" }, { userId: 12, personId: 2, role: "team_lead" }, { userId: 13, personId: 3, role: "team_lead" }],
    people: [
      { personId: 1, name: "Чаттер 1", role: "chatter" },
      { personId: 2, name: "Лид 1", role: "team_lead" },
      { personId: 3, name: "Лид 2", role: "team_lead" },
    ],
  };
  // Чаттер 1 10:00–18:00, Лид 1 14:00–22:00: at 15:30 both are due.
  const standing = [slot(11, 1, 10, 18), slot(12, 2, 14, 22)];
  const now = msk("2026-11-15", "15:30");
  const going = (userId: number, name: string, pageLabels: string[]) => ({
    userId, name, startedAt: msk("2026-11-15", "11:58"), endedAt: now - 60_000, pauses: [{ from: msk("2026-11-15", "13:00"), to: msk("2026-11-15", "13:20") }], pageLabels,
  });
  const teams = (led: number[], shifts: ReturnType<typeof going>[]) => todayTeams(facts.models.filter((model) => led.includes(model.modelId)).map((model) => ({
    modelId: model.modelId,
    team: teamDocOf(facts, model, { standing, swaps: [], going: new Set(shifts.map((shift) => shift.userId)), now: new Date(now) }),
  })), shifts, now);

  it("a lead leads their own teams alone; the owner every team; a chatter none", () => {
    expect(ledModelsOf(facts, { owner: false, personId: 2 })).toEqual([1]);
    expect(ledModelsOf(facts, { owner: false, personId: 3 })).toEqual([2]);
    expect(ledModelsOf(facts, { owner: false, personId: 1 })).toEqual([]);
    expect(ledModelsOf(facts, { owner: true, personId: null }).sort()).toEqual([1, 2]);
  });

  it("names who is on a shift now on the team's pages only, with those pages, and never another team's people", () => {
    const [alfa, ...rest] = teams([1], [going(11, "Чаттер 1", ["alfa-1", "beta-1"]), going(13, "Лид 2", ["beta-1"])]);
    expect(rest).toEqual([]);
    expect(alfa!.name).toBe("Alfa");
    expect(alfa!.onShift).toEqual([{
      userId: 11, name: "Чаттер 1", startedAt: "2026-11-15T08:58:00.000Z", endedAt: new Date(now - 60_000).toISOString(),
      pauses: [{ from: "2026-11-15T10:00:00.000Z", to: "2026-11-15T10:20:00.000Z" }], pages: ["alfa-1"],
    }]);
  });

  it("a person on a shift now is never «не вышел», on any page; a person due and on no shift is", () => {
    const [onAlfa] = teams([1], [going(11, "Чаттер 1", ["alfa-1"])]);
    expect(onAlfa!.absent.map((one) => one.name)).toEqual(["Лид 1"]);
    // On a shift of another team's page: still at work, not «не вышел» here (and not on Alfa's «На смене»).
    const [elsewhere] = teams([1], [going(11, "Чаттер 1", ["beta-1"])]);
    expect(elsewhere!.onShift).toEqual([]);
    expect(elsewhere!.absent.map((one) => one.name)).toEqual(["Лид 1"]);
    // Nobody on a shift: both due are named.
    const [nobody] = teams([1], []);
    expect(nobody!.absent.map((one) => one.name).sort()).toEqual(["Лид 1", "Чаттер 1"]);
  });
});
