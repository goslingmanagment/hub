import {
  listPersonCodes, listPersonRightRows, listUserNames, listWbLedgerMonths, readWbLedgerBodies, readWbLedgerInputsAt, readWbLedgerPages, type WbMark,
} from "@agency_hub_core/db";
import type { WbLedgerMonth, WbLedgerPayDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { hubUsersOf } from "../../services/ledger-answers.ts";
import { ledgerMonthOf, ownPayMonthsOf } from "../../services/ledger-pay-rules.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/** Which days the mirror of the ledger has, for whoever reads any of its rows. */
const MIRRORED = "mirrored";

const placeless = { pageId: null, userId: null, day: null, dueAt: null };

/**
 * Pay as the ledger answered it (`wb_ledger_raw`, the mirror): nothing is accrued here and nothing is paid by it. What Hub
 * cannot read, or cannot add up to the ledger's own sums, stands in the row as nothing, and its readers ask the ledger.
 */
export const ledgerPayKind: WbKind<WbLedgerPayDoc, WbLedgerMonth | null> = {
  kind: "ledgerPay",
  lane: "work",
  stage: 4,
  schema: 1,
  inputs: [
    { table: "wb_ledger_raw", keysOf: ofBodies },
    // The rebuild of the debts and the reading of the sheets, twice an hour: only what is true now says when it was.
    { table: "wb_ledger_state", keysOf: async (_marks, db) => ofNow(db) },
    // A login found by a person's name.
    { table: "users", keysOf: async (_marks, db) => (await listWbLedgerMonths(db)).slice(-1) },
    ...["people", "person_rights"].map((table) => ({ table, keysOf: ofPeople })),
  ],
  async allKeys(db) {
    const months = await listWbLedgerMonths(db);
    if (months.length === 0) return [];
    return [MIRRORED, ...months, ...ownKeys(await seers(db), months)];
  },
  async compute(db, keys) {
    const months = await listWbLedgerMonths(db);
    const [first, current] = [months[0], months.at(-1)];
    if (first === undefined || current === undefined) return [];
    const own = keys.flatMap((key) => {
      const [, personId, month] = /^(\d+)\/(.+)$/.exec(key) ?? [];
      return month !== undefined && months.includes(month) ? [{ key, personId: Number(personId), month }] : [];
    });
    const asked = keys.filter((key) => months.includes(key));
    const rights = new Set(own.length === 0 ? [] : await seers(db, own.map((one) => one.personId)));
    const codes = await listPersonCodes(db, [...rights]);
    const lists = await readWbLedgerBodies(db, ["payouts"], asked);
    const pages = await readWbLedgerPages(db, { months: asked, codes: [...codes.values()] });
    const at = await readWbLedgerInputsAt(db);
    const now = asked.includes(current) ? { at, hubUserOf: hubUsersOf(await listUserNames(db)) } : null;

    const rows: WbComputed<WbLedgerPayDoc, WbLedgerMonth | null>[] = [];
    if (keys.includes(MIRRORED)) {
      rows.push({ ...placeless, key: MIRRORED, doc: { mirrored: { from: `${first}-01`, to: lastDayOf(current) } }, ownerDoc: null, audience: { all: true } });
    }
    for (const { scope: month, body } of lists) {
      const ofMonth = new Map(pages.flatMap((page) => (page.month === month ? [[page.code, page.body] as const] : [])));
      rows.push({ ...placeless, key: month, doc: {}, ownerDoc: ledgerMonthOf(body, ofMonth, month === current ? now : null), audience: { owner: true } });
    }
    const ownMonths = new Map([...codes].map(([personId, code]) => [
      personId, ownPayMonthsOf(new Map(pages.flatMap((page) => (page.code === code ? [[page.month, page.body] as const] : []))), current, at.debtsRebuiltAt),
    ]));
    for (const { key, personId, month } of own) {
      const known = ownMonths.get(personId);
      if (known === undefined) continue;
      // No page at all: the ledger has no payout tab of theirs. One that cannot be read says nothing.
      const pay = known.has(month) ? known.get(month) ?? undefined : null;
      rows.push({ ...placeless, key, doc: pay === undefined ? {} : { own: pay }, ownerDoc: null, audience: { persons: [personId] } });
    }
    return rows;
  },
  forViewer: ({ doc, ownerDoc }): WbLedgerPayDoc => (ownerDoc === null ? doc : { ...doc, everyone: ownerDoc }),
};

const ownKeys = (people: readonly number[], months: readonly string[]) => people.flatMap((id) => months.map((month) => `${id}/${month}`));

/** Who may see their own pay. */
async function seers(db: WbRead, people?: readonly number[]): Promise<number[]> {
  return (await listPersonRightRows(db, people)).flatMap((right) => (right.right === "sees_own_pay" ? [right.personId] : []));
}

async function ofNow(db: WbRead): Promise<string[]> {
  const now = (await listWbLedgerMonths(db)).slice(-1);
  return [...now, ...ownKeys(await seers(db), now)];
}

/** Codes, and the right: of a person who lost it the keys are asked for too, and answered with nothing. */
async function ofPeople(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  return ownKeys([...new Set(marks.map((mark) => Number(mark.rowId)))], await listWbLedgerMonths(db));
}

async function ofBodies(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const keys = new Set<string>();
  const codes = new Set<string>();
  let turned = false;
  for (const { ref: feed, ref2: scope, op } of marks) {
    if (feed === "payouts") keys.add(scope!);
    if (feed === "payouts" && op !== "U") turned = true;
    if (feed !== "person") continue;
    codes.add(scope!.slice(0, -8));
    // Its payouts by their dates.
    keys.add(scope!.slice(-7));
  }
  if (keys.size === 0) return [];
  const months = await listWbLedgerMonths(db);
  // A month came or went: another one is current, and what is true now stands in its row.
  if (turned) return [MIRRORED, ...keys, ...months, ...ownKeys(await seers(db), [...new Set([...keys, ...months])])];
  if (codes.size === 0) return [...keys];
  const people = await db.execute<{ id: string }>(sql`select id from people where code = any(${sql.param([...codes])}::text[])`);
  // The deductions of every month stand in the current one's row.
  return [...keys, ...ownKeys(people.rows.map((row) => Number(row.id)), months)];
}

function lastDayOf(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}
