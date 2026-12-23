import { saleGaps } from "./send-coverage.ts";
import { CHATTER_SHIFT_END_IDLE_MINUTES, type AgentTeamSale, type AgentTeamSalesResponse, type AgentTeamWork } from "@agency_hub_core/contracts";
import {
  completeSaleHomeRefreshDue,
  deleteVanishedSaleHomesInWindow,
  listActiveSaleDecisions,
  listCurrentHandinVersions,
  listCurrentReportsOfSales,
  listHandinsOfShifts,
  listLoginPeople,
  listPostPotCodes,
  listSaleClaims,
  listSaleHomeRefreshDue,
  listShiftRows,
  listUserLeaveFacts,
  listSalePages,
  lockSaleHomeRefreshDay,
  readSaleHomeRefreshGeneration,
  upsertSaleHomes,
  versionReportDate,
  SALE_FACTS_FIX_FROM,
  type CurrentReport,
  type Database,
  type SaleHomeRow,
  type SaleHomeShareDaySource,
  type SaleHomeShareRow,
  type ShiftRowRecord,
  type UserLeaveFacts,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { noteUnaskedDay } from "../workboard/days.ts";
import { readAsProjector } from "../workboard/read.ts";
import { readAgentTeamSalesFacts, type AgentTeamSalesFacts, type OngoingWork } from "./agent-team-sales.ts";
import { dayOfWork, moscowDayOf } from "./chatter-shifts.ts";
import { ruleDecisionOf, ruleMarksOf, type ClaimView, type ReportView } from "./sale-claim-rules.ts";
import {
  LOGINS_ALONE,
  deliveredLanding,
  landShare,
  peopleLoginsOf,
  piecesByUser,
  readShareDeliveries,
  shareDeliveryKey,
  type CreditPiece,
  type PeopleLogins,
  type ShareDelivery,
} from "./sale-rule-screens.ts";
import {
  SALE_RULE,
  homesOfSales,
  type RuleMark,
  type RuleSale,
  type RuleWork,
  type SaleHome,
  type SaleRuleConfig,
} from "./sale-rule.ts";
import { NO_SLOTS, registrySlots, type SaleSlotProvider } from "./schedule-slots.ts";
import { reportDateOfSale, reportDateOfShift } from "./shift-rows.ts";
import { together } from "./together.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";
import { soloPageSuggestions } from "./page-workers.ts";
import { reconcilePotsOfDay } from "./pots.ts";

/**
 * Whose each sale is, kept current in `sale_homes` (0380) and served to downstream consumers on
 * `GET /api/v1/agent/sale-homes/feed` (0441). The facts are read by `readAgentTeamSales`, the rule is `sale-rule.ts`,
 * and where each share lands is `landShare` (`sale-rule-screens.ts`) — the same pure landing function screens use.
 *
 * One per-day advisory-locked refresh handler (`refreshSaleHomesForDay`) drives every refresh path:
 *  - Workboard's days (workboard/days.ts, the switch `workboardRows`): the day an input changed, within seconds. In shadow:
 *    the three passes below go on as before and tell `wb_audit` of a day whose change left no mark (`missed_mark`);
 *  - `SALE_HOMES_DUE_QUEUE` (every 5 minutes): drains `sale_home_refresh_due` populated in-transaction by input writers;
 *  - `SALE_HOMES_QUEUE` (hourly): refreshes this Moscow week and the previous week plus any queued days;
 *  - `SALE_HOMES_SWEEP_QUEUE` (nightly): refreshes every Moscow day from `SALE_RULE.since` through today;
 *  - `sale-homes:refresh` CLI and immediate post-decision refreshes (`refreshSaleHomes`).
 */

const DAY_MS = 86_400_000;

export { SALE_FACTS_FIX_FROM };

// The registry's slots as the rule reads them: schedule-slots.ts's (a leaf, the cut of a shift reads them too), under
// the names their importers know.
export { NO_SLOTS, registrySlots, ruleSlotsOf, type SaleSlotProvider } from "./schedule-slots.ts";

/**
 * When a user left the team, null — still in it: the first of their login disabled, deleted, and their person in the
 * registry `left` — from the Moscow midnight of `left_on`, or, the day unknown, from when the registry came to say so.
 * A login with no person: its own end alone, as before the registry. Pure.
 */
export function leftAtOf(facts: Omit<UserLeaveFacts, "userId">): number | null {
  const person = facts.personLeft === null
    ? null
    : facts.personLeft.leftOn !== null ? Date.parse(`${facts.personLeft.leftOn}T00:00:00+03:00`) : facts.personLeft.recordedAt.getTime();
  const all = [facts.disabledAt?.getTime() ?? null, facts.deletedAt?.getTime() ?? null, person].filter((at): at is number => at !== null);
  return all.length === 0 ? null : Math.min(...all);
}

/** When each of the users left the team (absent — still in it). */
export async function usersLeftAt(db: Database, userIds: readonly number[]): Promise<Map<number, number>> {
  const left = new Map<number, number>();
  for (const facts of await listUserLeaveFacts(db, userIds)) {
    const at = leftAtOf(facts);
    if (at !== null) left.set(facts.userId, at);
  }
  return left;
}

/**
 * The works of an answer as the rule reads them. `pageIds` — the pages' ids by label: given, each work names the pages it
 * holds sales of (a PPV's sender's shift takes it only on a page of the sale's model). Pure.
 */
export function ruleWorksOf(works: readonly AgentTeamWork[], pageIds?: ReadonlyMap<string, number>): RuleWork[] {
  return works.map((work) => ({
    ref: work.ref, userId: work.userId, kind: work.kind, startedAt: Date.parse(work.startedAt), endedAt: Date.parse(work.endedAt),
    ...(pageIds === undefined ? {} : {
      pageIds: work.pages.flatMap((page) => {
        const id = page.salesFrom === null ? undefined : pageIds.get(page.pageLabel);
        return id === undefined ? [] : [id];
      }),
    }),
  }));
}

/** The works of an answer as `CreditPiece` grouped by login, for `landShare`. Pure. */
export function workPiecesOf(works: readonly AgentTeamWork[]): Map<number, CreditPiece[]> {
  return piecesByUser(works.map((work): CreditPiece => ({
    userId: work.userId,
    work: {
      kind: work.kind,
      startedAt: Date.parse(work.startedAt),
      endedAt: Date.parse(work.endedAt),
      salesSince: new Map(
        work.pages.flatMap((page) => (page.salesFrom === null ? [] : [[page.pageLabel, Date.parse(page.salesFrom)] as const])),
      ),
    },
  })));
}

/**
 * What people said of a sale and what the owner decided, as the rule's inputs (package G): the statements of handed-in
 * reports and the claims' answers (`marks`), the owner's decision (`resolution`, `claimedBy`, «никому», a pot).
 */
export interface SaleRuleInput {
  marks: RuleMark[];
  resolution: Array<{ userId: number; percent: number }> | null;
  claimedBy: number | null;
  ownerNobody: boolean;
  ownerPot: string | null;
}

/**
 * The rule's inputs of the sales named, by sale ref: the newest versions of the reports holding them, their claims and
 * the owner's active decisions. A sale nobody said anything of and the owner never decided has none. `reports` — those
 * newest versions themselves (where a share's report day is read, `countedLinesOf`). `options.read` — the decisions and the
 * reports of exactly these sales, read already.
 */
export async function saleRuleInputs(
  db: Database,
  transactionIds: readonly number[],
  options: { ignoreDecisionsOf?: readonly number[]; read?: Pick<AgentTeamSalesFacts, "decisions" | "reports"> } = {},
): Promise<{ inputs: Map<string, SaleRuleInput>; reports: CurrentReport[] }> {
  if (transactionIds.length === 0) return { inputs: new Map(), reports: [] };
  const [reports, claimRows, stored] = await together(db, [
    async () => options.read?.reports ?? await listCurrentReportsOfSales(db, transactionIds),
    () => listSaleClaims(db, { transactionIds }),
    async () => options.read?.decisions ?? await listActiveSaleDecisions(db, transactionIds),
  ]);
  // «По правилу» closes these sales' open questions too: the rule is read as it stands once they are closed.
  const ignored = new Set(options.ignoreDecisionsOf ?? []);
  const claims = claimRows
    .filter((claim) => !(claim.transactionId !== null && ignored.has(claim.transactionId) && (claim.state === "owner" || claim.state === "asked")));
  const decisions = new Map(stored);
  // The rule as if these sales' decisions were not there («По правилу» over a move or a verdict reads it so).
  for (const id of options.ignoreDecisionsOf ?? []) decisions.delete(id);
  const views: ReportView[] = reports.map((report) => ({
    handinId: report.handinId, shiftId: report.shiftId, userId: report.userId, version: report.version, submittedAt: report.submittedAt.getTime(), lines: report.lines,
  }));
  const marks = ruleMarksOf({ reports: views, claims: claims as readonly ClaimView[] });
  const out = new Map<string, SaleRuleInput>();
  const wanted = new Set(transactionIds);
  for (const [sale, list] of marks) {
    if (!wanted.has(sale)) continue;
    out.set(String(sale), { marks: list, resolution: null, claimedBy: null, ownerNobody: false, ownerPot: null });
  }
  for (const [sale, decision] of decisions) {
    const input = out.get(String(sale)) ?? { marks: [], resolution: null, claimedBy: null, ownerNobody: false, ownerPot: null };
    out.set(String(sale), { ...input, ...ruleDecisionOf(decision) });
  }
  return { inputs: out, reports };
}

/**
 * The sales of an answer as the rule reads them. `pageIds` — the pages' ids by label; `leftAt` — when each person left
 * the team; `claimedBy` — the owner's claims by sale; `inputs` — what people said and the owner decided (package G),
 * which replace the answer's marks and split (the old shift-report tables, empty) when given. Pure.
 */
export function ruleSalesOf(
  sales: readonly AgentTeamSale[],
  options: {
    pageIds: ReadonlyMap<string, number>;
    leftAt: ReadonlyMap<number, number>;
    claimedBy?: ReadonlyMap<string, number>;
    inputs?: ReadonlyMap<string, SaleRuleInput>;
  },
): RuleSale[] {
  return sales.map((sale) => {
    const base = ruleSaleOf(sale, options);
    if (options.inputs === undefined) return base;
    const input = options.inputs.get(sale.transactionRef);
    if (input === undefined) return { ...base, marks: [], resolution: null };
    return {
      ...base,
      marks: input.marks,
      resolution: input.resolution,
      claimedBy: input.claimedBy ?? base.claimedBy,
      ownerNobody: input.ownerNobody,
      ownerPot: input.ownerPot,
    };
  });
}

function ruleSaleOf(
  sale: AgentTeamSale,
  options: { pageIds: ReadonlyMap<string, number>; leftAt: ReadonlyMap<number, number>; claimedBy?: ReadonlyMap<string, number> },
): RuleSale {
  return ({
    ref: sale.transactionRef,
    pageId: options.pageIds.get(sale.pageLabel) ?? null,
    kind: sale.kind,
    netMills: sale.netMills,
    occurredAt: Date.parse(sale.occurredAt),
    holders: sale.holders,
    ppvSender: sale.ppvSender === null
      ? null
      : { userId: sale.ppvSender.userId, role: sale.ppvSender.role, leftAt: options.leftAt.get(sale.ppvSender.userId) ?? null },
    postTip: sale.postTip,
    campaign: sale.campaign,
    lastWriter: sale.lastWriterUserId,
    marks: sale.marks.map((mark) => ({
      userId: mark.userId, mark: mark.mark, shareWith: mark.shareWithUserId, ownAmountMills: mark.amountMills, confirmed: mark.confirmed,
    })),
    resolution: sale.resolution,
    claimedBy: options.claimedBy?.get(sale.transactionRef) ?? null,
  });
}

/** The moment the answer's works are known up to: a PPV whose wait runs past it still waits (as the ledger reads it). Pure. */
export const ruleNowOf = (answer: Pick<AgentTeamSalesResponse, "workTo">) => Date.parse(answer.workTo);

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

function findShiftRowForPiece(shiftRows: readonly ShiftRowRecord[], piece: CreditPiece): ShiftRowRecord | undefined {
  return shiftRows.find((one) => one.userId === piece.userId && (one.state === "going" || one.state === "closed")
    && one.startedAt.getTime() <= piece.work.startedAt && piece.work.startedAt <= one.endedAt.getTime());
}

/**
 * The row of a sale's home, enriching every share with `personCode`, `reportDate`, and `daySource` via the exact same
 * `landShare` function screens use (`homeCredit`). Pure.
 */
export function saleHomeRowOf(input: {
  sale: Pick<AgentTeamSale, "transactionRef" | "pageLabel" | "occurredAt" | "netMills">;
  home: SaleHome;
  pageId: number;
  pieces: ReadonlyMap<number, readonly CreditPiece[]>;
  logins?: PeopleLogins;
  shiftRows: readonly ShiftRowRecord[];
  /** Submitted shift hand-ins' current `versionReportDate`, keyed by `shiftId`. */
  handedInDates?: ReadonlyMap<number, string>;
  /** The deliveries of the sale's active decision, by sale and recipient (`shareDeliveryKey`): a delivered share's day is theirs. */
  deliveries?: ReadonlyMap<string, ShareDelivery>;
  /**
   * The report lines counting each sale (`countedLinesOf`): from `SALE_FACTS_FIX_FROM` a share its person's work holds
   * (a shift, a look-in, or none: the sale's day) lands on the day of the one report of its person whose line counts the
   * sale, whichever shift that report is of; none or several disagreeing — its work's own day. `shiftId` stays the shift
   * that holds the share (a «долёт» into another shift's report is still that shift's sale: the draft of the report
   * that took it keeps it «added»). Before that day the shift's handed-in date, as computed then.
   */
  counted?: ReadonlyMap<number, readonly CountedLine[]>;
  rule: SaleRuleConfig;
}): SaleHomeRow {
  const { sale, home } = input;
  const logins = input.logins ?? LOGINS_ALONE;
  const occurredAt = new Date(sale.occurredAt);
  const handedInDates = input.handedInDates ?? new Map<number, string>();
  const byCountedLine = moscowDayOf(occurredAt.getTime()) >= SALE_FACTS_FIX_FROM;
  const countedLines = input.counted?.get(Number(sale.transactionRef));

  const shares: SaleHomeShareRow[] = home.shares.map((share) => {
    const personCode = logins.codeOf(share.userId);
    // A share a decision delivered lands where its delivery is (the report that counts it, the open shift it waits in,
    // else the sale's day), whatever work held the sale: the same day «Мои смены» shows (`deliveredLanding`).
    const delivery = input.deliveries?.get(shareDeliveryKey(Number(sale.transactionRef), share.userId));
    const delivered = delivery === undefined ? null : deliveredLanding(delivery, reportDateOfSale(occurredAt.getTime()));
    if (delivered !== null) {
      return {
        personCode, userId: share.userId, shiftId: delivered.shiftId, workRef: share.workRef, reportDate: delivered.reportDate,
        daySource: delivered.daySource, percent: share.percent, mills: share.mills,
      };
    }
    const landed = landShare(share, { pageLabel: sale.pageLabel, occurredAt }, input.pieces, logins);
    let shiftId: number | null = null;
    let reportDate: string | null = null;
    let daySource: SaleHomeShareDaySource;
    // From the cut, the one report of the person whose line counts the sale dates the share, whatever work holds it.
    const counted = byCountedLine && landed.kind !== "unresolved" ? countedReportOf(countedLines, logins.loginsOf(share.userId)) : null;

    switch (landed.kind) {
      case "shift": {
        const row = findShiftRowForPiece(input.shiftRows, landed.piece);
        shiftId = row?.id ?? null;
        const handedIn = byCountedLine || row === undefined ? undefined : handedInDates.get(row.id);
        if (counted !== null) {
          reportDate = counted.reportDate;
          daySource = "report";
        } else if (handedIn !== undefined) {
          reportDate = handedIn;
          daySource = "report";
        } else {
          reportDate = row?.reportDate ?? reportDateOfShift(landed.piece.work);
          daySource = "shift";
        }
        break;
      }
      case "visit": {
        reportDate = counted?.reportDate ?? dayOfWork(landed.piece.work);
        daySource = counted === null ? "visit" : "report";
        break;
      }
      case "holding_shift": {
        const row = findShiftRowForPiece(input.shiftRows, landed.piece);
        shiftId = row?.id ?? null;
        if (counted !== null) {
          reportDate = counted.reportDate;
          daySource = "report";
          break;
        }
        const handedIn = byCountedLine || row === undefined ? undefined : handedInDates.get(row.id);
        reportDate = handedIn ?? row?.reportDate ?? reportDateOfShift(landed.piece.work);
        daySource = "holding_shift";
        break;
      }
      case "sale_day": {
        reportDate = counted?.reportDate ?? reportDateOfSale(occurredAt.getTime());
        daySource = counted === null ? "sale_day" : "report";
        break;
      }
      case "unresolved": {
        reportDate = null;
        daySource = "unresolved";
        break;
      }
    }

    return {
      personCode,
      userId: share.userId,
      shiftId,
      workRef: share.workRef,
      reportDate,
      daySource,
      percent: share.percent,
      mills: share.mills,
    };
  });

  return {
    transactionId: Number(sale.transactionRef),
    pageId: input.pageId,
    occurredAt,
    netMills: sale.netMills,
    home: home.kind,
    reason: home.reason,
    pot: home.pot,
    waitsUntil: home.waitsUntil === null ? null : new Date(home.waitsUntil),
    shares,
    ruleVersion: input.rule.version,
  };
}

/** Every person the answer names as a PPV's sender: whose leaving the rule needs to know. Pure. */
export const sendersOf = (answer: Pick<AgentTeamSalesResponse, "sales">) =>
  [...new Set(answer.sales.flatMap((sale) => (sale.ppvSender === null ? [] : [sale.ppvSender.userId])))];

/** Reads `versionReportDate` for every submitted hand-in of living shift rows, in turn (safe inside a tx). */
export async function readHandedInReportDates(db: Database, shiftRows: readonly ShiftRowRecord[]): Promise<Map<number, string>> {
  const shiftIds = shiftRows.filter((row) => row.state === "going" || row.state === "closed").map((row) => row.id);
  if (shiftIds.length === 0) return new Map();
  const handins = await listHandinsOfShifts(db, shiftIds);
  const submitted = [...handins.values()].filter((handin) => handin.state === "submitted");
  if (submitted.length === 0) return new Map();
  const versions = await listCurrentHandinVersions(db, submitted.map((handin) => handin.id));
  const out = new Map<number, string>();
  for (const handin of submitted) {
    const version = versions.get(handin.id);
    out.set(handin.shiftId, version === undefined ? handin.reportDate : versionReportDate(version, handin));
  }
  return out;
}

/**
 * The homes of every sale on every page in [from, to): the facts for that window, the rule on them (with person-login
 * mapping so multi-login shares resolve by person). `db` — a transaction (read in turn) or the pool
 * (independent reads at once).
 */
export async function computeSaleHomes(
  db: Database,
  input: { from: Date; to: Date; now: Date; rule?: SaleRuleConfig; slots?: SaleSlotProvider; ignoreDecisionsOf?: readonly number[]; ignoreWordsOf?: number | undefined },
): Promise<{ answer: AgentTeamSalesResponse; homes: SaleHome[]; pageIds: Map<string, number>; logins: PeopleLogins; reports: CurrentReport[]; gaps: Awaited<ReturnType<typeof saleGaps>>; ongoing: OngoingWork[] }> {
  const rule = input.rule ?? SALE_RULE;
  const [pages, loginPeople] = await together(db, [
    () => listSalePages(db),
    () => listLoginPeople(db),
  ]);
  const pageIds = new Map(pages.map((page) => [page.label, page.id]));
  const modelOfPage = new Map(pages.map((page) => [page.id, page.modelSlug]));
  const logins = peopleLoginsOf(loginPeople);
  const { answer, ...read } = await readAgentTeamSalesFacts(db, { from: input.from, to: input.to, now: input.now, pages: pages.map((page) => ({ id: page.id, label: page.label })), loginPeople });
  // What people said in their handed-in reports and what the owner decided, instead of the old shift-report tables.
  const [leftAt, slots, { inputs, reports }] = await together(db, [
    () => usersLeftAt(db, sendersOf(answer)),
    () => (input.slots ?? NO_SLOTS).slotsFor({ from: new Date(answer.workFrom), to: new Date(answer.workTo) }),
    () => saleRuleInputs(db, answer.sales.map((sale) => Number(sale.transactionRef)).filter(Number.isSafeInteger),
      { read, ...(input.ignoreDecisionsOf === undefined ? {} : { ignoreDecisionsOf: input.ignoreDecisionsOf }) }),
  ]);
  if (input.ignoreWordsOf !== undefined) inputs.delete(String(input.ignoreWordsOf));
  const sales = ruleSalesOf(answer.sales, { pageIds, leftAt, inputs });
  const contributions = sales.filter((s) => s.kind === "tip" && (s.postTip || s.campaign));
  const [postPots, gaps] = await together(db, [
    async (): Promise<Awaited<ReturnType<typeof listPostPotCodes>>> => {
      if (contributions.length === 0) return new Map();
      const claimed = reports.flatMap((report) => report.lines.flatMap((line) =>
        line.transactionId !== null && (line.amountMills > 0 || line.disputed || line.claimedMills || line.statement)
          ? [line.transactionId] : []));
      return await listPostPotCodes(db, contributions.map((s) => Number(s.ref)), claimed);
    },
    // A gap holds only a sale after ChatSpace 0.449's release: before it the sends' authors were never reported whole.
    () => saleGaps(db, sales.filter((s) => s.occurredAt >= SALE_RULE.authorsPendingFrom)),
  ]);
  for (const sale of contributions) {
    const code = postPots.get(Number(sale.ref));
    if (code !== undefined) sale.postPot = code;
  }
  for (const sale of sales) sale.authorsPending = gaps.has(Number(sale.ref));
  const homes = homesOfSales(
    sales, ruleWorksOf(answer.works, pageIds), slots, ruleNowOf(answer), rule,
    { personOf: logins.personOf, modelOf: (pageId) => modelOfPage.get(pageId) ?? `page:${pageId}` },
  );
  return { answer, homes, pageIds, logins, reports, gaps, ongoing: read.ongoing };
}

/**
 * The rule's home of one sale as if its active decision were not there and its open questions closed — what «По правилу»
 * over a chatters' move or Gengar's decision gives (the stored home is the decision's): the day's facts read now, nothing
 * written. Null — no home (a sale before the rule's first day, one not among the day's sales).
 */
export async function ruleHomeWithoutDecision(db: Database, input: { transactionId: number; occurredAt: Date; now: Date; ignoreWords?: boolean }): Promise<SaleHome | null> {
  const day = moscowDayOf(input.occurredAt.getTime());
  if (day < moscowDayOf(SALE_RULE.since)) return null;
  const dayStart = new Date(`${day}T00:00:00+03:00`);
  const dayEnd = new Date(Math.min(input.now.getTime(), dayStart.getTime() + DAY_MS));
  if (!(dayStart.getTime() < dayEnd.getTime())) return null;
  const { answer, homes } = await computeSaleHomes(db, { from: dayStart, to: dayEnd, now: input.now, slots: registrySlots(db), ignoreDecisionsOf: [input.transactionId], ignoreWordsOf: input.ignoreWords ? input.transactionId : undefined });
  const at = answer.sales.findIndex((sale) => sale.transactionRef === String(input.transactionId));
  return at < 0 ? null : homes[at] ?? null;
}

/** Every Moscow day (YYYY-MM-DD) overlapping [from, to) on or after `SALE_RULE.since`, oldest first. Pure. */
export function moscowDaysInRange(from: Date, to: Date): string[] {
  const startMs = Math.max(from.getTime(), SALE_RULE.since);
  const endMs = to.getTime();
  if (!(startMs < endMs)) return [];
  const firstDay = moscowDayOf(startMs);
  const lastDay = moscowDayOf(endMs - 1);
  const days: string[] = [];
  let cursor = Date.parse(`${firstDay}T00:00:00+03:00`);
  const end = Date.parse(`${lastDay}T00:00:00+03:00`);
  while (cursor <= end) {
    days.push(moscowDayOf(cursor));
    cursor += DAY_MS;
  }
  return days;
}

/** An action ends a work this long after it, unless the break lies in the person's own slot. */
const WORK_ENDS_MS = CHATTER_SHIFT_END_IDLE_MINUTES * 60_000;
/** A break in the person's own slot lasts as long as the slot: looked at again this often. */
const SLOT_BREAK_MS = 10 * 60_000;

/**
 * When the homes of a day would change with nobody writing anything; null — never. A PPV's wait runs out; a work going on
 * that began before the day was over, or holds a share of it, ends an hour after its last action, or becomes the next
 * day's as its middle crosses midnight. Pure.
 */
export function homesChangeAt(input: { homes: readonly SaleHome[]; ongoing: readonly OngoingWork[]; dayEnd: number; now: number }): number | null {
  const holding = new Set(input.homes.flatMap((home) => home.shares.map((share) => share.workRef)));
  const moments = [
    ...input.homes.flatMap((home) => (home.waitsUntil === null ? [] : [home.waitsUntil])),
    ...input.ongoing.filter((work) => work.startedAt < input.dayEnd || holding.has(work.ref)).flatMap((work) => {
      const ends = work.lastInputAt + WORK_ENDS_MS;
      const midnight = Date.parse(`${dayOfWork({ startedAt: work.startedAt, endedAt: input.now })}T00:00:00+03:00`) + DAY_MS;
      return [ends > input.now ? ends : input.now + SLOT_BREAK_MS, 2 * midnight - work.startedAt + 1];
    }),
  ].filter((at) => at > input.now);
  return moments.length === 0 ? null : Math.min(...moments);
}

/** What one refresh of a day did. `changesAt` — when its homes change by time alone (`homesChangeAt`); null — they do not. */
export interface DayRefresh {
  sales: number;
  written: number;
  retracted: number;
  changesAt: Date | null;
}
const NOTHING_TO_REFRESH: DayRefresh = { sales: 0, written: 0, retracted: 0, changesAt: null };

/**
 * The ONE refresh handler for a single Moscow day: acquires the per-day advisory lock BEFORE reading any inputs, reads
 * the day's queued `generation` (if any), recomputes all homes in the day's window, upserts changed rows, retracts
 * vanished sales in that window, and deletes `sale_home_refresh_due` strictly `WHERE day = $1 AND generation = $2`.
 * Used by Workboard's days (workboard/day-loop.ts), the 5-min due pass, hourly job, nightly sweep, manual CLI refresh, and
 * post-decision refreshes. The first of them reads everything up to the first write as `wb_projector`, so an input that
 * leaves no mark fails there (4.7 of the instant Workboard's spec): track it in a migration, and give it its days
 * (workboard/day-inputs.ts). The others read as the application: a refusal would take a person's decision down with it.
 */
export async function refreshSaleHomesForDay(
  db: Database,
  day: string,
  now?: Date | (() => Date),
  options?: { /** Test seam: runs after reading inputs & generation, before writing/completing. */ afterRead?: () => Promise<void>; deferPots?: boolean;
    /** Read as the projector: what nobody tracks is refused. */ asProjector?: boolean;
    /** Other homes were written: runs in the same transaction, before the pots. */ onWritten?: (tx: Database, result: { written: number; retracted: number; now: Date }) => Promise<void> },
): Promise<DayRefresh> {
  if (day < moscowDayOf(SALE_RULE.since)) return NOTHING_TO_REFRESH;
  const dayStart = new Date(`${day}T00:00:00+03:00`);

  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await lockSaleHomeRefreshDay(tx, day);
    // Read the effective clock AFTER acquiring the day lock so a slow sweep never overwrites a fresher pass across a
    // PPV deadline or clears a current-day generation with a stale cutoff.
    const effectiveNow = typeof now === "function" ? now() : now ?? new Date();
    const dayEnd = new Date(Math.min(effectiveNow.getTime(), dayStart.getTime() + DAY_MS));
    if (!(dayStart.getTime() < dayEnd.getTime())) return NOTHING_TO_REFRESH;
    const inputs = () => read(tx, effectiveNow, dayEnd);
    const { generation, rows, pageIds, changesAt } = await (options?.asProjector ? readAsProjector(tx, inputs) : inputs());
    const written = await upsertSaleHomes(tx, rows, effectiveNow);
    const retracted = await deleteVanishedSaleHomesInWindow(tx, {
      from: dayStart,
      to: dayEnd,
      pageIds,
      keepTransactionIds: rows.map((row) => row.transactionId),
    });
    if (written + retracted > 0) await options?.onWritten?.(tx, { written, retracted, now: effectiveNow });
    const result = { sales: rows.length, written, retracted, changesAt };
    if (options?.deferPots) return result;
    await reconcilePotsOfDay(tx, day, effectiveNow);
    if (generation !== null) {
      await completeSaleHomeRefreshDue(tx, { day, generation });
    }
    return result;
  });

  async function read(tx: Database, effectiveNow: Date, dayEnd: Date) {
    const generation = await readSaleHomeRefreshGeneration(tx, day);
    const { answer, homes, pageIds, logins, reports, gaps, ongoing } = await computeSaleHomes(tx, { from: dayStart, to: dayEnd, now: effectiveNow, slots: registrySlots(tx) });
    const counted = countedLinesOf(reports);
    const pieces = workPiecesOf(answer.works);
    const shiftRows = await listShiftRows(tx, { from: new Date(Date.parse(answer.workFrom) - DAY_MS), to: new Date(Date.parse(answer.workTo) + DAY_MS) });
    // From the cut a share's day is its counted line's (`counted`): the shifts' handed-in dates are not read.
    const handedInDates = day >= SALE_FACTS_FIX_FROM ? new Map<number, string>() : await readHandedInReportDates(tx, shiftRows);
    // A delivered share's shift is read by the delivery itself (its shift's report date now), never by the sale day's
    // window of shift rows: a share that waits for next week's shift is still found.
    const deliveries = await readShareDeliveries(tx, answer.sales.map((sale) => Number(sale.transactionRef)).filter(Number.isSafeInteger));
    if (options?.afterRead) await options.afterRead();
    const rows = answer.sales.flatMap((sale, at) => {
      const pageId = pageIds.get(sale.pageLabel);
      return pageId === undefined ? [] : [saleHomeRowOf({ sale, home: homes[at]!, pageId, pieces, logins, shiftRows, handedInDates, deliveries, counted, rule: SALE_RULE })];
    });
    const suggestions = await soloPageSuggestions(tx, rows.map((row) => ({ ...row, day })));
    for (const row of rows) row.suggestedPersonId = row.reason === "authors_pending"
      ? gaps.get(row.transactionId)?.suggestion?.personId ?? null : suggestions.get(row.transactionId)?.personId ?? null;
    const changesAt = homesChangeAt({ homes, ongoing, dayEnd: dayStart.getTime() + DAY_MS, now: effectiveNow.getTime() });
    return { generation, rows, pageIds: [...pageIds.values()], changesAt: changesAt === null ? null : new Date(changesAt) };
  }
}

/** A pass of the worker: the net under Workboard's days, and what they are compared with while in shadow. */
interface SaleHomesPass {
  name: "due" | "hourly" | "nightly";
  logger: AppContext["logger"];
}
const shadowOf = (pass: SaleHomesPass, day: string) => ({
  onWritten: (tx: Database, result: { written: number; retracted: number; now: Date }) => noteUnaskedDay(tx, pass.logger, { ...result, day, pass: pass.name }),
});

/** Recomputes the homes of every Moscow day in [from, to) through the single per-day refresh handler. */
export async function refreshSaleHomes(db: Database, input: { from: Date; to: Date; now?: Date; pass?: SaleHomesPass; onDayError?: (day: string, err: unknown) => void }): Promise<{ sales: number; written: number; retracted: number }> {
  let sales = 0;
  let written = 0;
  let retracted = 0;
  const failures: unknown[] = [];
  for (const day of moscowDaysInRange(input.from, input.to)) {
    try {
      const one = await refreshSaleHomesForDay(db, day, input.now, input.pass && shadowOf(input.pass, day));
      sales += one.sales;
      written += one.written;
      retracted += one.retracted;
    } catch (error) {
      if (input.onDayError) input.onDayError(day, error);
      else failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Sale home refresh failed for one or more days");
  return { sales, written, retracted };
}

/** Monday 00:00 Moscow of the week holding `at`. Pure. */
export function moscowWeekStart(at: number): number {
  const day = moscowDayOf(at);
  const midnight = Date.parse(`${day}T00:00:00+03:00`);
  const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday 0
  return midnight - weekday * DAY_MS;
}

export const SALE_HOMES_QUEUE = "team.sale-homes";
export const SALE_HOMES_DUE_QUEUE = "team.sale-homes.due";
export const SALE_HOMES_SWEEP_QUEUE = "team.sale-homes.sweep";

/** 5-minute due pass: drains `sale_home_refresh_due` through the single per-day refresh handler. */
export async function runSaleHomesDueTick(app: Pick<AppContext, "db" | "logger">, now?: Date): Promise<{ days: number; sales: number; written: number; retracted: number }> {
  const due = await listSaleHomeRefreshDue(app.db);
  let sales = 0;
  let written = 0;
  let retracted = 0;
  for (const entry of due) {
    try {
      const one = await refreshSaleHomesForDay(app.db, entry.day, now, shadowOf({ name: "due", logger: app.logger }, entry.day));
      sales += one.sales;
      written += one.written;
      retracted += one.retracted;
    } catch (err) {
      app.logger.warn({ day: entry.day, err }, "Sale home refresh failed; the day remains queued");
    }
  }
  if (written + retracted > 0) app.logger.info({ days: due.length, sales, written, retracted }, "sale homes due pass refreshed");
  return { days: due.length, sales, written, retracted };
}

/** Hourly job: this Moscow week and the previous week (a PPV waits up to 7 days), plus any queued due days. */
export async function runSaleHomesTick(app: Pick<AppContext, "db" | "logger">, now?: Date): Promise<{ sales: number; written: number; retracted: number }> {
  const windowNow = now ?? new Date();
  const from = new Date(Math.max(SALE_RULE.since, moscowWeekStart(windowNow.getTime()) - 7 * DAY_MS));
  const result = await refreshSaleHomes(app.db, { from, to: windowNow, pass: { name: "hourly", logger: app.logger }, onDayError: (day, err) => app.logger.warn({ day, err }, "Sale home refresh failed"), ...(now === undefined ? {} : { now }) });
  const due = await runSaleHomesDueTick(app, now);
  const total = { sales: result.sales + due.sales, written: result.written + due.written, retracted: result.retracted + due.retracted };
  if (total.written + total.retracted > 0) app.logger.info(total, "sale homes refreshed");
  return total;
}

/** Nightly sweep: recomputes every Moscow day from `SALE_RULE.since` through today and retracts vanished sales. */
export async function runSaleHomesSweepTick(app: Pick<AppContext, "db" | "logger">, now?: Date): Promise<{ sales: number; written: number; retracted: number }> {
  const windowNow = now ?? new Date();
  const result = await refreshSaleHomes(app.db, { from: new Date(SALE_RULE.since), to: windowNow, pass: { name: "nightly", logger: app.logger }, onDayError: (day, err) => app.logger.warn({ day, err }, "Sale home refresh failed"), ...(now === undefined ? {} : { now }) });
  if (result.written + result.retracted > 0) app.logger.info(result, "sale homes nightly sweep complete");
  return result;
}

export async function ensureSaleHomesQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, SALE_HOMES_QUEUE, { policy: "exclusive" }, createdQueues);
  await ensureQueueCreated(boss, SALE_HOMES_DUE_QUEUE, { policy: "exclusive" }, createdQueues);
  await ensureQueueCreated(boss, SALE_HOMES_SWEEP_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureSaleHomesSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  await boss.schedule(SALE_HOMES_QUEUE, "25 * * * *", null, { tz: "UTC" });
  await boss.schedule(SALE_HOMES_DUE_QUEUE, "*/5 * * * *", null, { tz: "UTC" });
  await boss.schedule(SALE_HOMES_SWEEP_QUEUE, "15 1 * * *", null, { tz: "UTC" });
}
