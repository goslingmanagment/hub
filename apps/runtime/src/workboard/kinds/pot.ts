import {
  listMatterPageLabels, listPersonRows, listPotCatalogModelsAndPages, listPotDistributionDays, listPotDistributionsOfDays, listStoredWbKeys,
  readWbLedgerBody, type PotRow,
} from "@agency_hub_core/db";
import {
  joinedPotShares, moscowDayOfMs, type WbPotDayDoc, type WbPotDoc, type WbPotHeadDoc, type WbPotMine, type WbPotsDoc, type WbPotShare,
} from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { loadWorkingDays } from "../../services/page-workers.ts";
import { potsArchiveOf } from "../../services/pots-archive.ts";
import {
  computePotsSnapshot, listPendingPotSales, potHashOf, potPageLabels, potParticipantsOn, potPeopleOf, potsCatalogOf, postableDays, readPotCharges,
  toDistributionWires, toPotSale, toPotSummary, type PotsSnapshot,
} from "../../services/pots-books.ts";
import type { WbComputed, WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { bigints, idsIn, idsOf } from "../sale-keys.ts";

/** The whole rows: everybody's share by their person. `forViewer` gives each reader theirs. */
type PotStored =
  | Omit<WbPotsDoc, "owner">
  | Omit<WbPotHeadDoc, "owner" | "mine" | "balanceMills"> & { balanceMills: number; people: Record<number, WbPotMine> }
  | Omit<WbPotDayDoc, "owner" | "mine"> & { shares: Record<number, WbPotShare> };
type PotOwnerDoc = NonNullable<WbPotDoc["owner"]>;
type PotRowComputed = WbComputed<PotStored, PotOwnerDoc>;

const DAY_MS = 86_400_000;

/**
 * The pots of Workboard: what the owner's «Общаки» and everybody's «Из общака» show. A pot is one row and its past is a row
 * a day, so a tip writes the day it came and the pot, not everything the pot ever gave. Only the owner sees the whole; anyone
 * else — their own lines, their own part of what is to come, and the balance of a pot they are in today.
 *
 * What moves a sale between pots moves both, and what one pot has given is not another's to give: whatever touches a sale
 * computes every pot on its page and day.
 */
export const potKind: WbKind<PotStored, PotOwnerDoc> = {
  kind: "pot",
  lane: "work",
  stage: 4,
  schema: 2,
  inputs: [
    // Names, codes, the pots' own rules: a few changes a week, and each stands in rows of every sort.
    ...["pots", "pots_switch", "pages", "models", "people", "person_logins", "users"]
      .map((table): WbTableInput => ({ table, keysOf: (_marks, db) => everyRow(db) })),
    // Who works where moves the participants alone: of today, and of the days a pot has still to post for.
    ...["person_working_periods", "person_working_page_periods", "person_schedule_slots", "person_schedule_leaves"]
      .map((table): WbTableInput => ({ table, keysOf: (_marks, db) => idsIn(db, sql`select id::text from pots`) })),
    { table: "sale_homes", keysOf: (marks, db) => idsIn(db, showing(sql`
      select page_id, at from unnest(${bigints(idsOf(marks, "pageId"))}, ${sql.param(marks.map((mark) => mark.at!.toISOString()))}::timestamptz[]) as m(page_id, at)`)) },
    // Every payment of the platforms is a mark here, and few of them are a pot's.
    { table: "transactions", keysOf: (marks, db) => idsIn(db, sql`
      ${showing(sql`select page_id, occurred_at from sale_homes where home = 'pot' and transaction_id = any(${bigints(idsOf(marks, "rowId"))})`)}
      union ${charged(sql`s.id = any(${bigints(idsOf(marks, "rowId"))})`)}`) },
    { table: "pot_auto_post_holds", keysOf: (marks, db) => idsIn(db, showingSales(idsOf(marks, "ref"))) },
    { table: "pot_charge_absorptions", keysOf: (marks, db) => idsIn(db, sql`
      ${showingSales(idsOf(marks, "ref"))} union select distinct pot_id::text from reversal_deductions where pot_id is not null`) },
    { table: "pot_distributions", keysOf: async (marks, db) => [
      ...marks.flatMap((mark) => [String(mark.rowId), `${mark.rowId}:${mark.ref2}`]),
      ...await idsIn(db, showing(sql`
        select h.page_id, h.occurred_at from pot_distribution_parts pp join sale_homes h on h.transaction_id = pp.transaction_id
         where pp.distribution_id = any(${bigints(idsOf(marks, "ref"))})`)),
    ] },
    { table: "pot_distribution_parts", keysOf: (marks, db) => idsIn(db, sql`
      ${showingSales(idsOf(marks, "ref"))}
      union select k.key from pot_distributions d cross join lateral (values (d.pot_id::text), (d.pot_id || ':' || d.day)) as k(key)
             where d.id = any(${bigints(idsOf(marks, "rowId"))})`) },
    { table: "reversal_deductions", keysOf: async (marks, db) => [
      ...marks.flatMap((mark) => mark.ref2 ?? []),
      ...await idsIn(db, sql`
        ${showingSales(idsOf(marks, "ref"))} union ${showing(sql`
          select h.page_id, h.occurred_at from reversal_deductions d join payment_reversals r on r.id = d.reversal_id
            join sale_homes h on h.transaction_id = r.original_transaction_row_id where d.id = any(${bigints(idsOf(marks, "rowId"))})`)}`),
    ] },
    { table: "payment_reversals", keysOf: (marks, db) => idsIn(db, sql`
      ${showingSales(idsOf(marks, "ref2"))} union ${charged(sql`r.id = any(${bigints(idsOf(marks, "rowId"))})`)}`) },
    { table: "fans", keysOf: (marks, db) => idsIn(db, charged(sql`coalesce(r.fan_id, s.fan_id) = any(${bigints(idsOf(marks, "rowId"))})`)) },
    { table: "wb_ledger_raw", keysOf: async (marks) => (marks.some((mark) => mark.ref === "pots") ? ["all"] : []) },
  ],
  allKeys: async (db) => keysOf(await computePotsSnapshot(db), await listPotDistributionDays(db)),
  async compute(db, keys, now) {
    const snapshot = await computePotsSnapshot(db);
    const people = await listPersonRows(db);
    const { labelOf } = await listMatterPageLabels(db);
    const base: PotsBase = { snapshot, labelOf, personOf: new Map(people.map((person) => [person.code, person.id])), now };
    const asked = new Set(keys);
    const pots = snapshot.pots.filter((pot) => asked.has(String(pot.id)));
    const days = keys.flatMap((key) => {
      const [potId, day] = key.split(":");
      const pot = day === undefined ? undefined : snapshot.pots.find((one) => String(one.id) === potId);
      return pot === undefined ? [] : [{ key, potId: pot.id, day: day! }];
    });
    const rows: PotRowComputed[] = [];
    if (asked.has("all")) {
      rows.push(rowOf("all", null, { part: "all", potsFrom: snapshot.potsFrom, ids: snapshot.pots.map((pot) => pot.id) }, {
        unrouted: snapshot.unrouted,
        ...potsCatalogOf(await listPotCatalogModelsAndPages(db), people),
        legacyArchive: potsArchiveOf(await readWbLedgerBody(db, { feed: "pots", scope: "" })),
      }, { all: true }));
    }
    if (pots.length > 0) rows.push(...await headRows(db, base, pots));
    if (days.length > 0) rows.push(...await dayRows(db, base, days));
    return rows;
  },
  forViewer({ doc, ownerDoc }, { personId }) {
    const owner = ownerDoc === null ? {} : { owner: ownerDoc };
    const of = <T>(shares: Record<number, T>): T | null => (personId === null ? null : shares[personId] ?? null);
    switch (doc.part) {
      case "all": return { ...doc, ...owner };
      case "day": return { part: doc.part, potId: doc.potId, mine: of(doc.shares), ...owner };
      case "pot": {
        const { people, ...pot } = doc;
        const mine = of(people);
        return { ...pot, balanceMills: mine?.today === true ? pot.balanceMills : null, mine, ...owner };
      }
    }
  },
};

interface PotsBase {
  snapshot: PotsSnapshot;
  labelOf: ReadonlyMap<number, string>;
  /** By their code. */
  personOf: ReadonlyMap<string, number>;
  now: Date;
}

const rowOf = (key: string, day: string | null, doc: PotStored, ownerDoc: PotOwnerDoc, audience: PotRowComputed["audience"], dueAt: Date | null = null): PotRowComputed =>
  ({ key, pageId: null, userId: null, day, doc, ownerDoc, audience, dueAt });

/** A pot by itself changes at a Moscow midnight alone: other people are in it, and its last day may be over. */
export const potDueAt = (now: Date) => new Date(Date.parse(`${moscowDayOfMs(now.getTime())}T00:00:00+03:00`) + DAY_MS);

async function headRows(db: WbRead, { snapshot, labelOf, personOf, now }: PotsBase, pots: readonly PotRow[]): Promise<PotRowComputed[]> {
  const today = moscowDayOfMs(now.getTime());
  const pending = await listPendingPotSales(db, snapshot);
  const sales = new Map(pots.map((pot) => [pot.id, snapshot.routedSalesByPot.get(pot.id)!.map(toPotSale)]));
  const postable = new Map(pots.map((pot) => [pot.id, postableDays(sales.get(pot.id)!, today)]));
  const days = [...postable.values()].flat().concat(pending.map((sale) => sale.day)).sort();
  const workers = await loadWorkingDays(db, { from: days[0]!, to: days.at(-1)! });
  const people = potPeopleOf(snapshot, pending, workers, today);
  const charges = await readPotCharges(db, snapshot, pots, labelOf);
  const given = await listPotDistributionDays(db);
  return pots.map((pot) => {
    const stats = snapshot.statsByPot.get(pot.id)!;
    const mine = byPerson(people.get(pot.id)!, personOf);
    const had = given.get(pot.id)?.personCodes.flatMap((code) => personOf.get(code) ?? []) ?? [];
    return rowOf(String(pot.id), null, {
      part: "pot", code: pot.code, name: pot.name, pageLabels: potPageLabels(pot, labelOf),
      chargeOutstandingMills: stats.outstandingChargeMills, balanceMills: stats.balanceMills, people: mine,
    }, {
      pot: toPotSummary(pot, labelOf, stats),
      days: daysOf(snapshot, given, pot.id),
      participants: postable.get(pot.id)!.map((day) => {
        const codes = potParticipantsOn(pot, workers, day);
        return { day, codes, contentHash: potHashOf(pot.id, day, sales.get(pot.id)!, codes) };
      }),
      charges: charges.get(pot.id)!,
    }, { owner: true, persons: [...new Set([...had, ...Object.keys(mine).map(Number)])] }, potDueAt(now));
  });
}

async function dayRows(db: WbRead, { snapshot, personOf }: PotsBase, places: readonly { key: string; potId: number; day: string }[]): Promise<PotRowComputed[]> {
  const distributions = await listPotDistributionsOfDays(db, places);
  const wires = await toDistributionWires(db, distributions);
  return places.flatMap(({ key, potId, day }) => {
    const sales = snapshot.routedSalesByPot.get(potId)!.filter((entry) => entry.sale.day === day);
    const given = wires.filter((one) => one.potId === potId && one.day === day);
    if (sales.length + given.length === 0) return [];
    const lines = new Map<string, WbPotShare[]>();
    // They come the latest first.
    for (const one of given.filter(({ reversedAt }) => reversedAt === null).reverse()) {
      for (const line of one.lines) {
        lines.set(line.personCode, [...lines.get(line.personCode) ?? [], {
          mineMills: line.baseMills, distributedMills: one.baseMills, distributions: 1, lastSplit: one.lines.length, lastFormula: one.formula.kind,
        }]);
      }
    }
    const shares = byPerson(new Map([...lines].map(([code, own]) => [code, joinedPotShares(own)!])), personOf);
    return [rowOf(key, day, { part: "day", potId, shares }, { sales: sales.map(toPotSale), distributions: given }, { owner: true, persons: Object.keys(shares).map(Number) })];
  });
}

/** A code of nobody in the registry is a share nobody reads. */
const byPerson = <T>(codes: ReadonlyMap<string, T>, personOf: ReadonlyMap<string, number>): Record<number, T> =>
  Object.fromEntries([...codes].flatMap(([code, value]) => {
    const id = personOf.get(code);
    return id === undefined ? [] : [[id, value]];
  }));

type GivenDays = Awaited<ReturnType<typeof listPotDistributionDays>>;

const daysOf = ({ routedSalesByPot }: PotsSnapshot, given: GivenDays, potId: number): string[] =>
  [...new Set([...routedSalesByPot.get(potId)!.map((entry) => entry.sale.day), ...given.get(potId)?.days ?? []])].sort();

const keysOf = (snapshot: PotsSnapshot, given: GivenDays): string[] =>
  ["all", ...snapshot.pots.flatMap(({ id }) => [String(id), ...daysOf(snapshot, given, id).map((day) => `${id}:${day}`)])];

/** And the rows there are: a day of a pot may have lost its last sale. */
async function everyRow(db: WbRead): Promise<string[]> {
  return [...keysOf(await computePotsSnapshot(db), await listPotDistributionDays(db)), ...await listStoredWbKeys(db, "pot")];
}

/** What shows these sales, named by page and moment: the list, every pot on the page that day, and that day of it. */
const showing = (sales: SQL) => sql`
  select distinct k.key
    from (${sales}) as s(page_id, at)
    cross join lateral (select (s.at at time zone 'Europe/Moscow')::date as day) as d
    join pots_switch w on d.day >= w.pots_from
    left join pots p on s.page_id = any(p.page_ids) and d.day >= p.opens_on and (p.closes_on is null or d.day <= p.closes_on)
    cross join lateral (values ('all'), (p.id::text), (p.id || ':' || d.day)) as k(key)
   where k.key is not null`;

const showingSales = (transactionIds: readonly string[]) =>
  showing(sql`select page_id, occurred_at from sale_homes where transaction_id = any(${bigints(transactionIds)})`);

/** The pots charged for these reversals (`r`) of these payments (`s`). */
const charged = (which: SQL) => sql`
  select distinct d.pot_id::text
    from reversal_deductions d join payment_reversals r on r.id = d.reversal_id join transactions s on s.id = r.original_transaction_row_id
   where d.pot_id is not null and ${which}`;
