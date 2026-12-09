import {
  SALE_FACTS_FIX_FROM, listCurrentReportsOfSales, listHandinSalesByIds, listLoginPeople, listOwnerLoginIds, listSaleDeliveries, listSaleHomes,
  listShiftRows, readSaleRuleSwitch,
  type CurrentReport, type Database, type SaleDeliveryState, type SaleHomeRow, type SaleHomeShareDaySource, type ShiftSale,
} from "@agency_hub_core/db";

import { dayOfWork, moscowDayOf, workHoldsSale, type ComputedWork } from "./chatter-shifts.ts";
import {
  computeSaleHomes, countedLinesOf, countedReportOf, registrySlots, saleHomeRowOf, workPiecesOf, type CountedLine,
} from "./sale-homes.ts";
import { SALE_HOME_KINDS, SALE_RULE, isTeamHiddenSaleHome, type SaleHomeKind } from "./sale-rule.ts";
import { reportDateOfSale, reportDateOfShift } from "./shift-rows.ts";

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
  const override = standOverrides(env);
  const from = override.screensFrom !== undefined ? override.screensFrom : (await readSaleRuleSwitch(db)).screensFrom;
  return from === null ? null : { from, live: override.live };
}

/** A sale's home as the screens read it. */
export interface ScreenHome {
  transactionId: number;
  kind: SaleHomeKind;
  reason: string;
  /**
   * A shift or look-in home's shares; the person's work as the rule named it (`<userId>:<startedAt ISO>`). `day` — a
   * delivered share's own day (`deliveredLanding`): it is the person's money of that day, whatever work held the sale.
   * `counted` — the date of the report that counted a delivered share: it stays on the shift holding it when that shift's
   * report is the one (its report day); else it is the person's money of that day (`homeCredit`).
   */
  shares: ReadonlyArray<{ userId: number; workRef: string | null; mills: number; day?: string; counted?: string }>;
}

// ─── A delivered share's day ─────────────────────────────────────────────────

/** A decision's delivery of a share to its person, as `sale_homes` and the screens read it. */
export interface ShareDelivery {
  state: SaleDeliveryState;
  shiftId: number | null;
  reportDate: string | null;
  /** A pending delivery's shift's own report date now; null — unbound. */
  shiftReportDate: string | null;
}

export const shareDeliveryKey = (transactionId: number, userId: number) => `${transactionId}:${userId}`;

/**
 * Where a share a decision delivered lands, the one answer of `sale_homes` and «Мои смены»: counted in a report, or
 * applied by hand — that report's date (`report`); waiting in an open shift it is bound to — that shift's report date now
 * (`shift`); waiting unbound — the sale's day (`sale_day`), never «unresolved». Null — a declined one: the rule's landing
 * stands. Pure.
 */
export function deliveredLanding(delivery: ShareDelivery, saleDay: string): { shiftId: number | null; reportDate: string; daySource: "report" | "shift" | "sale_day" } | null {
  if (delivery.state === "applied") return { shiftId: delivery.shiftId, reportDate: delivery.reportDate ?? saleDay, daySource: "report" };
  if (delivery.state !== "pending") return null;
  if (delivery.shiftId !== null && delivery.shiftReportDate !== null) return { shiftId: delivery.shiftId, reportDate: delivery.shiftReportDate, daySource: "shift" };
  return { shiftId: null, reportDate: saleDay, daySource: "sale_day" };
}

/** The deliveries of the active decisions of the sales named, by sale and recipient (`shareDeliveryKey`). In turn. */
export async function readShareDeliveries(db: Database, transactionIds: readonly number[]): Promise<Map<string, ShareDelivery>> {
  const out = new Map<string, ShareDelivery>();
  if (transactionIds.length === 0) return out;
  for (const row of await listSaleDeliveries(db, { transactionIds: [...new Set(transactionIds)] })) {
    if (row.decision.transactionId === null) continue;
    out.set(shareDeliveryKey(row.decision.transactionId, row.recipient), {
      state: row.state, shiftId: row.shiftId, reportDate: row.reportDate, shiftReportDate: row.shiftReportDate,
    });
  }
  return out;
}

/**
 * Where a share lands by the one report of its person whose line counts the sale (`countedReportOf`), as `sale_homes`
 * dates it (`saleHomeRowOf`): `holdingShiftId` — the shift row that holds the share there (null — none: a look-in's, the
 * sale's day). The holding shift's own report: `counted`, it stays on that shift (its report day), and another read than
 * that shift's does not take it. Another shift's report («долёт»), or no shift holding it: `day`, the person's money of
 * that report's day, in whichever read has the day — the holding shift's window counts none of it. Pure.
 */
export function countedShareOf<S extends { userId: number }>(share: S, line: Pick<CountedLine, "shiftId" | "reportDate">, holdingShiftId: number | null): S & { day?: string; counted?: string } {
  return holdingShiftId !== null && line.shiftId === holdingShiftId ? { ...share, counted: line.reportDate } : { ...share, day: line.reportDate };
}

/** Where `sale_homes` holds a share: the shift row (null — none) and how its day was found (absent on a row before 0441). */
export interface ShareHolding {
  shiftId: number | null;
  daySource?: SaleHomeShareDaySource | undefined;
}

/** A home's sale moment and, per share, the shift row `sale_homes` names holding it (stored, or computed now the same way). */
interface HomeFacts {
  occurredAt: number;
  /** By share, as `homes` lists them; null — not read (a sale before the cut of the fixed facts). */
  holding: readonly ShareHolding[] | null;
}

/**
 * The day of one share of a home, as `sale_homes` dates it (`saleHomeRowOf`), the screens' side: a delivery of a decision
 * first (`deliveredLanding`: a day of its own, `day`; counted in a report of a shift, `counted`); else, from
 * `SALE_FACTS_FIX_FROM` (`lines` given), the one report of its person whose line counts the sale (`countedShareOf`, by
 * the shift `hold` names). The share itself when nothing moves it. Pure.
 */
export function shareDayOf<S extends { userId: number }>(share: S, input: {
  delivery: ShareDelivery | undefined;
  /** The sale's report day (`reportDateOfSale`); "" — unknown. */
  saleDay: string;
  hold: ShareHolding | undefined;
  /** The report lines counting the sale (`countedLinesOf`); undefined — none, or a sale before the cut. */
  lines: readonly CountedLine[] | undefined;
  logins: PeopleLogins;
}): S | (S & { day?: string; counted?: string }) {
  const landing = input.delivery === undefined ? null : deliveredLanding(input.delivery, input.saleDay);
  if (landing !== null) {
    if (landing.reportDate === "") return share;
    return landing.daySource === "report" && landing.shiftId !== null ? { ...share, counted: landing.reportDate } : { ...share, day: landing.reportDate };
  }
  if (input.lines === undefined || input.hold === undefined || input.hold.daySource === "unresolved") return share;
  const line = countedReportOf(input.lines, input.logins.loginsOf(share.userId));
  return line === null ? share : countedShareOf(share, line, input.hold.shiftId);
}

/**
 * The days of the homes' shares, in place, the same as `sale_homes` dates them. First a share a decision delivered: a
 * day of its own (pending: its shift's or the sale's; applied by hand: its date), `day`; one a report counted, that
 * report's date (`counted`): counted in place, it keeps the work that holds it, counted in a later report, it is that
 * day's (review 2026-12, P1-10). Then, from `SALE_FACTS_FIX_FROM`, a share no delivery moved, by the report whose line
 * counts it (`countedShareOf`). A sale before the cut keeps what it had, though a report of after it counts it too
 * (its lines are read for the report's other sales, never for it). `known` — what a computation of the window already
 * read: whose each login is, and the reports of the sales it covers (`coveredIds`); only the rest is read here.
 */
async function withShareDays(
  db: Database,
  homes: Map<number, ScreenHome>,
  facts: ReadonlyMap<number, HomeFacts>,
  known: { logins?: PeopleLogins; reports?: readonly CurrentReport[]; coveredIds?: ReadonlySet<number> } = {},
): Promise<void> {
  const ids = [...homes.keys()];
  const deliveries = await readShareDeliveries(db, ids);
  const fixed = new Set(ids.filter((id) => {
    const one = facts.get(id);
    return one !== undefined && one.holding !== null && moscowDayOf(one.occurredAt) >= SALE_FACTS_FIX_FROM;
  }));
  const covered = known.coveredIds ?? new Set<number>();
  const unread = [...fixed].filter((id) => !covered.has(id));
  // Each sale by the reports of one read: a sale the computation covered by its reports, the rest by the read here alone.
  // The two reads are apart in time: a report handed in again between them is the computation's old version and the
  // read's new one, and the old one's line must not date a sale the new one no longer counts (review 2026-12, round 3).
  const counted = fixed.size === 0 ? new Map<number, CountedLine[]>() : countedLinesOf(known.reports ?? []);
  for (const id of counted.keys()) if (!fixed.has(id) || !covered.has(id)) counted.delete(id);
  if (unread.length > 0) {
    const wanted = new Set(unread);
    for (const [id, lines] of countedLinesOf(await listCurrentReportsOfSales(db, unread))) if (wanted.has(id)) counted.set(id, lines);
  }
  if (deliveries.size === 0 && counted.size === 0) return;
  // Whose each login is, of both realms (the sales are already the reader's): a share's person's every login.
  const logins = counted.size === 0 ? LOGINS_ALONE : known.logins ?? peopleLoginsOf(await listLoginPeople(db, "both"));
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

/**
 * The homes of `sales` (theirs alone, whatever else the window has): stored, and computed now from where
 * `salesToCompute` says (the whole of them on a live stand).
 */
export async function readScreenHomes(
  db: Database,
  input: { sales: ReadonlyArray<Pick<ShiftSale, "transactionId" | "occurredAt">>; openFrom: number; now: Date; live: boolean },
): Promise<Map<number, ScreenHome>> {
  const homes = new Map<number, ScreenHome>();
  const facts = new Map<number, HomeFacts>();
  if (input.sales.length === 0) return homes;
  const wanted = new Set(input.sales.map((sale) => sale.transactionId));
  const times = input.sales.map((sale) => sale.occurredAt.getTime());
  const first = Math.min(...times);
  const last = Math.max(...times);
  if (!input.live) {
    // A stored home that gives the owner a share is from before the owner's logins took none (2026-11-12): computed again.
    const owners = await listOwnerLoginIds(db);
    for (const row of await listSaleHomes(db, { from: new Date(first), to: new Date(last + 1) })) {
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
    await withShareDays(db, homes, facts);
    return homes;
  }
  const to = new Date(Math.max(input.now.getTime(), last + 1));
  const computed = await computeSaleHomes(db, { from: new Date(from), to, now: input.now, slots: registrySlots(db) });
  // The shift rows holding the shares of a sale from the cut of the fixed facts, as the hourly job names them
  // (`saleHomeRowOf`): what tells a share counted in its own shift's report from a «долёт» into another's.
  const fixedFrom = Date.parse(`${SALE_FACTS_FIX_FROM}T00:00:00+03:00`);
  const fixed = (sale: { occurredAt: string }) => Date.parse(sale.occurredAt) >= fixedFrom;
  const asked = (sale: { transactionRef: string }) => wanted.has(Number(sale.transactionRef));
  const shiftRows = computed.answer.sales.some((sale) => asked(sale) && fixed(sale))
    ? await listShiftRows(db, { from: new Date(Date.parse(computed.answer.workFrom) - DAY_MS), to: new Date(Date.parse(computed.answer.workTo) + DAY_MS) })
    : null;
  const pieces = shiftRows === null ? null : workPiecesOf(computed.answer.works);
  computed.answer.sales.forEach((sale, at) => {
    if (!asked(sale)) return;
    const home = computed.homes[at]!;
    const id = Number(sale.transactionRef);
    homes.set(id, {
      transactionId: id,
      kind: home.kind,
      reason: home.reason,
      shares: home.shares.map((share) => ({ userId: share.userId, workRef: share.workRef, mills: share.mills })),
    });
    const row = shiftRows === null || pieces === null || !fixed(sale) ? null : saleHomeRowOf({
      sale, home, pageId: computed.pageIds.get(sale.pageLabel) ?? 0, pieces, logins: computed.logins, shiftRows, rule: SALE_RULE,
    });
    facts.set(id, {
      occurredAt: Date.parse(sale.occurredAt),
      holding: row === null ? null : row.shares.map((share) => ({ shiftId: share.shiftId, daySource: share.daySource })),
    });
  });
  // The computation read the reports of every sale of its window: only a stored home's sale outside it is read again.
  await withShareDays(db, homes, facts, {
    logins: computed.logins,
    reports: computed.reports,
    coveredIds: new Set(computed.answer.sales.map((sale) => Number(sale.transactionRef))),
  });
  return homes;
}

/** Team visibility follows stored homes even before the screens switch. Classify new sales with the same rule. */
export async function hiddenTeamSales(db: Database, sales: readonly ShiftSale[], now: Date): Promise<Set<number>> {
  const hidden = new Set<number>();
  const ids = [...new Set(sales.map((sale) => sale.transactionId))];
  const missing = new Map<number, number[]>();
  for (const row of await listHandinSalesByIds(db, ids)) {
    if (isTeamHiddenSaleHome(row.home?.home)) hidden.add(row.transactionId);
    if (row.home === null && row.occurredAt.getTime() >= SALE_RULE.since) {
      const day = Math.floor(row.occurredAt.getTime() / DAY_MS) * DAY_MS;
      const group = missing.get(day) ?? [];
      group.push(row.transactionId);
      missing.set(day, group);
    }
  }
  for (const [day, group] of missing) {
    const live = await computeSaleHomes(db, { from: new Date(day), to: new Date(day + DAY_MS), now, slots: registrySlots(db) });
    const visible = new Set(live.answer.sales.flatMap((sale, i) =>
      live.homes[i] !== undefined && !isTeamHiddenSaleHome(live.homes[i].kind) ? [Number(sale.transactionRef)] : []));
    for (const id of group) if (!visible.has(id)) hidden.add(id);
  }
  return hidden;
}

/** How far before the switch a sale can still land on a ruled shift: the PPV's wait for its sender, and a day. */
export const RULED_SALES_LEAD_MS = SALE_RULE.ppvWaitMs + DAY_MS;

/** The first instant a sale whose home may be a ruled work can have. Pure. */
export const ruledSalesFrom = (rule: ScreensRule) => Date.parse(`${rule.from}T00:00:00+03:00`) - RULED_SALES_LEAD_MS;

/** Whether the rule counts a work: a shift from its report date, a look-in from its day. Pure. */
export function ruledWork(rule: ScreensRule | null | undefined, work: { kind: "shift" | "visit"; startedAt: number; endedAt: number }): boolean {
  if (rule === null || rule === undefined) return false;
  return (work.kind === "shift" ? reportDateOfShift(work) : dayOfWork(work)) >= rule.from;
}

/** Whether a sale no shift counts is the rule's to place: one of the switch's day or later. Pure. */
export const ruledSale = (rule: ScreensRule | null | undefined, sale: Pick<ShiftSale, "occurredAt">) =>
  rule !== null && rule !== undefined && moscowDayOf(sale.occurredAt.getTime()) >= rule.from;

/** The pieces of work by login, for `homeCredit`. Pure. */
export function piecesByUser<P extends { userId: number }>(pieces: readonly P[]): Map<number, P[]> {
  const out = new Map<number, P[]>();
  for (const piece of pieces) out.set(piece.userId, [...(out.get(piece.userId) ?? []), piece]);
  return out;
}

/**
 * Where «вне смен» shows what the rule gives no person's shift: a look-in's, the person's with no work of theirs to
 * hold it (`person`: the owner gave it to someone who had no shift then), the page's pot, a PPV waiting for its sender,
 * the owner's decision, nobody's.
 */
export const OUTSIDE_HOMES = ["visit", "person", "pot", "waiting", "decide", "nobody"] as const;
export type OutsideHome = (typeof OUTSIDE_HOMES)[number];

/** The line of a home that names no person; null — a person's (its shares say where). Pure. */
function outsideLineOf(home: Pick<ScreenHome, "kind">): OutsideHome | null {
  switch (home.kind) {
    case "shift":
    case "visit":
      return null;
    case "pot":
    case "waiting":
    case "decide":
      return home.kind;
    default:
      return "nobody";
  }
}

// ─── Whom and what a home credits ────────────────────────────────────────────

/**
 * Whose each login is (the people registry, `person_logins`): a share of a sale is the PERSON's, whichever of their
 * logins worked. A login no person holds is a person of its own.
 */
export interface PeopleLogins {
  /** The login's person: `person:<id>`, or `login:<userId>` for a login no person holds. */
  personOf(userId: number): string;
  /** The person's code in the people registry; null — a login no person holds (or code absent). */
  codeOf(userId: number): string | null;
  /** Every login of the login's person, itself first. */
  loginsOf(userId: number): readonly number[];
  /** The person's name: the registry's, else the login's username, else `hub:<id>`. */
  nameOf(userId: number): string;
  /** The login's own username, else `hub:<id>`. */
  usernameOf(userId: number): string;
}

/** `PeopleLogins` of the registry's rows (`listLoginPeople`). Pure. */
export function peopleLoginsOf(
  rows: ReadonlyArray<{ userId: number; username: string; personId: number | null; personCode?: string | null; displayName: string | null }>,
): PeopleLogins {
  const byLogin = new Map(rows.map((row) => [row.userId, row]));
  const byPerson = new Map<number, number[]>();
  for (const row of rows) if (row.personId !== null) byPerson.set(row.personId, [...(byPerson.get(row.personId) ?? []), row.userId]);
  return {
    personOf: (userId) => {
      const personId = byLogin.get(userId)?.personId ?? null;
      return personId === null ? `login:${userId}` : `person:${personId}`;
    },
    codeOf: (userId) => byLogin.get(userId)?.personCode ?? null,
    loginsOf: (userId) => {
      const personId = byLogin.get(userId)?.personId ?? null;
      return personId === null ? [userId] : [userId, ...(byPerson.get(personId) ?? []).filter((other) => other !== userId)];
    },
    nameOf: (userId) => {
      const row = byLogin.get(userId);
      return row?.displayName ?? row?.username ?? `hub:${userId}`;
    },
    usernameOf: (userId) => byLogin.get(userId)?.username ?? `hub:${userId}`,
  };
}

/** Each login a person of its own, names unknown: for a read with no registry at hand. */
export const LOGINS_ALONE: PeopleLogins = peopleLoginsOf([]);

/**
 * Whose each login is: one read per request, of the reader's realm (sandbox/realm.ts; a test person's logins are the
 * test realm's) — "both" for a read that serves either.
 */
export async function readPeopleLogins(db: Database, realm: "live" | "test" | "both" = "live"): Promise<PeopleLogins> {
  return peopleLoginsOf(await listLoginPeople(db, realm));
}

/** A person's shift or look-in a share may land on, as the screen computed it. */
export interface CreditPiece {
  userId: number;
  work: Pick<ComputedWork, "kind" | "startedAt" | "endedAt" | "salesSince">;
}

/** One share of a person's home and where it lands. */
export interface ShareCredit<P> {
  /** The login the share names. */
  userId: number;
  /** Its person (`PeopleLogins.personOf`). */
  person: string;
  /**
   * The person's work that holds it: the work the rule named, else (it named none) their shift holding the sale by any
   * of their logins. null with `elsewhere` false — no work of theirs counts it (the owner gave it to someone who had no
   * shift then, or the rule named a work the screens' cut does not count): the person's own money of `day`, «вне смен»
   * with their name. null with `elsewhere` — the rule named a work this read does not have (another window's): not
   * this read's.
   */
  piece: P | null;
  elsewhere: boolean;
  /** The sale's report day (shift-rows.ts `reportDateOfSale`): where a share with no work counts. */
  day: string;
  mills: number;
}

/** Whom and what a home credits. */
export interface HomeCredit<P> {
  /** A person's home (a shift or a look-in): each share and where it lands. */
  shares: Array<ShareCredit<P>>;
  /** What no person takes: a home that names no person, whole (its line); the rest of a «моё» below the net (nobody's). */
  outside: { line: OutsideHome; mills: number } | null;
  /** The old count has the sale (an old shift counts it, the switch's first days): the rule credits nothing of it. */
  old: boolean;
}

/**
 * Whom and what a sale's home credits — the one answer every screen counts by («Смены», a person's statistics, the
 * shift review, the morning report): per share, its person, the piece of work of theirs that holds it and its mills;
 * the rest no person takes. Shares, the rest and the old count add up to the net to the mill.
 *
 * `pieces` — the read's works by login; `counts` — whether the rule counts a work (the screens' cut, `ruledWork`; a work
 * it does not count takes nothing: its share is the person's own with no work); `oldCounted` — an old shift counts the
 * sale. The morning report passes no cut: a sale waiting for the owner waits whatever a screen's old count shows. Pure.
 */
export function homeCredit<P extends CreditPiece>(input: {
  home: Pick<ScreenHome, "kind" | "shares">;
  sale: Pick<ShiftSale, "pageLabel" | "occurredAt" | "netMills">;
  pieces: ReadonlyMap<number, readonly P[]>;
  logins: PeopleLogins;
  counts?: (piece: P) => boolean;
  oldCounted?: boolean;
}): HomeCredit<P> {
  const { home, sale, logins } = input;
  if (input.oldCounted === true) return { shares: [], outside: null, old: true };
  const line = outsideLineOf(home);
  if (line !== null) return { shares: [], outside: { line, mills: sale.netMills }, old: false };
  const day = reportDateOfSale(sale.occurredAt.getTime());
  const counts = input.counts ?? (() => true);
  const shares = home.shares.map((share): ShareCredit<P> => {
    // A delivered share is its person's money of its own day (`deliveredLanding`), as `sale_homes` dates it.
    if (share.day !== undefined) return { userId: share.userId, person: logins.personOf(share.userId), piece: null, elsewhere: false, day: share.day, mills: share.mills };
    const land = landShare(share, sale, input.pieces, logins);
    const piece = land.piece !== null && counts(land.piece) ? land.piece : null;
    // A share a report counted stays on the shift holding it only when that shift's report is the one; one a later
    // report counted is its person's money of that report's day, as `sale_homes` dates it (review 2026-12, P1-10).
    if (share.counted !== undefined && !land.elsewhere && (piece === null || piece.work.kind !== "shift" || reportDateOfShift(piece.work) !== share.counted)) {
      return { userId: share.userId, person: logins.personOf(share.userId), piece: null, elsewhere: false, day: share.counted, mills: share.mills };
    }
    return { userId: share.userId, person: logins.personOf(share.userId), piece, elsewhere: land.elsewhere, day, mills: share.mills };
  });
  const rest = sale.netMills - shares.reduce((sum, share) => sum + share.mills, 0);
  return { shares, outside: rest === 0 ? null : { line: "nobody", mills: rest }, old: false };
}

/**
 * The shares of a home that are their person's own money of the sale's day: no work of theirs counts them, and the sale
 * is the rule's by its day (the switch's day or later — a day before it keeps the old count). The same on every screen:
 * a person's row in «Смены», their statistics, the review of their shift that day. Pure.
 */
export function ownMoneyShares<P>(rule: ScreensRule | null | undefined, sale: Pick<ShiftSale, "occurredAt">, credit: HomeCredit<P>): Array<ShareCredit<P>> {
  if (!ruledSale(rule, sale)) return [];
  return credit.shares.filter((share) => share.piece === null && !share.elsewhere);
}

/** Result of landing a share onto a person's work (shared by screens `homeCredit` and `sale_homes` `saleHomeRowOf`). */
export type LandedShare<P> =
  | { kind: "shift"; piece: P; elsewhere: false }
  | { kind: "visit"; piece: P; elsewhere: false }
  | { kind: "holding_shift"; piece: P; elsewhere: false }
  | { kind: "sale_day"; piece: null; elsewhere: false }
  | { kind: "unresolved"; piece: null; elsewhere: true };

/**
 * Where a share lands — ONE pure rule shared by screens (`homeCredit`) and computed homes (`saleHomeRowOf`):
 * - Named `workRef` (`<userId>:<startedAt>`): take the login from `workRef`, verify that login belongs to the share's
 *   person (`logins.personOf`), and find the work of that login at that start (exact start, else containing it — a
 *   look-in that joined a shift moved its start earlier). If the login does not belong to the person or the work is not
 *   found in `pieces`: `unresolved` (`elsewhere: true`, `reportDate: null` in `sale_homes`).
 * - Unnamed `workRef` (`null`, e.g. owner decision/claim naming a login with no work holding the sale): search every
 *   login of the share's person (own login first, then their other logins) for a shift holding the sale ->
 *   `holding_shift`; none -> `sale_day` (proven share without work).
 */
export function landShare<P extends CreditPiece>(
  share: { userId: number; workRef: string | null },
  sale: Pick<ShiftSale, "pageLabel" | "occurredAt">,
  pieces: ReadonlyMap<number, readonly P[]>,
  logins: PeopleLogins,
): LandedShare<P> {
  if (share.workRef !== null) {
    const colon = share.workRef.indexOf(":");
    const workUserId = colon > 0 ? Number(share.workRef.slice(0, colon)) : Number.NaN;
    const start = colon > 0 ? Date.parse(share.workRef.slice(colon + 1)) : Number.NaN;
    if (!Number.isSafeInteger(workUserId) || Number.isNaN(start) || logins.personOf(workUserId) !== logins.personOf(share.userId)) {
      return { kind: "unresolved", piece: null, elsewhere: true };
    }
    const list = pieces.get(workUserId) ?? [];
    const named = list.find((piece) => piece.work.startedAt === start)
      ?? list.find((piece) => piece.work.startedAt <= start && start < piece.work.endedAt);
    if (named === undefined) return { kind: "unresolved", piece: null, elsewhere: true };
    return { kind: named.work.kind, piece: named, elsewhere: false };
  }
  const at = { pageLabel: sale.pageLabel, at: sale.occurredAt.getTime() };
  for (const login of logins.loginsOf(share.userId)) {
    const holding = (pieces.get(login) ?? []).find((piece) => piece.work.kind === "shift" && workHoldsSale(piece.work, at));
    if (holding !== undefined) return { kind: "holding_shift", piece: holding, elsewhere: false };
  }
  return { kind: "sale_day", piece: null, elsewhere: false };
}
