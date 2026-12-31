import {
  SALE_FACTS_FIX_FROM, isTransactionHandle, listReportSalesOutside, listHandinSalesByIds, listShiftRows, readSaleRuleSwitch,
  type Database, type SaleHomeRow, type SaleRuleSwitch, type ShiftSale,
} from "@agency_hub_core/db";
import { RULED_SALES_LEAD_MS, WORK_LONGEST_MS, moscowDayStartMs, oldShiftCounts, ruledWork, workHoldsShiftSale, type CreditedHome } from "@agency_hub_core/shared";

import { moscowDayOf, readPeopleWork } from "./chatter-shifts.ts";
import { plainReads, type AnswerReads } from "./one-answer.ts";
import { computeSaleHomes, saleHomeRowOf, workPiecesOf } from "./sale-homes.ts";
import { SALE_HOME_KINDS, SALE_RULE, isTeamHiddenSaleHome, type SaleHomeKind } from "./sale-rule.ts";
import {
  LOGINS_ALONE, countedLinesOf, datedByReport, peopleLoginsOf, readPeopleLogins, reportDateOfSale, shareDayOf, shareDeliveriesOf, shareDeliveryKey,
  type CountedLine, type PeopleLogins, type ShareHolding,
} from "./share-days.ts";

export {
  LOGINS_ALONE, countedShareOf, deliveredLanding, peopleLoginsOf, readPeopleLogins, readShareDeliveries, shareDayOf, shareDeliveryKey,
  type PeopleLogins, type ShareDelivery, type ShareHolding,
} from "./share-days.ts";
export {
  OUTSIDE_HOMES, RULED_SALES_LEAD_MS, homeCredit, landShare, ownMoneyShares, piecesByUser, ruledSale, ruledSalesFrom, ruledWork,
  type CreditPiece, type HomeCredit, type LandedShare, type OutsideHome, type ShareCredit,
} from "@agency_hub_core/shared";

/**
 * The screens' side of the one rule of whose a sale is (sale-rule.ts). From the Moscow day of the switch
 * (`sale_rule_switch.screens_from`, 0381) on, «Смены», «Люди», «Мои смены», the shift review and the morning
 * report count a sale where `sale_homes` puts it; null — off, every screen counts exactly as before.
 *
 * THE CUT. A shift whose report date (`reportDateOfShift`, ledger's rule, the `shifts.report_date` of its row) is
 * the switch's day or later is counted by the rule and dated by its report date; an earlier one keeps the old
 * count and its old day (`dayOfShift`), so a week before the switch never moves. A look-in is cut by its own day.
 * A sale an old shift counts is not counted again by a ruled one (a PPV bought on the last evening before the
 * switch whose sender's next shift is after it stays with the evening's holder).
 *
 * THE HOMES. `sale_homes` as the hourly job wrote it, and the open window computed now with the same function
 * and facts (`computeSaleHomes`): the sales since the earliest of today's Moscow midnight and the start of any
 * work going on, a PPV still waiting for its sender, and any sale the job has not written yet. So the running
 * shift never lags the job's hour, and a closed day reads what the job stored.
 *
 * THE CREDIT. Whom and what a home credits is `homeCredit`, for every screen alike: a share is its PERSON's (the people
 * registry), on the work of theirs that holds it by any of their logins; a share no work of theirs counts is the
 * person's own money of the sale's report day, and «вне смен» shows it with their name. Nothing of a sale is lost.
 *
 * A READ-ONLY STAND (never production: NODE_ENV=production ignores both) can act as if the switch were set and
 * as if the job had just run: `HUB_SALE_RULE_SCREENS_FROM=YYYY-MM-DD` (or `off`) and `HUB_SALE_HOMES_LIVE=1`.
 */

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface ScreensRule {
  /** The first Moscow day (YYYY-MM-DD) the screens count by the rule. */
  from: string;
  /** Every home computed now, the stored ones aside (a stand's view of the job's next run). */
  live: boolean;
}

/** A stand's overrides, read only outside production: `screensFrom` undefined — the stored switch. Pure. */
export function standOverrides(env: NodeJS.ProcessEnv = process.env): { screensFrom?: string | null; live: boolean } {
  if (env.NODE_ENV === "production") return { live: false };
  const asked = env.HUB_SALE_RULE_SCREENS_FROM?.trim();
  const live = env.HUB_SALE_HOMES_LIVE === "1";
  if (asked === undefined || asked === "") return { live };
  if (asked === "off") return { screensFrom: null, live };
  if (!DAY.test(asked) || Number.isNaN(Date.parse(`${asked}T00:00:00Z`))) throw new Error("HUB_SALE_RULE_SCREENS_FROM: a Moscow day YYYY-MM-DD or off");
  return { screensFrom: asked, live };
}

/** The screens' switch: the stored one (a stand's override outside production); null — off. */
export async function readScreensRule(db: Database, env: NodeJS.ProcessEnv = process.env): Promise<ScreensRule | null> {
  return screensRuleOf(standOverrides(env).screensFrom === undefined ? await readSaleRuleSwitch(db) : { screensFrom: null }, env);
}

/** `readScreensRule` of the stored switch read already. Pure. */
export function screensRuleOf(stored: Pick<SaleRuleSwitch, "screensFrom">, env: NodeJS.ProcessEnv = process.env): ScreensRule | null {
  const override = standOverrides(env);
  const from = override.screensFrom !== undefined ? override.screensFrom : stored.screensFrom;
  return from === null ? null : { from, live: override.live };
}

/** A sale's home as the screens read it. */
export interface ScreenHome extends CreditedHome {
  transactionId: number;
  kind: SaleHomeKind;
  reason: string;
}

// ─── A delivered share's day ─────────────────────────────────────────────────

/** A home's sale moment and, per share, the shift row `sale_homes` names holding it (stored, or computed now the same way). */
interface HomeFacts {
  occurredAt: number;
  /** By share, as `homes` lists them; null — not read (a sale before the cut of the fixed facts). */
  holding: readonly ShareHolding[] | null;
}

/**
 * The days of the homes' shares, in place, the same as `sale_homes` dates them. First a share a decision delivered: a
 * day of its own (pending: its shift's or the sale's; applied by hand: its date), `day`; one a report counted, that
 * report's date (`counted`): counted in place, it keeps the work that holds it, counted in a later report, it is that
 * day's (review 2026-12, P1-10). Then, from `SALE_FACTS_FIX_FROM`, a share no delivery moved, by the report whose line
 * counts it (`countedShareOf`). A sale before the cut keeps what it had, though a report of after it counts it too
 * (its lines are read for the report's other sales, never for it). `known` — what a computation of the window already
 * read: whose each login is, and the report lines of the sales it covers (`coveredIds`); only the rest is read here.
 */
async function withShareDays(
  db: Database,
  reads: AnswerReads,
  homes: Map<number, ScreenHome>,
  facts: ReadonlyMap<number, HomeFacts>,
  known: Partial<Pick<HomesNow, "logins" | "counted" | "coveredIds">> = {},
): Promise<void> {
  const ids = [...homes.keys()];
  const deliveries = ids.length === 0 ? new Map<string, never>() : shareDeliveriesOf(await reads.deliveries(ids));
  const fixed = new Set(ids.filter((id) => {
    const one = facts.get(id);
    return one !== undefined && one.holding !== null && datedByReport(one.occurredAt);
  }));
  const covered = known.coveredIds ?? new Set<number>();
  const unread = [...fixed].filter((id) => !covered.has(id));
  // Each sale by the reports of one read: a sale the computation covered by its reports, the rest by the read here alone.
  // The two reads are apart in time: a report handed in again between them is the computation's old version and the
  // read's new one, and the old one's line must not date a sale the new one no longer counts (review 2026-12, round 3).
  const counted = new Map<number, readonly CountedLine[]>();
  for (const [id, lines] of known.counted ?? []) if (fixed.has(id) && covered.has(id)) counted.set(id, lines);
  if (unread.length > 0) {
    const wanted = new Set(unread);
    for (const [id, lines] of countedLinesOf(await reads.reports(unread))) if (wanted.has(id)) counted.set(id, lines);
  }
  if (deliveries.size === 0 && counted.size === 0) return;
  // Whose each login is: a share's person's every login.
  const logins = counted.size === 0 ? LOGINS_ALONE : known.logins ?? peopleLoginsOf(await reads.loginPeople());
  const days = new Map<number, string>();
  for (const id of ids) {
    const at = facts.get(id)?.occurredAt;
    days.set(id, at === undefined ? "" : reportDateOfSale(at));
  }
  const unknown = ids.filter((id) => days.get(id) === "");
  if (deliveries.size > 0 && unknown.length > 0) {
    for (const sale of await listHandinSalesByIds(db, unknown)) days.set(sale.transactionId, reportDateOfSale(sale.occurredAt.getTime()));
  }
  for (const [id, home] of homes) {
    const holding = facts.get(id)?.holding ?? null;
    const shares = home.shares.map((share, index) => shareDayOf(share, {
      delivery: deliveries.get(shareDeliveryKey(id, share.userId)), saleDay: days.get(id) ?? "", hold: holding?.[index], lines: counted.get(id), logins,
    }));
    if (shares.some((share, index) => share !== home.shares[index])) homes.set(id, { ...home, shares });
  }
}

/** A sale's home computed now, and where `sale_homes` would hold its shares. */
interface HomeNow {
  home: ScreenHome;
  occurredAt: number;
  /** By share, as `home` lists them; null — not read (a sale before the cut of the fixed facts). */
  holding: readonly ShareHolding[] | null;
}

interface HomesNow {
  homes: ReadonlyMap<number, HomeNow>;
  /** Every sale the computation covered: its reports were read. */
  coveredIds: ReadonlySet<number>;
  /** The report lines counting each covered sale, by the reports this computation read. */
  counted: ReadonlyMap<number, readonly CountedLine[]>;
  logins: PeopleLogins | undefined;
}

const KINDS: ReadonlySet<string> = new Set(SALE_HOME_KINDS);

function storedHome(row: Pick<SaleHomeRow, "transactionId" | "home" | "reason" | "shares">): ScreenHome {
  return {
    transactionId: row.transactionId,
    kind: KINDS.has(row.home) ? row.home as SaleHomeKind : "unknown",
    reason: row.reason,
    shares: row.shares.map((share) => ({ userId: share.userId, workRef: share.workRef, mills: share.mills })),
  };
}

/** The sales whose homes are computed now: the open window's, a waiting PPV's, and those no stored home has. Pure. */
export function salesToCompute(input: {
  sales: ReadonlyArray<Pick<ShiftSale, "transactionId" | "occurredAt">>;
  stored: ReadonlyMap<number, Pick<ScreenHome, "kind">>;
  openFrom: number;
  live: boolean;
}): number | null {
  let from: number | null = null;
  for (const sale of input.sales) {
    const at = sale.occurredAt.getTime();
    const stored = input.stored.get(sale.transactionId);
    if (input.live || at >= input.openFrom || stored === undefined || stored.kind === "waiting") from = from === null ? at : Math.min(from, at);
  }
  return from;
}

/** Where the open window begins: today's Moscow midnight, or the start of the earliest work going on before it. Pure. */
export function openWindowFrom(now: Date, works: Iterable<{ startedAt: number; ongoing: boolean }>): number {
  let from = Date.parse(`${moscowDayOf(now.getTime())}T00:00:00+03:00`);
  for (const work of works) if (work.ongoing) from = Math.min(from, work.startedAt);
  return from;
}

/** The homes of the sales in [from, to) computed now; `only` — of these alone (the rest of the window is still covered). */
async function computeHomesNow(db: Database, input: { from: Date; to: Date; now: Date; only: ReadonlySet<number>; reads: AnswerReads }): Promise<HomesNow> {
  const { from, to, now, reads } = input;
  const computed = await computeSaleHomes(db, { from, to, now, reads, slots: reads.slots });
  const { answer } = computed;
  // The shift rows holding the shares of a sale from the cut of the fixed facts, as the hourly job names them
  // (`saleHomeRowOf`): what tells a share counted in its own shift's report from a «долёт» into another's.
  const fixedFrom = Date.parse(`${SALE_FACTS_FIX_FROM}T00:00:00+03:00`);
  const fixed = (sale: { occurredAt: string }) => Date.parse(sale.occurredAt) >= fixedFrom;
  const asked = (sale: { transactionRef: string }) => input.only.has(Number(sale.transactionRef));
  const shiftRows = answer.sales.some((sale) => asked(sale) && fixed(sale))
    ? await listShiftRows(db, { from: new Date(Date.parse(answer.workFrom) - DAY_MS), to: new Date(Date.parse(answer.workTo) + DAY_MS) })
    : null;
  const pieces = shiftRows === null ? null : workPiecesOf(answer.works);
  const homes = new Map<number, HomeNow>();
  answer.sales.forEach((sale, at) => {
    if (!asked(sale)) return;
    const home = computed.homes[at]!;
    const id = Number(sale.transactionRef);
    const row = shiftRows === null || pieces === null || !fixed(sale) ? null : saleHomeRowOf({
      sale, home, pageId: computed.pageIds.get(sale.pageLabel) ?? 0, pieces, logins: computed.logins, shiftRows, rule: SALE_RULE,
    });
    homes.set(id, {
      home: {
        transactionId: id, kind: home.kind, reason: home.reason,
        shares: home.shares.map((share) => ({ userId: share.userId, workRef: share.workRef, mills: share.mills })),
      },
      occurredAt: Date.parse(sale.occurredAt),
      holding: row === null ? null : row.shares.map((share) => ({ shiftId: share.shiftId, daySource: share.daySource })),
    });
  });
  const coveredIds = new Set(answer.sales.map((sale) => Number(sale.transactionRef)));
  // A report counts sales of other days too: this computation's reading of them is not whole, only its own sales'.
  const counted = new Map([...countedLinesOf(computed.reports)].filter(([id]) => coveredIds.has(id)));
  return { homes, coveredIds, counted, logins: computed.logins };
}

/** Credit days can lie on either side of the purchase. Only a current report or a decision
 * can bring in a receipt outside the ordinary span. The home still decides whether it counts. */
export async function extraReportSales(db: Database, input: {
  rule: ScreensRule;
  pageIds: "all" | readonly number[];
  from: number;
  to: number;
  fromDay: string;
  toDay: string;
  users?: readonly number[];
  now: Date;
}): Promise<ShiftSale[]> {
  const { rule, now } = input;
  const additional = await listReportSalesOutside(db, {
    pageIds: input.pageIds, since: new Date(moscowDayStartMs(rule.from)), from: new Date(input.from), to: new Date(input.to),
    fromDay: input.fromDay, toDay: input.toDay, users: input.users, now,
  });
  return omitOldShiftSales(db, { rule, now }, additional);
}

/** Settle the part of a period's receipts that can lie beyond its read of shifts. */
export async function omitOldShiftSales(db: Database, { rule, now }: { rule: ScreensRule; now: Date }, additional: ShiftSale[]): Promise<ShiftSale[]> {
  // Only purchases in the first hours of the rule can belong to a shift still counted the old way.
  // Read just the holders around the switch, never the gap between a receipt and its report.
  const edge = moscowDayStartMs(rule.from);
  const crossing = additional.filter((sale) => +sale.occurredAt >= edge && +sale.occurredAt < edge + WORK_LONGEST_MS);
  if (!crossing.length) return additional;
  // Work on another page can extend a shift past midnight and change its report day.
  const [people, writers, logins] = await Promise.all([
    readPeopleWork(db, { from: new Date(edge - WORK_LONGEST_MS), to: new Date(Math.min(+now, edge + 2 * WORK_LONGEST_MS)), pages: "all", now }),
    plainReads(db, isTransactionHandle(db)).lastWriters(crossing),
    readPeopleLogins(db),
  ]);
  const taken = new Set<number>();
  for (const sale of crossing) {
    const holders = [...people].flatMap(([userId, person]) => person.work
      .filter((work) => work.kind === "shift" && workHoldsShiftSale(work, sale))
      .map((work) => ({ userId, startedAt: work.startedAt, ruled: ruledWork(rule, work) })));
    if (oldShiftCounts(holders, writers.get(sale.transactionId) ?? null, logins.personOf)) taken.add(sale.transactionId);
  }
  return additional.filter((sale) => !taken.has(sale.transactionId));
}

/**
 * The homes of `sales` (theirs alone, whatever else the window has): stored, and computed now from where
 * `salesToCompute` says (the whole of them on a live stand).
 */
export async function readScreenHomes(
  db: Database,
  input: {
    sales: ReadonlyArray<Pick<ShiftSale, "transactionId" | "occurredAt">>; openFrom: number; now: Date; live: boolean;
    /** An answer's own reads of `db` (one-answer.ts). */
    reads?: AnswerReads | undefined;
  },
): Promise<Map<number, ScreenHome>> {
  const reads = input.reads ?? plainReads(db, isTransactionHandle(db));
  const homes = new Map<number, ScreenHome>();
  const facts = new Map<number, HomeFacts>();
  if (input.sales.length === 0) return homes;
  const wanted = new Set(input.sales.map((sale) => sale.transactionId));
  if (!input.live) {
    // A stored home that gives the owner a share is from before the owner's logins took none (2026-11-12): computed again.
    const owners = await reads.owners();
    for (const row of await reads.storedHomes(input.sales)) {
      if (!wanted.has(row.transactionId) || row.shares.some((share) => owners.has(share.userId))) continue;
      homes.set(row.transactionId, storedHome(row));
      facts.set(row.transactionId, {
        occurredAt: row.occurredAt.getTime(),
        holding: row.shares.map((share) => ({ shiftId: share.shiftId, daySource: share.daySource })),
      });
    }
  }
  const from = salesToCompute({ sales: input.sales, stored: homes, openFrom: input.openFrom, live: input.live });
  if (from === null) {
    await withShareDays(db, reads, homes, facts);
    return homes;
  }
  // A delayed credit can bring a single old purchase into a recent period. Never compute the
  // whole gap. Each range still has the rule's full work window on both sides (readRuleTeamSales).
  const spans: Array<{ start: number; last: number }> = [];
  for (const at of input.sales.map((sale) => +sale.occurredAt).filter((at) => at >= from).sort((a, b) => a - b)) {
    const current = spans.at(-1);
    if (!current || at - current.last > RULED_SALES_LEAD_MS) spans.push({ start: at, last: at });
    else current.last = at;
  }
  const coveredIds = new Set<number>();
  const counted = new Map<number, readonly CountedLine[]>();
  let logins: PeopleLogins | undefined;
  for (const { start, last } of spans) {
    const end = last < +input.now - RULED_SALES_LEAD_MS ? last + DAY_MS : Math.max(+input.now, last + 1);
    const computed = await computeHomesNow(db, { from: new Date(start), to: new Date(end), now: input.now, only: wanted, reads });
    for (const [id, one] of computed.homes) {
      homes.set(id, one.home);
      facts.set(id, one);
    }
    for (const id of computed.coveredIds) coveredIds.add(id);
    for (const [id, lines] of computed.counted) counted.set(id, lines);
    logins ??= computed.logins;
  }
  // Reuse the report version read for each sale. Only the stored homes outside these spans need another read.
  await withShareDays(db, reads, homes, facts, { coveredIds, counted, logins });
  return homes;
}

/** Team visibility follows stored homes even before the screens switch. Classify new sales with the same rule. */
export async function hiddenTeamSales(
  db: Database, sales: readonly ShiftSale[], now: Date, reads: AnswerReads = plainReads(db, isTransactionHandle(db)),
): Promise<Set<number>> {
  const hidden = new Set<number>();
  const missing = new Map<number, number[]>();
  for (const row of await reads.homeKinds([...new Map(sales.map((sale) => [sale.transactionId, sale])).values()])) {
    if (isTeamHiddenSaleHome(row.home)) hidden.add(row.transactionId);
    if (row.home === null && row.occurredAt.getTime() >= SALE_RULE.since) {
      const day = Math.floor(row.occurredAt.getTime() / DAY_MS) * DAY_MS;
      const group = missing.get(day) ?? [];
      group.push(row.transactionId);
      missing.set(day, group);
    }
  }
  for (const [day, group] of missing) {
    const live = await computeSaleHomes(db, { from: new Date(day), to: new Date(day + DAY_MS), now, reads, slots: reads.slots });
    const visible = new Set(live.answer.sales.flatMap((sale, i) =>
      live.homes[i] !== undefined && !isTeamHiddenSaleHome(live.homes[i].kind) ? [Number(sale.transactionRef)] : []));
    for (const id of group) if (!visible.has(id)) hidden.add(id);
  }
  return hidden;
}
