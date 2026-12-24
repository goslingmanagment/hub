import {
  listPeopleWithShiftRows, listPersonCodes, listPersonLoginStates, listPersonLoginsSeen, listPersonRightRows, listPersonRows, listPersonScheduleSlotRows,
  listPersonWorkingPageRows, loadTeamFacts, type PersonLoginStateRow, type PersonRow, type PersonScheduleSlotRow,
  type PersonWorkingPageRow, type TeamFacts, type WbMark,
} from "@agency_hub_core/db";
import { probeDue, toBusinessDate, type WbPersonDoc, type WbPersonNewcomer, type WbPersonOwn } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { loginState, slotView, slotsNow } from "../../services/people/person-rules.ts";
import {
  EMPTY_FACTS, FIRST_WEEK_MS, inFirstWeek, loadStartFacts, personStart, personStartTurns, startOnPages, type StartFacts,
} from "../../services/people/start-rules.ts";
import { colleaguesOf, teamRolesOf, teamsOfPerson } from "../../services/team-rules.ts";
import type { WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";

/** The whole row: every login's name, and everybody's `own`. `forViewer` gives them to whom they belong. */
export type PersonDoc = Omit<WbPersonDoc, "newcomer"> & {
  own: WbPersonOwn;
  /** The first week whole, with the pages it is cut by. */
  newcomer?: Pick<WbPersonNewcomer, "start"> & { worksOn: number[]; pages: { pageId: number; label: string }[]; firstActive: { pageId: number; at: string } | null };
};
/** Login → the beginning of the quarter of an hour it was last used in. */
export interface PersonOwnerDoc { seen: Record<string, string> }

/** A use of a login moves with every request: the rows learn of it four times an hour, all of them at once. */
const SEEN_STEP_MS = 15 * 60_000;
const stepOf = (at: Date) => Math.floor(at.getTime() / SEEN_STEP_MS) * SEEN_STEP_MS;

/**
 * Everyone of the registry, those who left too. A row says who a person is to their team; `own` is what they alone read of
 * themselves («Начало», the records of their teams), `newcomer` what whoever leads them reads of their first week. Of money, contacts, keys and the owner's notes there is nothing: Hub
 * «Люди» shows them, and reads the registry itself.
 *
 * Who is in whose team, who leads it and what each is called stands in many rows, and there are a few dozen of them: what
 * changes that computes them all.
 */
export const personKind: WbKind<PersonDoc, PersonOwnerDoc | null> = {
  kind: "person",
  lane: "work",
  stage: 2,
  schema: 2,
  inputs: [
    ...["people", "person_logins", "person_working_pages", "team_roles", "users", "pages", "models"]
      .map((table): WbTableInput => ({ table, keysOf: (_marks, db) => everyone(db) })),
    ...["person_schedule_slots", "person_schedule_leaves", "person_rights", "person_payout_details"]
      .map((table): WbTableInput => ({ table, keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) })),
    ...["account_links", "user_page_assignments", "device_tokens"]
      .map((table): WbTableInput => ({ table, keysOf: ofLogins })),
    { table: "chatter_activity_minutes", coalesceMs: 20_000, keysOf: ofFirstMinutes },
    { table: "shifts", keysOf: ofFirstShifts },
    { view: "wb_v_login_seen", feeds: ["ownerDoc.seen"] },
  ],
  allKeys: (db) => everyone(db),
  async compute(db, keys, now) {
    const ids = keys.map(Number);
    const people = await listPersonRows(db, ids);
    const teams = await loadTeamFacts(db);
    const codes = await listPersonCodes(db, teams.people.map((person) => person.personId));
    const starts = await loadStartFacts(db, people);
    const logins = byPerson(await listPersonLoginStates(db, ids));
    const pages = byPerson(await listPersonWorkingPageRows(db, ids));
    const slots = byPerson(await listPersonScheduleSlotRows(db, ids));
    const rights = byPerson(await listPersonRightRows(db, ids));
    const worked = await listPeopleWithShiftRows(db, ids);
    const seen = new Map((await listPersonLoginsSeen(db, ids)).map((login) => [login.userId, login.seenAt]));
    const readers = readersOf(teams);

    return people.map((person) => {
      const { id } = person;
      const own = logins.get(id) ?? [];
      const facts: PersonFacts = {
        person, logins: own, pages: pages.get(id) ?? [], slots: slots.get(id) ?? [], start: starts.get(id) ?? EMPTY_FACTS,
        submitsShift: (rights.get(id) ?? []).some((right) => right.right === "submits_shift"),
        hasShifts: worked.has(id),
        teams: teamRolesOf(teams, teamsOfPerson(teams, id), false, codes),
      };
      return {
        key: String(id), pageId: null, userId: null, day: null,
        doc: personDocAt(facts, now),
        ownerDoc: {
          seen: Object.fromEntries(own.flatMap(({ userId }) => {
            const at = seen.get(userId);
            return at === undefined ? [] : [[String(userId), new Date(stepOf(at)).toISOString()]];
          })),
        },
        audience: { owner: true, persons: [id, ...readers.get(id) ?? []] },
        dueAt: personDueAt(facts, now),
      };
    });
  },
  forViewer({ key, doc: { own, newcomer, ...doc }, ownerDoc }, viewer) {
    const self = viewer.personId === Number(key);
    const named = self || viewer.owner || viewer.ledPages.size > 0;
    const leads = viewer.owner || newcomer?.worksOn.some((page) => viewer.ledPages.has(page)) === true;
    const wire: WbPersonDoc = {
      ...doc,
      logins: doc.logins.map((login) => {
        const seenAt = ownerDoc?.seen[String(login.userId)];
        return { ...login, username: named ? login.username : "", ...(seenAt === undefined ? {} : { seenAt }) };
      }),
      ...(self ? { own } : {}),
      ...(newcomer !== undefined && leads ? { newcomer: newcomerSeen(newcomer, viewer.pages) } : {}),
    };
    return wire;
  },
};

function newcomerSeen({ start, pages, firstActive }: NonNullable<PersonDoc["newcomer"]>, seen: ReadonlySet<number> | null): WbPersonNewcomer {
  const elsewhere = firstActive !== null && seen !== null && !seen.has(firstActive.pageId);
  return {
    start: startOnPages(start, { pages, firstActive }, seen),
    firstActiveAt: elsewhere ? null : firstActive?.at ?? null,
    ...(elsewhere ? { elsewhere } : {}),
  };
}

/** What a row is made of, the moment aside. */
export interface PersonFacts {
  person: PersonRow;
  logins: PersonLoginStateRow[];
  pages: PersonWorkingPageRow[];
  slots: PersonScheduleSlotRow[];
  start: StartFacts;
  submitsShift: boolean;
  hasShifts: boolean;
  teams: WbPersonOwn["teams"];
}

export function personDocAt({ person, logins, pages, slots, start, submitsShift, hasShifts, teams }: PersonFacts, now: Date): PersonDoc {
  const line = slotsNow(slots, toBusinessDate(now));
  const way = personStart(person, start, now);
  return {
    code: person.code, displayName: person.displayName, kind: person.kind, role: person.role, state: person.state,
    leftOn: person.leftOn, origin: person.origin, createdAt: person.createdAt.toISOString(), updatedAt: person.updatedAt.toISOString(),
    logins: logins.map((login) => ({ userId: login.userId, username: login.username, role: login.role, state: loginState(login) })),
    workingPages: pages.map(({ label, platform, modelSlug, modelName }) => ({ pageLabel: label, platform, modelSlug, modelName })),
    schedule: line.general === null ? null : slotView(line.general),
    pageSchedules: line.pages.map(slotView),
    own: { start: way, payoutWrittenAt: start.payoutWrittenAt?.toISOString() ?? null, submitsShift, hasShifts, teams },
    ...(!inFirstWeek(person, start, now) ? {} : {
      newcomer: {
        start: way,
        worksOn: pages.map((page) => page.pageId),
        pages: start.pages.map(({ pageId, label }) => ({ pageId, label })),
        firstActive: start.firstActive === null ? null : { pageId: start.firstActive.pageId, at: start.firstActive.minute.toISOString() },
      },
    }),
  };
}

/** The end of the quarter of an hour, or a moment before it. A schedule turns at a Moscow midnight, and that is one too. */
export const personDueAt = (facts: PersonFacts, now: Date): Date =>
  probeDue((at) => personDocAt(facts, at), now, stepOf(now) + SEEN_STEP_MS - now.getTime(), [
    ...personStartTurns(facts.person, facts.start, now),
    ...(facts.start.firstActive === null ? [] : [new Date(facts.start.firstActive.minute.getTime() + FIRST_WEEK_MS)]),
  ]);

async function everyone(db: WbRead): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select id::text as key from people`);
  return result.rows.map((row) => row.key);
}

/** The people behind the logins of the marks. */
async function ofLogins(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const logins = [...new Set(marks.map((mark) => String(mark.userId)))];
  const result = await db.execute<{ key: string }>(sql`
    select distinct person_id::text as key from person_logins where user_id = any(${sql.param(logins)}::bigint[])`);
  return result.rows.map((row) => row.key);
}

/** Of the minutes of work a row knows the first one alone: a minute after it changes nothing, and they all are but one. */
async function ofFirstMinutes(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select distinct r.key
      from unnest(${sql.param(marks.map((mark) => String(mark.userId)))}::bigint[], ${sql.param(marks.map((mark) => mark.at!.toISOString()))}::timestamptz[]) as m(user_id, at)
      join person_logins l on l.user_id = m.user_id
      join wb_rows r on r.kind = 'person' and r.key = l.person_id::text
     where coalesce((r.doc #>> '{own,start,firstActivity,at}')::timestamptz >= m.at, true)`);
  return result.rows.map((row) => row.key);
}

/** Of the shifts a row knows whether there is one: only the first says something new, and the last one gone. */
async function ofFirstShifts(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select distinct r.key
      from person_logins l
      join wb_rows r on r.kind = 'person' and r.key = l.person_id::text
     where l.user_id = any(${sql.param([...new Set(marks.map((mark) => String(mark.userId)))])}::bigint[])
       and (r.doc #>> '{own,hasShifts}')::boolean is distinct from exists (
         select 1 from person_logins own join shifts s on s.user_id = own.user_id where own.person_id = l.person_id)`);
  return result.rows.map((row) => row.key);
}

/** Person → who reads them as their team (`colleaguesOf`, the other way round). */
function readersOf(facts: TeamFacts): Map<number, number[]> {
  const readers = new Map<number, number[]>();
  for (const { personId } of facts.people) {
    for (const other of colleaguesOf(facts, teamsOfPerson(facts, personId))) readers.set(other, [...readers.get(other) ?? [], personId]);
  }
  return readers;
}

function byPerson<T extends { personId: number }>(rows: readonly T[]): Map<number, T[]> {
  const people = new Map<number, T[]>();
  for (const row of rows) people.set(row.personId, [...people.get(row.personId) ?? [], row]);
  return people;
}
