import {
  countAuthoredSendsByMinute, countSendsOfSpans, inOneStatement, listActiveSaleDecisions, listAllAutomatedTexts,
  listChatterActivityMinutes, listCurrentReportsOfSales, listHandinSalesByIds, listLoginNames, listLoginPeople, listMinutesOfSpans, listOwnerLoginIds,
  listPagesByLabels, listPersonDayLineRows, listPersonLoginLinks, listPersonScheduleSlotRows, listPersonWorkingPageIds, listReportedShiftWindows,
  listSaleClaims, listSaleDeliveries, listSaleFacts, listSaleHomes, listSaleLastWriters, listSalePages, listShiftSales, listShiftSalesWithHomes,
  readSaleRuleSwitch,
  type Database, type PackedActivity, type ReportedShiftWindow, type SaleFacts,
  type SaleHomeRow, type SaleRuleSwitch, type ShiftSale, type ShiftSalesInput, type StoredSaleHome,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import { SALE_LAST_WRITER_HOURS } from "./chatter-shifts.ts";
import { readWorkAround, type WorkAround } from "./chatter-work.ts";
import { registrySlots, type SaleSlotProvider } from "./schedule-slots.ts";
import { runReads } from "./together.ts";

/**
 * What the parts of one answer read of the same things. Everyone's work, whose the sales are and the people's schedule each
 * read for themselves: the names, the logins, the activity around a moment, the sales, their facts. Whoever makes an answer
 * of several of them hands them one `OneAnswer`: each thing is then asked once, and all of them are told the same.
 * Everybody else reads as ever, each by themselves (`plainReads`).
 */
export interface AnswerReads {
  workAround(): Promise<WorkAround>;
  /** The owner's logins. */
  owners(): Promise<ReadonlySet<number>>;
  /** The people registry's schedule (schedule-slots.ts). */
  slots: SaleSlotProvider;
  loginPeople(): ReturnType<typeof listLoginPeople>;
  salePages(): ReturnType<typeof listSalePages>;
  automatedTexts(): Promise<string[]>;
  /** The handed-in shifts of these logins over the window (`listReportedShiftWindows`). */
  reportedShifts(input: { userIds: readonly number[]; from: Date; to: Date }): Promise<Map<number, ReportedShiftWindow[]>>;
  /** The minutes and the messages by minute in [from, to) on every page: everyone's, one login's or some logins'. */
  activity(input: ActivityWindow): Promise<Activity>;
  shiftSales(input: ShiftSalesInput): Promise<ShiftSale[]>;
  /** The stored homes over the time of these sales, other sales' among them. */
  storedHomes(sales: readonly SaleMoment[]): Promise<Array<Pick<SaleHomeRow, "transactionId" | "occurredAt" | "home" | "reason" | "shares">>>;
  /** The stored home's kind of each of these sales; null — none yet. */
  homeKinds(sales: readonly SaleMoment[]): Promise<Array<SaleMoment & { home: string | null }>>;
  /** The facts of these sales for the rule: `writers` may be left empty (`listSaleFacts` with `originsOnly`). */
  saleFacts(transactionIds: readonly number[]): Promise<SaleFacts[]>;
  /** Who last wrote to the fan in the SALE_LAST_WRITER_HOURS before each of these sales, the owner passed over; nobody — left out. */
  lastWriters(sales: readonly ShiftSale[]): Promise<Map<number, number>>;
  decisions(transactionIds: readonly number[]): ReturnType<typeof listActiveSaleDecisions>;
  reports(transactionIds: readonly number[]): ReturnType<typeof listCurrentReportsOfSales>;
  claims(transactionIds: readonly number[]): ReturnType<typeof listSaleClaims>;
  deliveries(transactionIds: readonly number[]): ReturnType<typeof listSaleDeliveries>;
}

export interface ActivityWindow {
  from: Date;
  to: Date;
  userId?: number | undefined;
  userIds?: readonly number[] | undefined;
}

/** A login's page may come in parts. */
export interface Activity {
  minutes: PackedActivity[];
  sends: PackedActivity[];
}

type SaleMoment = Pick<ShiftSale, "transactionId" | "occurredAt">;

/** Each read by itself. `inTurn` — `db` is a transaction, one connection: no two at once. */
export function plainReads(db: Database, inTurn: boolean): AnswerReads {
  return {
    workAround: () => readWorkAround(db, inTurn),
    owners: () => listOwnerLoginIds(db),
    slots: registrySlots(db),
    loginPeople: () => listLoginPeople(db),
    salePages: () => listSalePages(db),
    automatedTexts: () => listAllAutomatedTexts(db),
    reportedShifts: (input) => listReportedShiftWindows(db, input),
    activity: async ({ from, to, userId, userIds }) => {
      const read = { from, to, pages: "all" as const, ...(userId === undefined ? {} : { userId }), ...(userIds === undefined ? {} : { userIds }) };
      const [minutes, sends] = await runReads<[PackedActivity[], PackedActivity[]]>(inTurn, [
        () => listChatterActivityMinutes(db, read), () => countAuthoredSendsByMinute(db, read),
      ]);
      return { minutes, sends };
    },
    shiftSales: (input) => listShiftSales(db, input),
    storedHomes: async (sales) => {
      if (sales.length === 0) return [];
      const { first, last } = spanOf(sales);
      return await listSaleHomes(db, { from: new Date(first), to: new Date(last + 1) });
    },
    homeKinds: async (sales) => (await listHandinSalesByIds(db, sales.map((sale) => sale.transactionId)))
      .map(({ transactionId, occurredAt, home }) => ({ transactionId, occurredAt, home: home?.home ?? null })),
    saleFacts: (transactionIds) => listSaleFacts(db, { transactionIds, originsOnly: true }),
    lastWriters: (sales) => listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(sales) }),
    decisions: (transactionIds) => listActiveSaleDecisions(db, transactionIds),
    reports: (transactionIds) => listCurrentReportsOfSales(db, transactionIds),
    claims: (transactionIds) => listSaleClaims(db, { transactionIds, limit: null }),
    deliveries: (transactionIds) => listSaleDeliveries(db, { transactionIds }),
  };
}

/** The sales with a fan, as `listSaleLastWriters` asks for them. Pure. */
export function lastWriterQuery(sales: readonly ShiftSale[]): Array<{ transactionId: number; pageId: number; fanRef: string; at: Date }> {
  return sales.flatMap((sale) => (sale.fanRef === null ? [] : [{ transactionId: sale.transactionId, pageId: sale.pageId, fanRef: sale.fanRef, at: sale.occurredAt }]));
}

const spanOf = (sales: readonly SaleMoment[]) => {
  const times = sales.map((sale) => sale.occurredAt.getTime());
  return { first: Math.min(...times), last: Math.max(...times) };
};

const MINUTE_MS = 60_000;

/** The time an answer is about: what its parts read of the time around it is asked for together. */
export interface AnswerSpan {
  now: Date;
  /** Schedules and handed-in shifts, of every window of the answer. */
  around: { from: Date; to: Date };
  /** Everyone's activity up to now, asked for before anyone says they want it; null — nobody may. */
  activityFrom: Date | null;
  /** The sales of every page. */
  sales: { from: Date; to: Date };
}

/** The lists every part of an answer names things by: a few hundred short rows, in one statement. */
interface Directory {
  around: WorkAround;
  pages: Awaited<ReturnType<typeof listPagesByLabels>>;
  loginPeople: Awaited<ReturnType<typeof listLoginPeople>>;
  salePages: Awaited<ReturnType<typeof listSalePages>>;
  automatedTexts: string[];
  ruleSwitch: SaleRuleSwitch;
  reportedShifts: ReadonlyMap<number, readonly ReportedShiftWindow[]>;
}

interface AskedFacts {
  ids: Set<number>;
  read: Promise<Map<number, SaleFacts>>;
}

interface CoveredSales {
  sales: ShiftSale[];
  byId: ReadonlyMap<number, ShiftSale & { home: StoredSaleHome | null }>;
}

/**
 * One answer's reads of `db`, each thing asked once:
 *
 * - the names, the logins, the schedule, the switch — one statement;
 * - the activity up to a moment that was read already is cut out of what is known, or only what is before it is read;
 * - the sales with their homes — one window of every page, every narrower one a cut of it; what the reports, the claims and
 *   the decisions say of them is asked for all of them at once;
 * - a sale's facts, once, for all the parts that ask in one turn of the loop together.
 *
 * It lives as long as the answer, so nothing in it is older than the question: the next one reads everything again. `db` sees
 * one moment (`withReadSnapshot`), so what is known already and what is read later agree. What the answers of this hold is
 * shared by its parts: nobody changes a row.
 */
export class OneAnswer implements AnswerReads {
  readonly #db: Database;
  readonly #span: AnswerSpan;
  readonly #directory: Promise<Directory>;
  readonly #sales: Promise<CoveredSales>;
  /** Everyone's activity by window; `from` — its first minute's number since the epoch. */
  readonly #activity: Array<{ from: number; to: number; read: Promise<Activity> }> = [];
  readonly #facts = new Map<number, Promise<SaleFacts | null>>();
  /** The sales whose facts are asked for with the next statement. */
  #asking: AskedFacts | null = null;
  #said: ReturnType<OneAnswer["readSaid"]> | null = null;
  #reports: ReturnType<typeof listCurrentReportsOfSales> | null = null;

  constructor(db: Database, span: AnswerSpan) {
    this.#db = db;
    this.#span = span;
    this.#directory = awaited(this.readDirectory());
    this.#sales = awaited(this.readSales());
    const { activityFrom, now } = span;
    if (activityFrom !== null) awaited(this.everyonesActivity(activityFrom.getTime(), now.getTime()));
  }

  private async readDirectory(): Promise<Directory> {
    const { from, to } = this.#span.around;
    const days = { from: moscowDayOfMs(from.getTime()), to: moscowDayOfMs(to.getTime()) };
    const [pages, usernames, owners, standing, dayLines, logins, working, loginPeople, salePages, automatedTexts, ruleSwitch, reportedShifts] = await inOneStatement(this.#db, [
      (db) => listPagesByLabels(db, "all"), listLoginNames, listOwnerLoginIds,
      (db) => listPersonScheduleSlotRows(db), (db) => listPersonDayLineRows(db, days), (db) => listPersonLoginLinks(db), listPersonWorkingPageIds,
      listLoginPeople, listSalePages, listAllAutomatedTexts, readSaleRuleSwitch,
      (db) => listReportedShiftWindows(db, { userIds: "all", from, to }),
    ]);
    return {
      around: {
        labels: new Map(pages.map((page) => [page.id, page.label])), usernames, owners,
        schedule: { standing, logins, working, days: { ...days, rows: dayLines } },
      },
      pages, loginPeople, salePages, automatedTexts, ruleSwitch, reportedShifts,
    };
  }

  private async readSales(): Promise<CoveredSales> {
    const rows = await listShiftSalesWithHomes(this.#db, { pageIds: "all", ...this.#span.sales });
    return { sales: rows.map(({ home: _, ...sale }) => sale), byId: new Map(rows.map((sale) => [sale.transactionId, sale])) };
  }

  private async readSaid() {
    const ids = [...(await this.#sales).byId.keys()];
    const [decisions, claims, deliveries] = await inOneStatement(this.#db, [
      (db) => listActiveSaleDecisions(db, ids), (db) => listSaleClaims(db, { transactionIds: ids, limit: null }), (db) => listSaleDeliveries(db, { transactionIds: ids }),
    ]);
    return { decisions, claims, deliveries };
  }

  async workAround(): Promise<WorkAround> {
    return (await this.#directory).around;
  }

  async owners(): Promise<ReadonlySet<number>> {
    return (await this.workAround()).owners;
  }

  readonly slots: SaleSlotProvider = {
    slotsFor: async (window) => registrySlots(this.#db, (await this.workAround()).schedule).slotsFor(window),
  };

  async loginPeople() {
    return (await this.#directory).loginPeople;
  }

  async salePages() {
    return (await this.#directory).salePages;
  }

  async automatedTexts() {
    return (await this.#directory).automatedTexts;
  }

  async ruleSwitch(): Promise<SaleRuleSwitch> {
    return (await this.#directory).ruleSwitch;
  }

  /** The pages of these labels, in the order of the labels. */
  async pagesOf(labels: readonly string[]): Promise<Directory["pages"]> {
    const { pages } = await this.#directory;
    return labels.flatMap((label) => pages.filter((page) => page.label === label));
  }

  async reportedShifts(input: { userIds: readonly number[]; from: Date; to: Date }): Promise<Map<number, ReportedShiftWindow[]>> {
    const [from, to] = [input.from.getTime(), input.to.getTime()];
    const { around } = this.#span;
    if (from < around.from.getTime() || to > around.to.getTime()) return await listReportedShiftWindows(this.#db, input);
    const { reportedShifts } = await this.#directory;
    const out = new Map<number, ReportedShiftWindow[]>();
    for (const userId of input.userIds) {
      const windows = reportedShifts.get(userId)?.filter((one) => one.startedAt < to && one.endedAt > from) ?? [];
      if (windows.length > 0) out.set(userId, windows);
    }
    return out;
  }

  async activity(input: ActivityWindow): Promise<Activity> {
    const { from, to, userId, userIds } = input;
    if (userId !== undefined) {
      const spans = [{ userId, from, to }];
      const [minutes, sends] = await Promise.all([listMinutesOfSpans(this.#db, spans), countSendsOfSpans(this.#db, spans)]);
      return { minutes, sends };
    }
    if (userIds !== undefined || to.getTime() - from.getTime() < MINUTE_MS) return await plainReads(this.#db, false).activity(input);
    return await this.everyonesActivity(from.getTime(), to.getTime());
  }

  /**
   * Everyone's activity in [from, to). A minute is a row of its own and the messages are counted by the minute, so windows
   * meet at a whole one: what is not read yet is read up to where a window read already begins; of a wider window its part
   * is taken. A window that begins within a minute reads the messages of the rest of that minute by themselves.
   */
  private async everyonesActivity(from: number, to: number): Promise<Activity> {
    const db = this.#db;
    const whole = Math.ceil(from / MINUTE_MS);
    const part = whole * MINUTE_MS === from ? [] : countAuthoredSendsByMinute(db, { from: new Date(from), to: new Date(whole * MINUTE_MS), pages: "all" });
    const ending = this.#activity.filter((one) => one.to === to).sort((a, b) => a.from - b.from);
    let known = ending.filter((one) => one.from <= whole).at(-1);
    if (known === undefined) {
      const later = ending[0];
      const window = { from: new Date(whole * MINUTE_MS), to: new Date(later === undefined ? to : later.from * MINUTE_MS), pages: "all" as const };
      const read = Promise.all([listChatterActivityMinutes(db, window), countAuthoredSendsByMinute(db, window), later?.read])
        .then(([minutes, sends, after]): Activity => (after === undefined ? { minutes, sends } : { minutes: [...minutes, ...after.minutes], sends: [...sends, ...after.sends] }));
      this.#activity.push(known = { from: whole, to, read });
    }
    const [{ minutes, sends }, before] = await Promise.all([known.read, part]);
    if (known.from === whole) return { minutes, sends: [...before, ...sends] };
    return {
      minutes: since(minutes, (packed) => packed.filter((minute) => minute >= whole * 2)),
      sends: [...before, ...since(sends, (packed) => packed.filter((_, at) => packed[at - at % 2]! >= whole))],
    };
  }

  async shiftSales(input: ShiftSalesInput): Promise<ShiftSale[]> {
    const [from, to] = [input.from.getTime(), input.to.getTime()];
    if (!this.covers(from, to)) return await listShiftSales(this.#db, input);
    const pages = input.pageIds === "all" ? null : new Set(input.pageIds);
    const fans = input.fanIds === undefined ? null : new Set(input.fanIds);
    return (await this.#sales).sales.filter((sale) => {
      const at = sale.occurredAt.getTime();
      return at >= from && at < to && (pages === null || pages.has(sale.pageId)) && (fans === null || (sale.fanId !== null && fans.has(sale.fanId)));
    });
  }

  private covers(from: number, to: number): boolean {
    return from >= this.#span.sales.from.getTime() && to <= this.#span.sales.to.getTime();
  }

  /** These sales as they are covered; null — one of them is not. */
  private async covered(sales: readonly SaleMoment[]) {
    const { byId } = await this.#sales;
    const rows = [];
    for (const sale of sales) {
      const row = byId.get(sale.transactionId);
      if (row === undefined) return null;
      rows.push(row);
    }
    return rows;
  }

  async storedHomes(sales: readonly SaleMoment[]) {
    const rows = await this.covered(sales);
    if (rows === null) return await plainReads(this.#db, false).storedHomes(sales);
    if (rows.length === 0) return [];
    const { first, last } = spanOf(sales);
    return rows.flatMap(({ transactionId, home }) => (home === null || home.occurredAt.getTime() < first || home.occurredAt.getTime() > last
      ? [] : [{ transactionId, ...home }])).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
  }

  async homeKinds(sales: readonly SaleMoment[]) {
    const rows = await this.covered(sales);
    if (rows === null) return await plainReads(this.#db, false).homeKinds(sales);
    return rows.map(({ transactionId, occurredAt, home }) => ({ transactionId, occurredAt, home: home?.home ?? null }));
  }

  async saleFacts(transactionIds: readonly number[]): Promise<SaleFacts[]> {
    const ids = [...new Set(transactionIds)];
    for (const id of ids) {
      if (this.#facts.has(id)) continue;
      this.#asking ??= this.askTogether();
      this.#asking.ids.add(id);
      this.#facts.set(id, awaited(this.#asking.read.then((facts) => facts.get(id) ?? null)));
    }
    return (await Promise.all(ids.map((id) => this.#facts.get(id)!))).filter((fact) => fact !== null);
  }

  private askTogether(): AskedFacts {
    const ids = new Set<number>();
    const read = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      this.#asking = null;
      return new Map((await listSaleFacts(this.#db, { transactionIds: [...ids] })).map((fact) => [fact.transactionId, fact]));
    });
    return { ids, read };
  }

  async lastWriters(sales: readonly Pick<ShiftSale, "transactionId">[]): Promise<Map<number, number>> {
    const facts = await this.saleFacts(sales.map((sale) => sale.transactionId));
    return new Map(facts.flatMap((fact) => (fact.lastWriter === null ? [] : [[fact.transactionId, fact.lastWriter] as const])));
  }

  /** What is said of the covered sales, these among them; null — one of these is not (or none is asked of). */
  private async saidOf(transactionIds: readonly number[]) {
    const { byId } = await this.#sales;
    return transactionIds.length > 0 && transactionIds.every((id) => byId.has(id)) ? await (this.#said ??= awaited(this.readSaid())) : null;
  }

  async decisions(transactionIds: readonly number[]) {
    const said = await this.saidOf(transactionIds);
    if (said === null) return await listActiveSaleDecisions(this.#db, transactionIds);
    const wanted = new Set(transactionIds);
    return new Map([...said.decisions].filter(([id]) => wanted.has(id)));
  }

  async claims(transactionIds: readonly number[]) {
    const said = await this.saidOf(transactionIds);
    if (said === null) return await listSaleClaims(this.#db, { transactionIds, limit: null });
    const wanted = new Set<number | null>(transactionIds);
    return said.claims.filter((claim) => wanted.has(claim.transactionId));
  }

  async deliveries(transactionIds: readonly number[]) {
    const said = await this.saidOf(transactionIds);
    if (said === null) return await listSaleDeliveries(this.#db, { transactionIds });
    const wanted = new Set<number | null>(transactionIds);
    return said.deliveries.filter((delivery) => wanted.has(delivery.decision.transactionId));
  }

  /** Every report's lines are looked through whatever sales are asked of: they are asked of all the covered ones at once. */
  async reports(transactionIds: readonly number[]) {
    if (transactionIds.length === 0) return [];
    const { byId } = await this.#sales;
    if (!transactionIds.every((id) => byId.has(id))) return await listCurrentReportsOfSales(this.#db, transactionIds);
    const wanted = new Set<number | null>(transactionIds);
    return (await (this.#reports ??= awaited(listCurrentReportsOfSales(this.#db, [...byId.keys()]))))
      .filter((report) => report.lines.some((line) => wanted.has(line.transactionId)));
  }
}

/** A read begun before anyone waits for it: its failure is told to whoever does. */
export function awaited<T extends Promise<unknown>>(read: T): T {
  read.catch(() => undefined);
  return read;
}

/** What is left of the rows, `cut` of each one's minutes; a row with nothing left is none. Pure. */
const since = (rows: readonly PackedActivity[], cut: (packed: readonly number[]) => number[]): PackedActivity[] =>
  rows.map((row) => ({ ...row, packed: cut(row.packed) })).filter((row) => row.packed.length > 0);
