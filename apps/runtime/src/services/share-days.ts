import { SALE_FACTS_FIX_FROM, listLoginPeople, listSaleDeliveries, type CurrentReport, type Database, type SaleDeliveryState, type SaleHomeShareDaySource } from "@agency_hub_core/db";
import { moscowDayOf, shiftReportDay } from "@agency_hub_core/look";

/**
 * Whose a share of a sale is and of which day: a decision's delivery, the report whose line counts it, the logins of one
 * person. One answer for `sale_homes` (sale-homes.ts), the screens (sale-rule-screens.ts) and Workboard's row of a sale
 * (workboard/kinds/sale.ts).
 */

/**
 * The Moscow day a sale is reported on when no work of a person holds it (the owner gave it to someone with no shift
 * then): the report date of its instant, its Moscow day. Pure.
 */
export const reportDateOfSale = (at: number): string => shiftReportDay(at, at);

/** Whether the report that counts a share dates it: since the day the facts of a home are fixed ones (`SALE_FACTS_FIX_FROM`). */
export const datedByReport = (saleAt: number): boolean => moscowDayOf(saleAt) >= SALE_FACTS_FIX_FROM;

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

/** A handed-in report's line that counts a sale: whose report it is, its shift and its report day. */
export interface CountedLine {
  userId: number;
  shiftId: number;
  reportDate: string;
}

/**
 * The lines of the reports' newest versions that count each sale, by sale: the same lines a version delivers
 * (`insertHandinVersion`): an amount above zero and no other report of the person holding it. Pure.
 */
export function countedLinesOf(reports: ReadonlyArray<Pick<CurrentReport, "userId" | "shiftId" | "reportDate" | "lines">>): Map<number, CountedLine[]> {
  const out = new Map<number, CountedLine[]>();
  for (const report of reports) {
    for (const line of report.lines) {
      if (line.transactionId === null || !(line.amountMills > 0) || line.alreadyIn != null) continue;
      const list = out.get(line.transactionId) ?? [];
      list.push({ userId: report.userId, shiftId: report.shiftId, reportDate: report.reportDate });
      out.set(line.transactionId, list);
    }
  }
  return out;
}

/**
 * The one report of the share's person (by any of their logins) whose line counts the sale; null — none, or reports
 * of different shifts or days that both count it (then the share keeps its work's day). Pure.
 */
export function countedReportOf(lines: readonly CountedLine[] | undefined, logins: readonly number[]): CountedLine | null {
  const own = (lines ?? []).filter((line) => logins.includes(line.userId));
  const distinct = new Map(own.map((line) => [`${line.shiftId}|${line.reportDate}`, line]));
  return distinct.size === 1 ? [...distinct.values()][0]! : null;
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

/** Whose each login is: one read per request. */
export async function readPeopleLogins(db: Database): Promise<PeopleLogins> {
  return peopleLoginsOf(await listLoginPeople(db));
}
