import {
  listPersonCodes, listUserNames, listWbLedgerReportDays, listWbLedgerReporters, readWbLedgerBodies, type WbLedgerFeed, type WbMark,
} from "@agency_hub_core/db";
import { reportSumOf, type WbLedgerReportDoc, type WbLedgerReportsDay } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { hubUsersOf } from "../../services/ledger-answers.ts";
import { reportBodiesOf, reportPageOf, shiftReportsOf, teamReportsOf } from "../../services/ledger-report-rules.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const FEEDS = ["reports", "report_days", "report_posts"] as const satisfies readonly WbLedgerFeed[];

/**
 * The shift reports of a day as the ledger keeps them. The owner's row is the day; a person's own holds their reports alone,
 * and neither says a word of pay. Whoever leads a team reads none of them: Hub's reports are theirs to read, not these.
 */
export const ledgerReportKind: WbKind<WbLedgerReportDoc, WbLedgerReportsDay | null> = {
  kind: "ledgerReport",
  lane: "work",
  stage: 4,
  schema: 2,
  inputs: [
    { table: "wb_ledger_raw", keysOf: ofBodies },
    // Who a person is in Hub is found by the login's name.
    { table: "users", keysOf: async (_marks, db) => listWbLedgerReportDays(db) },
    { table: "people", keysOf: async (marks, db) => ofPeople([...new Set(marks.map((mark) => Number(mark.rowId)))], db) },
  ],
  allKeys: async (db) => [...await listWbLedgerReportDays(db), ...(await listWbLedgerReporters(db, {})).map(ownKey)],
  async compute(db, keys) {
    const asked = keys.map((key) => {
      const [day = "", personId] = key.split(":");
      return { key, day, personId: personId === undefined ? null : Number(personId) };
    });
    const bodies = new Map<string, Partial<Record<WbLedgerFeed, unknown>>>();
    for (const { feed, scope, body } of await readWbLedgerBodies(db, FEEDS, [...new Set(asked.map((one) => one.day))])) {
      bodies.set(scope, { ...bodies.get(scope), [feed]: body });
    }
    const codes = await listPersonCodes(db, asked.flatMap((one) => one.personId ?? []));
    const hubUserOf = hubUsersOf(asked.some((one) => one.personId === null) ? await listUserNames(db) : []);
    const read = new Map([...bodies].map(([day, of]) => [day, reportBodiesOf(of)]));

    return asked.flatMap(({ key, day, personId }): WbComputed<WbLedgerReportDoc, WbLedgerReportsDay | null>[] => {
      const reports = read.get(day);
      const code = personId === null ? null : codes.get(personId);
      if (reports === undefined || code === undefined) return [];
      const row = { key, pageId: null, userId: null, day, dueAt: null };
      if (personId === null) {
        return [{ ...row, doc: {}, ownerDoc: reports && everyoneOf(reports, hubUserOf), audience: { owner: true } }];
      }
      const audience = { persons: [personId] };
      if (reports === null) return [{ ...row, doc: {}, ownerDoc: null, audience }];
      const days = reports.days.filter((one) => one.person === code);
      const own = shiftReportsOf(reports.drafts.filter((draft) => draft.person === code), days);
      const payBaseMills = reportSumOf({ pages: days.map(reportPageOf) }, null);
      return own.length === 0 && payBaseMills === null ? [] : [{ ...row, doc: { own, payBaseMills }, ownerDoc: null, audience }];
    });
  },
  forViewer: ({ doc, ownerDoc }): WbLedgerReportDoc => (ownerDoc === null ? doc : { ...doc, everyone: ownerDoc }),
};

function everyoneOf(...[reports, hubUserOf]: Parameters<typeof teamReportsOf>): WbLedgerReportsDay {
  // The breakdowns name the sales: they stay on the server.
  const { breakdowns: _breakdowns, ...day } = teamReportsOf(reports, hubUserOf);
  return day;
}

const ownKey = ({ day, personId }: { day: string; personId: number }) => `${day}:${personId}`;

async function ofBodies(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const days = [...new Set(marks.flatMap((mark) => ((FEEDS as readonly (string | null)[]).includes(mark.ref) ? [mark.ref2!] : [])))];
  if (days.length === 0) return [];
  // A person whose report is gone from the day has only their row to say they were in it.
  const kept = await db.execute<{ key: string }>(sql`select key from wb_rows where kind = 'ledgerReport' and day = any(${sql.param(days)}::date[]) and not deleted`);
  return [...new Set([...days, ...kept.rows.map((row) => row.key), ...(await listWbLedgerReporters(db, { days })).map(ownKey)])];
}

async function ofPeople(people: readonly number[], db: WbRead): Promise<string[]> {
  const kept = await db.execute<{ key: string }>(sql`
    select key from wb_rows where kind = 'ledgerReport' and split_part(key, ':', 2) = any(${sql.param(people.map(String))}::text[]) and not deleted`);
  return [...new Set([...kept.rows.map((row) => row.key), ...(await listWbLedgerReporters(db, { personIds: people })).map(ownKey)])];
}
