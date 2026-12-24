import type { WbReportCard, WbReportPhase } from "./kinds/report.ts";
import { LIST_DRAFTS_MAX } from "./report.ts";
import type { ShownSaleKind } from "./sale-credit.ts";
import { saleKindOf } from "./sale-credit.ts";
import type { ShiftMoney } from "./shift-money.ts";

/**
 * «Смены → Отчёты» (contracts `teamShiftReportsResponseSchema`): the reports of the shifts of a window, put together of
 * their cards (`WbReportCard`, a reader's already) and the shifts' money. One place for Hub's own read and for the answer
 * made of rows, there and in a tab. Pure.
 */

/** What some sales are made of: the parts add up to `mills`. */
export interface SalesTogether {
  count: number;
  mills: number;
  byKind: Record<ShownSaleKind, number>;
  /** Each sale at its minute, the oldest first. */
  sales: CardSale[];
}

export interface CardSale {
  at: string;
  netMills: number;
  kind: ShownSaleKind;
  pageLabel: string;
  fanName: string | null;
}

export interface WbTeamShiftReport {
  shiftId: number;
  userId: number;
  personName: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  pauses: { from: string; to: string }[];
  pages: string[];
  reportDate: string;
  own: boolean;
  board: boolean;
  phase: WbReportPhase | null;
  report: (Pick<NonNullable<WbReportCard["handed"]>, "source" | "number" | "at" | "door" | "totalMills" | "pages" | "cut"> & { parts: SalesTogether }) | null;
  counted: { version: number; at: string } | null;
  check: { hub: HubCheckState; foundCount: number; foundMills: number; gengar: "idle" | "reading" | "found" | "clean" | "silent"; proposals: number } | null;
  waitsConfirm: boolean;
  comments: { modelName: string; comment: string }[];
  rule: SalesTogether | null;
  draftTotalMills: number | null;
  postCopied: boolean | null;
}

export interface ReportsTally {
  shifts: number;
  handedIn: number;
  expected: number;
  reportedMills: number;
  notHandedIn: number;
  waitingConfirm: number;
  ongoing: number;
  oldWay: number;
}

export interface WbTeamShiftReports {
  from: string;
  to: string;
  days: (ReportsTally & { date: string })[];
  totals: ReportsTally;
  reports: WbTeamShiftReport[];
  people: { userId: number; name: string }[];
  serverNow: string;
}

export type HubCheckState = "statement" | "running" | "matched" | "found" | "unchecked";

/** Hub's check of a hand-in as one word and one sum of its pages. */
export function hubCheckOf(pages: readonly { state: HubCheckState; foundCount: number; foundMills: number }[]): { state: HubCheckState; foundCount: number; foundMills: number } {
  const any = (state: HubCheckState) => pages.some((page) => page.state === state);
  return {
    // «сошлись» only when every page proved it: no pages (nothing asked) is «Hub не сверил», never «сошлись».
    state: pages.length === 0 ? "unchecked" : any("running") ? "running" : any("statement") ? "statement" : any("unchecked") ? "unchecked" : any("found") ? "found" : "matched",
    foundCount: pages.reduce((sum, page) => sum + page.foundCount, 0),
    foundMills: pages.reduce((sum, page) => sum + page.foundMills, 0),
  };
}

/** The sales that count something. */
export function salesTogether(sales: readonly CardSale[]): SalesTogether {
  const counted = sales.filter((sale) => sale.netMills > 0).sort((left, right) => left.at.localeCompare(right.at));
  const byKind: SalesTogether["byKind"] = { ppv: 0, tip: 0, subscription: 0, post: 0 };
  let mills = 0;
  for (const sale of counted) {
    byKind[sale.kind] += sale.netMills;
    mills += sale.netMills;
  }
  return { count: counted.length, mills, byKind, sales: counted };
}

/** A shift's sales by the rule, each its share. */
const byTheRule = (money: ShiftMoney): SalesTogether => salesTogether(money.own.map((sale) => ({
  at: sale.occurredAt.toISOString(), netMills: sale.netMills, kind: saleKindOf(sale.kind), pageLabel: sale.pageLabel, fanName: sale.fanName,
})));

/** What was handed in; of one page (`page`) — its sales alone, and nothing that came past the platform. */
function handedOn({ sales, ...handed }: NonNullable<WbReportCard["handed"]>, page: string | null): WbTeamShiftReport["report"] {
  if (page === null) return { ...handed, parts: salesTogether(sales) };
  const parts = salesTogether(sales.filter((sale) => sale.pageLabel === page));
  const pages = handed.pages.filter((one) => one.pageLabel === page).map(({ pageLabel }) => ({ pageLabel, amountMills: parts.mills }));
  return { ...handed, totalMills: parts.mills, pages, cut: handed.cut || pages.length < handed.pages.length, parts };
}

/** The words for the next shift, a model of these pages each; one text for all of them is said once, without a name. */
function commentsOn({ comments }: WbReportCard, pages: readonly string[]): WbTeamShiftReport["comments"] {
  const models = new Map<string, WbTeamShiftReport["comments"][number]>();
  for (const label of pages) {
    const said = comments.find((one) => one.pageLabel === label);
    if (said !== undefined && !models.has(said.modelSlug)) models.set(said.modelSlug, { modelName: said.modelName, comment: said.comment.trim() });
  }
  const written = [...models.values()].filter((one) => one.comment !== "");
  const [first] = written;
  const same = written.every((one) => one.comment === first!.comment) && (written.length > 1 || models.size === 1);
  return first !== undefined && same ? [{ modelName: "", comment: first.comment }] : written;
}

function reportOf(card: WbReportCard, page: string | null, now: Date): Omit<WbTeamShiftReport, "rule" | "draftTotalMills"> {
  const { handed, check, phase, userIds: _userIds, draftTotalMills: _draft, ...rest } = card;
  const on = (label: string) => page === null || label === page;
  const pages = card.pages.filter(on);
  const report = handed === null ? null : handedOn(handed, page);
  const hub = check === null ? null : hubCheckOf(check.hub.filter((one) => on(one.pageLabel)));
  return {
    ...rest,
    pages,
    phase,
    report,
    check: check === null || hub === null ? null : {
      hub: hub.state, foundCount: hub.foundCount, foundMills: hub.foundMills,
      gengar: check.silentAt !== null && now.getTime() >= Date.parse(check.silentAt) ? "silent" : check.gengar,
      proposals: check.proposals,
    },
    waitsConfirm: phase === "confirm" && report !== null,
    comments: commentsOn(card, report?.pages.map((one) => one.pageLabel) ?? pages),
  };
}

/** A tally of the reports of a day, of the window. */
function tallyOf(reports: readonly Pick<WbTeamShiftReport, "report" | "phase" | "ongoing" | "board">[]): ReportsTally {
  const tally: ReportsTally = { shifts: 0, handedIn: 0, expected: 0, reportedMills: 0, notHandedIn: 0, waitingConfirm: 0, ongoing: 0, oldWay: 0 };
  for (const { report, phase, ongoing, board } of reports) {
    tally.shifts += 1;
    if (report !== null) {
      tally.handedIn += 1;
      tally.expected += 1;
      tally.reportedMills += report.totalMills;
      if (phase === "confirm") tally.waitingConfirm += 1;
    } else if (ongoing) {
      tally.ongoing += 1;
    } else if (board) {
      tally.notHandedIn += 1;
      tally.expected += 1;
    } else {
      tally.oldWay += 1;
    }
  }
  return tally;
}

/**
 * Which of the team's shifts of money is each card's: of the same login, the one that ran with it the longest — every pair
 * once, the longest overlaps first (a card and a computed shift are the same work; with a page asked the computed one is
 * its piece there).
 */
function moneyOfCards(cards: readonly WbReportCard[], money: readonly ShiftMoney[]): Map<number, ShiftMoney> {
  const pairs = cards.flatMap((card) => {
    const from = Date.parse(card.startedAt);
    const to = Math.max(from + 1, Date.parse(card.endedAt));
    return money.filter((one) => one.userId === card.userId)
      .map((one) => ({ card, one, overlap: Math.min(to, Math.max(one.work.startedAt + 1, one.work.endedAt)) - Math.max(from, one.work.startedAt) }))
      .filter((pair) => pair.overlap > 0);
  }).sort((left, right) => right.overlap - left.overlap);
  const out = new Map<number, ShiftMoney>();
  const used = new Set<ShiftMoney>();
  for (const { card, one } of pairs) {
    if (out.has(card.shiftId) || used.has(one)) continue;
    out.set(card.shiftId, one);
    used.add(one);
  }
  return out;
}

const startOf = (card: Pick<WbReportCard, "startedAt">) => Date.parse(card.startedAt);
/** One of all the logins of a person: the same for each shift of theirs. */
const personOf = (card: WbReportCard) => Math.min(...card.userIds);

/** The reader's own drafts whose sum is told: the newest few not handed in. */
export const draftsOfCards = <C extends Pick<WbReportCard, "own" | "board" | "phase" | "startedAt">>(cards: readonly C[]): C[] => cards
  .filter((card) => card.own && card.board && card.phase === "draft").sort((left, right) => startOf(right) - startOf(left)).slice(0, LIST_DRAFTS_MAX);

/**
 * The answer. `cards` — of the reader's pages and the window; `page` and `userId` — what is asked of them; `money` — the
 * team's of the window, on the pages asked: none — the tallies alone are.
 */
export function teamReportsOf(
  cards: readonly WbReportCard[],
  { window, page, userId, money, now }: { window: { from: string; to: string }; page: string | null; userId: number | undefined; money: readonly ShiftMoney[] | null; now: Date },
): WbTeamShiftReports {
  const inWindow = cards.filter((card) => card.reportDate >= window.from && card.reportDate <= window.to && (page === null || card.pages.includes(page)))
    .sort((left, right) => startOf(left) - startOf(right) || left.shiftId - right.shiftId);
  // The filter's choices: one a person, whoever is asked.
  const people = new Map<number, { userId: number; name: string }>();
  for (const card of inWindow) if (!people.has(personOf(card))) people.set(personOf(card), { userId: card.userId, name: card.personName });
  const asked = userId === undefined ? inWindow : inWindow.filter((card) => card.userIds.includes(userId));
  const drafts = new Set(draftsOfCards(asked).map((card) => card.shiftId));
  const ruled = money === null ? null : moneyOfCards(asked, money);
  const reports = asked.map((card): WbTeamShiftReport => {
    const one = reportOf(card, page, now);
    const own = ruled?.get(card.shiftId);
    return { ...one, rule: own === undefined ? null : byTheRule(own), draftTotalMills: one.report === null && page === null && drafts.has(card.shiftId) ? card.draftTotalMills : null };
  }).sort((left, right) => right.reportDate.localeCompare(left.reportDate) || right.startedAt.localeCompare(left.startedAt) || right.shiftId - left.shiftId);
  return {
    from: window.from,
    to: window.to,
    days: [...new Set(reports.map((one) => one.reportDate))].map((date) => ({ date, ...tallyOf(reports.filter((one) => one.reportDate === date)) })),
    totals: tallyOf(reports),
    reports: money === null ? [] : reports,
    people: [...people.values()].sort((left, right) => left.name.localeCompare(right.name, "ru")),
    serverNow: now.toISOString(),
  };
}
