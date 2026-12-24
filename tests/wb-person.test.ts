import { describe, expect, it } from "vitest";

import type { PersonRow, PersonScheduleSlotRow, TeamFacts } from "@agency_hub_core/db";
import { teamPeopleBuilder, wbBuild, wbCanonicalJson, WbRowSet, type WbPersonDoc, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { EMPTY_FACTS } from "../apps/runtime/src/services/people/start-rules.ts";
import { teamRolesOf, teamsOfPerson } from "../apps/runtime/src/services/team-rules.ts";
import { personDocAt, personDueAt, type PersonFacts } from "../apps/runtime/src/workboard/kinds/person.ts";

// What a person's row says changes by time alone: a schedule's day, a newcomer stuck for two days, an extension's sign-in
// that ends. The row names the moment itself; one named too late is a screen that is wrong until something else happens.

const MINUTE = 60_000;
const at = (text: string) => new Date(`${text}+03:00`);

const person: PersonRow = {
  id: 1, code: "nina", displayName: "Nina", kind: "human", role: "chatter", state: "invited", leftOn: null,
  telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner",
  createdAt: at("2026-12-01T10:00:00"), updatedAt: at("2026-12-01T10:00:00"),
};
const slot = (id: number, pageId: number | null, validFrom: string | null, validTo: string | null): PersonScheduleSlotRow => ({
  id, personId: 1, pageId, pageLabel: pageId === null ? null : "mia-1", startMinute: 600, endMinute: 1080, weekdays: null, validFrom, validTo, kind: null, questionId: null,
});
const device = (label: string, createdAt: string, expiresAt: string) => ({ userId: 7, label, createdAt: at(createdAt), expiresAt: at(expiresAt), revokedAt: null });
const facts: PersonFacts = {
  person,
  logins: [{ personId: 1, userId: 7, username: "nina", role: "chatter", hasPassword: true, disabledAt: null, deletedAt: null }],
  pages: [],
  slots: [slot(1, null, null, "2026-12-10"), slot(2, null, "2026-12-11", null), slot(3, 5, "2026-12-01", "2026-12-10")],
  start: {
    ...EMPTY_FACTS,
    logins: [{ personId: 1, userId: 7, username: "nina", role: "chatter", hasPassword: true, disabledAt: null, deletedAt: null }],
    // Of two sign-ins the newest living one is shown: at 13:07:20 it is the older one's turn, at 18:40:05 nobody's.
    devices: [device("Firefox", "2026-12-08T09:00:00", "2026-12-10T18:40:05"), device("Chrome", "2026-12-08T20:31:10", "2026-12-10T13:07:20")],
    pages: [{ userId: 7, pageId: 5, label: "mia-1", platform: "fansly", modelName: "Mia", assignedAt: at("2026-12-08T20:31:15") }],
  },
  submitsShift: false,
  hasShifts: false,
  teams: { models: [], records: [] },
};

describe("a person's row", () => {
  it("is right at every minute of a day, computed only when it said it would change", () => {
    let row = { doc: wbCanonicalJson(personDocAt(facts, at("2026-12-10T07:03:30"))), dueAt: personDueAt(facts, at("2026-12-10T07:03:30")) };
    const turns: string[] = [];
    for (let ms = at("2026-12-10T07:03:30").getTime(); ms <= at("2026-12-11T07:03:30").getTime(); ms += MINUTE) {
      const now = new Date(ms);
      expect(row.dueAt.getTime() - ms).toBeLessThanOrEqual(15 * MINUTE);
      const doc = wbCanonicalJson(personDocAt(facts, now));
      if (row.dueAt.getTime() <= ms) {
        if (doc !== row.doc) turns.push(new Date(row.dueAt.getTime() + 3 * 60 * MINUTE).toISOString().slice(5, 19));
        row = { doc, dueAt: personDueAt(facts, now) };
      }
      expect(doc, now.toISOString()).toBe(row.doc);
    }
    // The other sign-in, stuck for 48 hours, none, and the Moscow midnight of the schedule.
    expect(turns).toEqual(["12-10T13:07:20", "12-10T18:40:05", "12-10T20:31:15", "12-11T00:00:00"]);
  });

  it("stands in the database's order of names, whatever the alphabet and the signs", () => {
    const names = ["Анна Новая", "Vera", "анна", "Ann-Marie", "Анна-Мария", "ann", "Ann Mary", "Ёлка", "Елка", "Boris"];
    const rows = names.map((displayName, id): WireRow<"person"> => ({
      k: "person", i: String(id + 1), r: 1, x: { displayName, code: `p${id}`, logins: [], workingPages: [], pageSchedules: [] } as unknown as WbPersonDoc,
    }));
    const set = new WbRowSet();
    set.load([{ kind: "person" }], rows);
    const built = wbBuild(teamPeopleBuilder, set, {}, { owner: true, ledPages: new Set() } as unknown as WbViewer, at("2026-12-10T12:00:00"));
    // As `order by display_name` gives them under en_US.utf8 (PostgreSQL 16).
    expect(built.ok && built.value.people.map((one) => one.displayName))
      .toEqual(["ann", "Ann-Marie", "Ann Mary", "Boris", "Vera", "анна", "Анна-Мария", "Анна Новая", "Елка", "Ёлка"]);
  });
});

describe("the records of a team", () => {
  const roles = [{ id: 1, personId: 2, modelId: 10, kind: "lead" as const, grantedByUserId: 900, grantedAt: at("2026-12-01T00:00:00") }];
  const team = (signedIn: boolean): TeamFacts => ({
    pages: [{ pageId: 5, modelId: 10 }, { pageId: 6, modelId: 11 }],
    models: [{ modelId: 10, slug: "mia", name: "Mia" }, { modelId: 11, slug: "ada", name: "Ada" }],
    working: [{ personId: 1, pageId: 5 }, { personId: 2, pageId: 5 }, { personId: 3, pageId: 6 }],
    roles,
    logins: [{ userId: 7, personId: 1, signedIn: true }, { userId: 8, personId: 2, signedIn }],
    people: [{ personId: 1, name: "Nina", role: "chatter" }, { personId: 2, name: "Lena", role: "team_lead" }, { personId: 3, name: "Bob", role: "chatter" }],
  });
  const codes = new Map([[1, "nina"], [2, "lena"], [3, "bob"]]);

  it("are of the reader's models, and one who has never signed in leads nobody", () => {
    const read = (personId: number, signedIn = true) => teamRolesOf(team(signedIn), teamsOfPerson(team(signedIn), personId), false, codes);
    expect(read(1)).toMatchObject({ models: [{ slug: "mia", canGrant: false, leadName: "Lena" }], records: [{ personCode: "lena", grantedByName: null }] });
    expect(read(2)).toMatchObject({ models: [{ slug: "mia", canGrant: true, canGrantLead: false }] });
    expect(read(3)).toMatchObject({ models: [{ slug: "ada", leadName: null }], records: [] });
    expect(read(1, false).models[0]!.leadName).toBeNull();
  });
});
