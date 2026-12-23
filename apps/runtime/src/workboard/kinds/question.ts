import { listTeamQuestionsById, loadDeciderFacts, type TeamQuestionRow } from "@agency_hub_core/db";
import { readsQuestion, readsSwapPages, swapShown, swapShownDue, type WbAudience, type WbQuestionAsk, type WbQuestionDoc, type WbQuestionSwap } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { teamQuestionDocs } from "../../services/team-question-docs.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/**
 * Questions to whoever decides, every one ever asked: a link of an old matter opens it. A row keeps who decides it NOW, so
 * it is computed anew when somebody begins or stops leading its model. An approved swap is in «График» of the team of its
 * pages too, today and two weeks ahead: they get the swap and not a word of the question.
 */
export const questionKind: WbKind<{ ask: WbQuestionAsk; swap: WbQuestionSwap | null }, null> = {
  kind: "question",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    { table: "team_questions", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    {
      table: "pages",
      keysOf: (marks, db) => {
        const pages = ids(marks.map((mark) => mark.rowId));
        return keysWhere(db, sql`q.page_id = any(${pages}) or exists (select 1 from jsonb_array_elements_text(q.swap->'pageIds') p where p::bigint = any(${pages}))`);
      },
    },
    { table: "team_roles", keysOf: (marks, db) => keysWhere(db, sql`q.model_id = any(${ids(marks.map((mark) => mark.ref))})`) },
    { table: "people", keysOf: (marks, db) => keysOfPeople(db, marks.map((mark) => mark.rowId), []) },
    { table: "person_logins", keysOf: (marks, db) => keysOfPeople(db, marks.map((mark) => mark.rowId), marks.map((mark) => mark.userId)) },
    { table: "users", keysOf: (marks, db) => keysOfPeople(db, [], marks.map((mark) => mark.userId)) },
    // Whether the lines of a swap stand. A mark does not say of which question the line is, and approved swaps are few.
    { table: "person_schedule_slots", keysOf: (_marks, db) => keysWhere(db, sql`q.swap is not null and q.answer = 'yes'`) },
  ],
  async compute(db, keys, now) {
    const rows = await listTeamQuestionsById(db, keys);
    if (rows.length === 0) return [];
    return (await teamQuestionDocs(db, await loadDeciderFacts(db), rows)).map(({ row, ask, swap }) => ({
      key: String(row.id),
      pageId: row.pageId,
      userId: row.askerUserId,
      day: null,
      doc: { ask, swap },
      ownerDoc: null,
      audience: audienceOf(row, ask, swap, now),
      dueAt: swap?.approved === true ? swapShownDue(swap.date, now) : null,
    }));
  },
  allKeys: (db) => keysWhere(db, sql`true`),
  forViewer({ doc: { ask, swap } }, viewer): WbQuestionDoc {
    if (readsQuestion(ask, viewer)) return { ask, swap };
    // One of the swap's pages brought them here; the swap is theirs only with every page of it.
    return { ask: null, swap: swap !== null && readsSwapPages(swap, viewer.pages) ? swap : null };
  },
};

/** `readsQuestion`, and the teams of a swap that is in «График» now. */
function audienceOf(row: TeamQuestionRow, ask: WbQuestionAsk, swap: WbQuestionSwap | null, now: Date): WbAudience {
  return {
    owner: true,
    logins: [ask.asker.userId, ...(ask.askedOf === null ? [] : [ask.askedOf.userId])],
    persons: [...(ask.decider === null ? [] : [ask.decider.personId]), ...(ask.coverPersonId === null ? [] : [ask.coverPersonId])],
    ...(row.swap !== null && swap?.approved === true && swapShown(swap.date, now) ? { pages: swap.pageIds } : {}),
  };
}

const ids = (values: readonly (string | number | null)[]) => sql`${sql.param(values.flatMap((value) => (value === null ? [] : [String(value)])))}::bigint[]`;

async function keysWhere(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select q.id::text as key from team_questions q where ${where}`);
  return result.rows.map((row) => row.key);
}

/** The questions these people are named in, by any of their logins, and those of the models they lead or led. */
function keysOfPeople(db: WbRead, persons: readonly (string | number | null)[], logins: readonly (string | number | null)[]): Promise<string[]> {
  const people = sql`(select p from unnest(${ids(persons)}) p union select l.person_id from person_logins l where l.user_id = any(${ids(logins)}))`;
  const users = sql`(select u from unnest(${ids(logins)}) u union select l.user_id from person_logins l where l.person_id in ${people})`;
  return keysWhere(db, sql`q.asker_user_id in ${users} or q.decider_user_id in ${users} or q.answered_by_user_id in ${users}
    or (q.swap->>'absentPersonId')::bigint in ${people} or (q.swap->>'coverPersonId')::bigint in ${people}
    or q.model_id in (select r.model_id from team_roles r where r.person_id in ${people})`);
}
