/**
 * Смены — the data layer (spec §4.1). The screen reads only this file.
 *
 * Future contract (phase 2, spec §2.7) — the shapes below are what the screen
 * needs, and what Hub should answer in one read each:
 *   - `teamNow`           → NowState: who is on a shift now, with live counters (fans waiting now);
 *   - `teamShiftJournal`  → ShiftsModel: every shift of the period with money, $/h and its quality —
 *                           `replyMedianSeconds` · `unansweredAtEnd` · `aiUneditedShare`, counted by Hub
 *                           by the shift review's rules (`@agency_hub_core/ui/shiftReview`, spec §3 r2) —
 *                           the chatter × day grid, page filters applied by Hub.
 *
 * Phase 1 adapter over today's operations (what the console's «Заработок» reads,
 * apps/dashboard/src/api/team.ts):
 *   - `teamShiftSales` { days, until?, pageLabel?, with: "numbers" } — the period's shifts with money and their three
 *     quality numbers, the grid, the window before;
 *   - `teamChatterNumbers` { from, to? } — per-shift numbers: the pace and the PPVs, and the quality of a
 *     shift `teamShiftSales` has none of yet (`qualityOfChatterNumbers`). It knows no page filter and is slow on a whole team: the
 *     quality columns fill in later;
 *   - `teamAuthorship` { days ≤ 7 } — messages without an author (a data check, shown only for a current period);
 *   - `shiftReportNotes` { days, until?, pageLabel? } — what stands between a day's shifts and the report it is paid by,
 *     per person and day, for the note under a day's last shift alone (shared/reportNotes.ts); an error is no line,
 *     never a state.
 * Query keys start with "shifts", except the shared reads of src/shared/reads.ts. Polls only while the tab is visible
 * (queryClient's default): a minute for «now» and a current period, never for a closed one.
 */
import { shiftIdleText, shiftIdleTitle, shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { CHATTER_SHIFT_PAGE_MIN_MESSAGES, type KernelOperationResponse } from "@agency_hub_core/contracts";
import { addDays, daysInRange, moscowDayEnd, moscowDayOf, moscowDayStart, moscowToday, type MoscowDay } from "@agency_hub_core/ui/moscow";
import { periodChunks, type ResolvedPeriod } from "@agency_hub_core/ui/period";
import { shiftWhen, type ShiftWhen } from "@agency_hub_core/ui/shiftWhen";
import { LOGINS_ONLY, type PeopleIndex } from "@agency_hub_core/ui/people";
import { loginsByPerson } from "./byPerson.js";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { chatterNumbersQuery, numbersWindow, shiftSalesQuery } from "@/shared/reads";
import { SHIFT_READS_MAX_DAYS, shiftParams, type ShiftsWindow } from "@/shared/shiftsWindow";
import { perHourMills, shiftPace, qualityOfChatterNumbers, type ShiftQuality } from "@/shared/metrics";
import { daysOfSeries, keepPreviousPeriod } from "@/shared/stalePeriod";
export { periodAnswers } from "./periodAnswers.js";

type SalesResponse = KernelOperationResponse<"teamShiftSales">;
type SalesShift = SalesResponse["shifts"][number];
type NumbersResponse = KernelOperationResponse<"teamChatterNumbers">;
type NumbersShift = NumbersResponse["chatters"][number]["shifts"][number];
type AuthorshipResponse = KernelOperationResponse<"teamAuthorship">;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The longest window `teamShiftSales` and `teamChatterNumbers` read (Moscow days). */
export const SHIFTS_MAX_DAYS = SHIFT_READS_MAX_DAYS;
/** The longest window `teamAuthorship` reads. */
export const AUTHORSHIP_MAX_DAYS = 7;
/** Up to this many days the grid has a column a day; a longer period has a column per 7 days back from its end (D4). */
export const GRID_DAY_COLUMNS_MAX = 8;
/** The days of one column of a longer period. */
export const GRID_CHUNK_DAYS = 7;

// ─────────────────────────────────────────────────────────── The future contract

/** A page the shift wrote on. */
export interface ShiftPage {
  pageLabel: string;
  messages: number;
  /** CHATTER_SHIFT_PAGE_MIN_MESSAGES or more: the shift works the page, its sales count. */
  counts: boolean;
}

export type { ShiftQuality };

/** One row of the journal (`teamShiftJournal`). */
export interface JournalShift {
  /** `${userId}:${startedAt}`. */
  key: string;
  userId: number;
  username: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  /** «пауза с 11:02»: going on in a break; null — at work now, or over. */
  pause: string | null;
  /** The shift's report day: the payout sheet's day, the grid's column (Hub's, = `when.payDay`). */
  date: MoscowDay;
  /** Its one label and duration (D12): «вс, 1–2 нояб. 21:00–05:49», «8 ч 21 мин», the pauses only for a hint. */
  when: ShiftWhen;
  workedMinutes: number;
  pages: ShiftPage[];
  messages: number;
  salesNetMills: number;
  /** Of the sales: those another chatter's overlapping shift holds too. */
  overlapNetMills: number;
  perHourMills: number | null;
  /** null: not known (not read yet, Hub did not answer, or no numbers for this shift). */
  quality: ShiftQuality | null;
  pace?: number | null;
  paceSeries?: readonly number[];
  ppv?: { bought: number; sent: number };
}

export interface Totals {
  shifts: number;
  workedMinutes: number;
  salesNetMills: number;
  perHourMills: number | null;
}

export interface GridColumn {
  /** The day, or the first day of a chunk. */
  key: string;
  /** A day, or (a period longer than GRID_DAY_COLUMNS_MAX) up to 7 days back from its end. */
  kind: "day" | "chunk";
  from: MoscowDay;
  to: MoscowDay;
  /** Days in the column: 1, or up to 7. */
  days: number;
  /** Today is inside. */
  today: boolean;
  /** Entirely ahead. */
  future: boolean;
  /** Entirely before Hub counted shifts: unknown, never a zero. */
  unknown: boolean;
}

export interface GridCell {
  column: GridColumn;
  salesNetMills: number;
  shifts: number;
  workedMinutes: number;
  /** The shifts behind the cell, the earliest first: one opens directly, several are a choice. */
  list: JournalShift[];
}

export interface GridRow {
  /** null: the whole team. */
  userId: number | null;
  username: string;
  totals: Totals;
  /** The window just before (cut at the same point while this one goes on); null — Hub did not have it all. */
  previous: Totals | null;
  /**
   * Worked now, the team has a window before but Hub has none for them: it began
   * to see them after that window began (half of it, or only now). Not «new»:
   * nothing to compare with.
   */
  unmatched: boolean;
  /** No shift in this window: only their window before is shown. */
  gone: boolean;
  /** The report days behind the columns, even when the table groups them into weeks. */
  daily: Daily;
  cells: GridCell[];
}

// The period's window: the one of every shift read (Мои смены and Команда take the same).
export { shiftsWindow, type ShiftsWindow } from "@/shared/shiftsWindow";

export interface ShiftsModel {
  window: ShiftsWindow;
  columns: GridColumn[];
  team: GridRow;
  chatters: GridRow[];
  /** Newest first, a shift going on first. */
  journal: JournalShift[];
  /** The window before is known (there is something to compare with). */
  comparable: boolean;
  /** The first Moscow day Hub has activity for; null — none at all. */
  knownSince: MoscowDay | null;
  /** The team's usual numbers for the period, to spot an outlier. */
  norms: TeamNorms;
  today: MoscowDay;
  /** The period's sales no shift held: in look-ins and nobody's, by page («вне смен»). */
  outside: SalesResponse["outside"];
}

/** «Сейчас на смене» (`teamNow`). */
export interface NowShift {
  key: string;
  userId: number;
  username: string;
  startedAt: string;
  /** Its label and the time worked so far (D12): «18:02 – сейчас», «3 ч 10 мин», the pauses only for a hint. */
  when: ShiftWhen;
  workedMinutes: number;
  pages: string[];
  salesNetMills: number;
  messages: number;
  /** Fans waiting for an answer now; undefined — still counting; null — not known. */
  waitingNow: number | null | undefined;
  /** «без действий 25 мин · нет связи 20 мин»: a break or an end not yet known; null — at work now. */
  idle: string | null;
  idleHint: string;
}

export interface NowState {
  shifts: NowShift[];
  /** The last shift that ended in the last two days; null — none. */
  last: { userId: number; username: string; startedAt: string; endedAt: string } | null;
}

// ─────────────────────────────────────────────────────────── Pure helpers

function pagesOf(shift: Pick<SalesShift, "pages">): ShiftPage[] {
  return shift.pages
    .filter((page) => page.messages > 0)
    .map((page) => ({ pageLabel: page.pageLabel, messages: page.messages, counts: page.messages >= CHATTER_SHIFT_PAGE_MIN_MESSAGES }));
}

/**
 * The shifts came with their quality (`with: "numbers"`), all counted: the journal needs nothing else for it. A shift
 * still pending, or an older Hub's answer without the field: `teamChatterNumbers`.
 */
export const salesHoldQuality = (sales: Pick<SalesResponse, "shifts">): boolean =>
  sales.shifts.every((shift) => shift.quality !== undefined && shift.quality.value !== null);

const qualityOf = ({ replyMedianSeconds, unansweredAtEnd, aiUneditedShare }: ShiftQuality): ShiftQuality =>
  ({ replyMedianSeconds, unansweredAtEnd, aiUneditedShare });

// A response is shared by the journal, the home and the report cards. Its index lives only as long as that answer.
type LoginNumbers = { all: NumbersShift[]; byStart: Map<string, NumbersShift> };
const indexed = new WeakMap<NumbersResponse, Map<number, LoginNumbers>>();

function byLogin(numbers: NumbersResponse) {
  const found = indexed.get(numbers);
  if (found) return found;
  const index = new Map<number, LoginNumbers>();
  for (const chatter of numbers.chatters) {
    for (const id of chatter.userIds) {
      // As in the single-shift lookup, the first person holding the login wins.
      if (index.has(id)) continue;
      const all = chatter.shifts.filter((one) => one.userId === id);
      const byStart = new Map<string, NumbersShift>();
      for (const one of all) if (!byStart.has(one.startedAt)) byStart.set(one.startedAt, one);
      index.set(id, { all, byStart });
    }
  }
  indexed.set(numbers, index);
  return index;
}

/**
 * The per-shift numbers of a shift. Without a page filter both reads cut the same
 * shift (services/chatter-shifts.ts), so the start matches. With one, Hub builds the
 * shift of that page's work alone, inside the whole one: the numbers of the whole
 * shift that overlaps it most.
 */
export function numbersFor(shift: { userId: number; startedAt: string; endedAt: string }, numbers: NumbersResponse | undefined): NumbersShift | undefined {
  // Hub answers by person (a line holds every login's shifts, each saying its login): the shift's own login's.
  const own = numbers && byLogin(numbers).get(shift.userId);
  if (!own) return undefined;
  const exact = own.byStart.get(shift.startedAt);
  if (exact) return exact;
  const start = Date.parse(shift.startedAt);
  const end = Date.parse(shift.endedAt);
  let best: NumbersShift | undefined;
  let bestOverlap = 0;
  for (const one of own.all) {
    const overlap = Math.min(end, Date.parse(one.endedAt)) - Math.max(start, Date.parse(one.startedAt));
    if (overlap > bestOverlap) {
      best = one;
      bestOverlap = overlap;
    }
  }
  return best;
}

export function journalOf(sales: SalesResponse, numbers: NumbersResponse | undefined, people: PeopleIndex = LOGINS_ONLY): JournalShift[] {
  return sales.shifts
    .map((shift): JournalShift => {
      const found = numbersFor(shift, numbers);
      return {
        key: `${shift.userId}:${shift.startedAt}`,
        userId: shift.userId,
        username: people.nameOf(shift.userId, shift.username),
        startedAt: shift.startedAt,
        endedAt: shift.endedAt,
        ongoing: shift.ongoing,
        pause: shiftPauseText(shift),
        date: shift.date,
        when: shiftWhen(shift),
        workedMinutes: shift.workedMinutes,
        pages: pagesOf(shift),
        messages: shift.authoredMessages,
        salesNetMills: shift.salesNetMills,
        overlapNetMills: shift.overlapNetMills,
        perHourMills: perHourMills(shift.salesNetMills, shift.workedMinutes),
        quality: shift.quality?.value ? qualityOf(shift.quality.value) : found ? qualityOfChatterNumbers(found.numbers) : null,
        pace: shiftPace(found?.numbers),
        ...(found?.numbers.paceSeries && { paceSeries: found.numbers.paceSeries }),
        ...(found && { ppv: { bought: found.numbers.ppvBought, sent: found.numbers.ppvSent } }),
      };
    })
    .sort((left, right) => Number(right.ongoing) - Number(left.ongoing) || right.startedAt.localeCompare(left.startedAt));
}

/**
 * The grid's columns: a column a day up to GRID_DAY_COLUMNS_MAX days; a longer
 * period in chunks of 7 days back from its last day (D4: the last chunk is
 * full, the first holds the rest — 14 days are 7 + 7, 30 are 2 + 7 + 7 + 7 + 7).
 */
export function columnsOf(days: readonly string[], today: MoscowDay, knownSince: MoscowDay | null, daily = false): GridColumn[] {
  const make = (kind: "day" | "chunk", from: MoscowDay, to: MoscowDay): GridColumn => ({
    key: from,
    kind,
    from,
    to,
    days: daysInRange(from, to),
    today: from <= today && today <= to,
    future: from > today,
    unknown: knownSince !== null && to < knownSince,
  });
  if (daily || days.length <= GRID_DAY_COLUMNS_MAX) return days.map((day) => make("day", day, day));
  return periodChunks({ from: days[0]!, to: days.at(-1)! }, GRID_CHUNK_DAYS).map((chunk) => make("chunk", chunk.from, chunk.to));
}

type Daily = ReadonlyArray<{ date: string; salesNetMills: number; shifts: number; workedMinutes: number }>;

/** Every day belongs to one column, and every login to one person's row. */
function gridRows(columns: GridColumn[]) {
  const columnOf = new Map<string, number>();
  columns.forEach((column, i) => {
    columnOf.set(column.from, i);
    for (let d = 1; d < column.days; d++) columnOf.set(addDays(column.from, d), i);
  });
  const forLogin = new Map<number, GridCell[]>();
  const cellsOf = (daily: Daily, logins: number[] = []) => {
    const cells = columns.map((column): GridCell => ({ column, salesNetMills: 0, shifts: 0, workedMinutes: 0, list: [] }));
    for (const day of daily) {
      const col = columnOf.get(day.date);
      if (col === undefined) continue;
      const cell = cells[col]!;
      cell.salesNetMills += day.salesNetMills;
      cell.shifts += day.shifts;
      cell.workedMinutes += day.workedMinutes;
    }
    for (const login of logins) forLogin.set(login, cells);
    return cells;
  };
  const place = (team: GridCell[], journal: JournalShift[]) => {
    // The journal puts ongoing shifts first. A cell instead opens with the earliest shift.
    for (const shift of [...journal].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
      const col = columnOf.get(shift.date);
      if (col === undefined) continue;
      team[col]!.list.push(shift);
      forLogin.get(shift.userId)?.[col]?.list.push(shift);
    }
  };
  return { cellsOf, place };
}

function totalsOf(value: { shifts: number; workedMinutes: number; salesNetMills: number; perHourMills: number | null }): Totals {
  return { shifts: value.shifts, workedMinutes: value.workedMinutes, salesNetMills: value.salesNetMills, perHourMills: value.perHourMills };
}

/** The grid's columns of a window before Hub answered (the skeleton of the same shape). */
export function windowColumns(window: ShiftsWindow, today: MoscowDay): GridColumn[] {
  return columnsOf(Array.from({ length: daysInRange(window.from, window.to) }, (_, index) => addDays(window.from, index)), today, null);
}

// ─────────────────────────────────────────────────────────── Outliers

export { NO_NORMS, OUTLIER, slowReply, manyUnanswered, muchAi, type TeamNorms } from "@/shared/shiftNorms";
import { NO_NORMS, normsOfQuality, type TeamNorms } from "@/shared/shiftNorms";

/**
 * The team's usual shift of the window: every shift of the whole team whose
 * middle falls in it (as Hub puts a shift on a day), whatever page is picked —
 * the quality numbers are the whole shift's, so a page filter never makes the
 * same number an outlier or not. Without the numbers read: `team`, the whole
 * team's shifts with their quality; null — a page is picked.
 */
function normsOf(numbers: NumbersResponse | undefined, window: ShiftsWindow, team: SalesResponse | null): TeamNorms {
  if (!numbers) {
    return team !== null && salesHoldQuality(team) ? normsOfQuality(team.shifts.flatMap((shift) => shift.quality?.value ?? [])) : NO_NORMS;
  }
  const from = Date.parse(moscowDayStart(window.from));
  const to = Date.parse(moscowDayEnd(window.to));
  const known = numbers.chatters.flatMap((chatter) => chatter.shifts)
    .filter((shift) => {
      const middle = (Date.parse(shift.startedAt) + Date.parse(shift.endedAt)) / 2;
      return middle >= from && middle < to;
    })
    .map((shift) => qualityOfChatterNumbers(shift.numbers));
  return normsOfQuality(known);
}

export function buildModel(sales: SalesResponse, numbers: NumbersResponse | undefined, window: ShiftsWindow, people: PeopleIndex = LOGINS_ONLY, daily = false, wholeTeam = false): ShiftsModel {
  const today = moscowDayOf(sales.serverNow);
  const knownSince = sales.knownSince === null ? null : moscowDayOf(sales.knownSince);
  // A shift is a login's (its review, its link); its name is the person's.
  const journal = journalOf(sales, numbers, people);
  const columns = columnsOf(sales.team.daily.map((day) => day.date), today, knownSince, daily);
  const { cellsOf, place } = gridRows(columns);
  const comparable = sales.previous !== null;
  const team: GridRow = {
    userId: null,
    username: "Вся команда",
    totals: totalsOf(sales.team),
    previous: sales.previous === null ? null : totalsOf(sales.previous),
    unmatched: false,
    gone: false,
    daily: sales.team.daily,
    cells: cellsOf(sales.team.daily),
  };
  // One row a person: their logins' numbers summed (Hub counts by login; the team's row is Hub's own sum, unchanged).
  const chatters = loginsByPerson(sales.chatters, people).map((chatter): GridRow => ({
    userId: chatter.userId,
    username: chatter.username,
    totals: totalsOf(chatter),
    previous: chatter.previous === null ? null : totalsOf(chatter.previous),
    unmatched: comparable && chatter.previous === null && chatter.shifts > 0,
    // No shift, but money the rule gave them with no work to hold it («вне смен», by name): a row with that money.
    gone: chatter.shifts === 0 && chatter.salesNetMills === 0,
    daily: chatter.daily,
    cells: cellsOf(chatter.daily, chatter.userIds),
  }))
    // The owner's or a team lead's login without a shift here is not a row of who works shifts («Люди» lists them so).
    .filter((row) => !row.gone || (row.userId !== null && people.worksShifts(row.userId)));
  place(team.cells, journal);
  // Who worked first (Hub's order: the most money first); who did not, below.
  chatters.sort((left, right) => Number(left.gone) - Number(right.gone));
  return { window, columns, team, chatters, journal, comparable, knownSince, norms: normsOf(numbers, window, wholeTeam ? sales : null), today, outside: sales.outside };
}

// ─────────────────────────────────────────────────────────── Reads

export interface ShiftsParams {
  window: ShiftsWindow;
  /** The period the window is of: without a page filter its numbers are Команда's entry (`numbersWindow`). */
  period: ResolvedPeriod;
  page: string | null;
  /** The period is still going: its numbers move. */
  current: boolean;
  /** Keep the period before while another one loads: only for a screen that reads the answers through `periodAnswers`. */
  keepPrevious?: boolean;
  /** The screen shows only the quality the whole team's shifts come with (no pace, no PPV): the numbers are asked only when it lacks. */
  qualityOnly?: boolean;
}

/**
 * The period: shifts with money and quality (`teamShiftSales`), then the rest of
 * their numbers — pace, PPV (`teamChatterNumbers`, slower: the journal fills
 * those columns when it answers).
 */
export function useShiftsPeriod({ window, period, page, current, keepPrevious = false, qualityOnly = false }: ShiftsParams) {
  const salesPoll = useLivePollInterval(MINUTE);
  const numbersPoll = useLivePollInterval(5 * MINUTE);
  const salesQuery = shiftSalesQuery(shiftParams(window, page));
  const sales = useQuery({
    ...salesQuery,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(salesQuery.queryKey, salesScope) } : {}),
    refetchInterval: current ? salesPoll : false,
  });
  // Hub keeps the shifts whose middle falls in [from, to) — the very shifts `teamShiftSales` puts on the window's days —
  // and a `to` still to come reads what no `to` does: without a page filter the numbers are the entry Команда reads
  // for the same period. A page's piece of a shift takes the numbers of the whole shift that overlaps it most
  // (`numbersFor`), whose middle may lie before the first day (a night shift begun the evening before): with a page
  // filter the numbers start 12 h early. A period longer than Hub reads (Команда has no entry for it) is clipped to
  // SHIFTS_MAX_DAYS and asks here too; a window that long starts at its first midnight.
  const shared = page === null ? numbersWindow(period) : null;
  const lead = window.days < SHIFTS_MAX_DAYS ? 12 * HOUR : 0;
  const numbersFrom = new Date(Date.parse(moscowDayStart(window.from)) - lead).toISOString();
  const numbersTo = current ? undefined : moscowDayEnd(window.to);
  const numbersQuery = shared === null ? {
      queryKey: ["shifts", "numbers", numbersFrom, numbersTo ?? "now"],
      queryFn: ({ signal }: { signal: AbortSignal }) => kernel.teamChatterNumbers({ query: numbersTo === undefined ? { from: numbersFrom } : { from: numbersFrom, to: numbersTo } }, { signal }),
    } : chatterNumbersQuery(shared);
  const numbers = useQuery<NumbersResponse, Error, NumbersResponse, readonly unknown[]>({
    ...numbersQuery,
    // The whole team's numbers, whatever page: `periodAnswers` takes them only for the days they hold.
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(numbersQuery.queryKey, () => []) } : {}),
    enabled: !qualityOnly || sales.isError || (sales.data !== undefined && !sales.isPlaceholderData && !salesHoldQuality(sales.data)),
    staleTime: 5 * MINUTE,
    refetchInterval: current ? numbersPoll : false,
  });
  return { sales, numbers };
}

/** A read of shifts without its dates: its page. */
const salesScope = (key: readonly unknown[]) => {
  const query = key.at(-1) as { pageLabel?: string } | undefined;
  return [query?.pageLabel ?? null];
};

/**
 * What stands between the period's shifts and the reports they are paid by (`shiftReportNotes`): one request for the
 * window and the page, the very parameters of the shifts' own read; everyone's days for the owner, their own for a
 * team lead (Hub decides). Only for the note under a day's last shift: the ledger away (or any other failure) is no
 * line, nothing else.
 */
export function useShiftNotes(window: ShiftsWindow, page: string | null, enabled: boolean) {
  const params = shiftParams(window, page);
  const query = useQuery({
    queryKey: ["shifts", "report-notes", params] as const,
    queryFn: ({ signal }) => kernel.shiftReportNotes({ query: params }, { signal }),
    enabled,
    staleTime: MINUTE,
    retry: false,
  });
  return enabled && query.data !== undefined ? query.data.notes : null;
}

/** The period's answer holds the last two days: the period's own, or the one before it still on screen (`keepPrevious`). */
function holdsNow(sales: { data: SalesResponse | undefined; isPlaceholderData: boolean }, today: MoscowDay): boolean {
  if (sales.data === undefined || !sales.isPlaceholderData) return true;
  const days = daysOfSeries(sales.data.team.daily);
  return days !== null && days.from <= addDays(today, -1) && days.to >= today;
}

/**
 * «Сейчас на смене», independent of the period: the shifts of the last two
 * Moscow days with their money (a night shift belongs to the day holding most
 * of it) and how many fans wait for each running one. `held` — the period's own
 * read of the same page: when its days hold both, it is the answer, no second one. Nothing here is of the period, so a
 * period switch takes nothing off the screen: who was on shift a moment ago stays until the next answer.
 */
export function useNowOnShift(page: string | null, held?: { sales: ReturnType<typeof useShiftsPeriod>["sales"]; window: ShiftsWindow }) {
  const today = moscowToday();
  const shared = held !== undefined && held.window.to >= today && held.window.from <= addDays(today, -1) && !(held.sales.isError && !held.sales.data);
  const query = { days: 2, ...(page === null ? {} : { pageLabel: page }), with: "numbers" as const };
  const own = useQuery({
    queryKey: ["shifts", "now", query] as const,
    queryFn: ({ signal }) => kernel.teamShiftSales({ query }, { signal }),
    enabled: !shared,
    refetchInterval: useLivePollInterval(MINUTE),
  });
  const sales = shared ? { data: holdsNow(held.sales, today) ? held.sales.data : undefined, isError: held.sales.isError } : own;
  const known = useRef<{ page: string | null; sales: SalesResponse } | null>(null);
  if (sales.data !== undefined) known.current = { page, sales: sales.data };
  const shown = sales.data ?? (!sales.isError && known.current?.page === page ? known.current.sales : undefined);
  const running = shown?.shifts.filter((shift) => shift.ongoing) ?? [];
  const earliest = running.reduce<string | null>((first, shift) => (first === null || shift.startedAt < first ? shift.startedAt : first), null);
  const waiting = useQuery({
    queryKey: ["shifts", "now-numbers", earliest] as const,
    queryFn: ({ signal }) => kernel.teamChatterNumbers({ query: { from: earliest! } }, { signal }),
    // The shifts come with the number; asked apart only when one of them lacks it.
    enabled: earliest !== null && !salesHoldQuality({ shifts: running }),
    refetchInterval: useLivePollInterval(2 * MINUTE),
  });

  let state: NowState | undefined;
  if (shown) {
    const now = Date.parse(shown.serverNow);
    const shifts = running
      .map((shift): NowShift => {
        const found = waiting.data ? numbersFor(shift, waiting.data) : undefined;
        return {
          key: `${shift.userId}:${shift.startedAt}`,
          userId: shift.userId,
          username: shift.username,
          startedAt: shift.startedAt,
          // Going on: up to Hub's «now», the pauses so far only in the hint.
          when: shiftWhen({ startedAt: shift.startedAt, endedAt: Math.max(now, Date.parse(shift.endedAt)), ongoing: true, workedMinutes: shift.workedMinutes }),
          workedMinutes: shift.workedMinutes,
          pages: pagesOf(shift).map((one) => one.pageLabel),
          salesNetMills: shift.salesNetMills,
          messages: shift.authoredMessages,
          waitingNow: shift.quality?.value ? shift.quality.value.unansweredAtEnd : waiting.data ? (found ? qualityOfChatterNumbers(found.numbers).unansweredAtEnd : null) : waiting.isError ? null : undefined,
          idle: shiftIdleText(shift, shown.serverNow),
          idleHint: shiftIdleTitle(shift, shown.serverNow),
        };
      })
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const last = shown.shifts
      .filter((shift) => !shift.ongoing)
      .reduce<SalesShift | null>((latest, shift) => (latest === null || shift.endedAt > latest.endedAt ? shift : latest), null);
    state = { shifts, last: last === null ? null : { userId: last.userId, username: last.username, startedAt: last.startedAt, endedAt: last.endedAt } };
  }
  return { state, sales, waiting };
}

// ─────────────────────────────────────────────────────────── Messages without an author

/** The goal: no more than this share without an author of what left while the extension was open. */
export const AUTHORSHIP_GOAL_PERCENT = 5;

export type AuthorshipPage = AuthorshipResponse["pages"][number];
export type AuthorshipCounts = AuthorshipPage["total"];

export interface AuthorshipState {
  from: string;
  to: string;
  pages: AuthorshipPage[];
  total: AuthorshipCounts;
  /** Of what left while the extension was open, without an author, percent; null — nothing left then. */
  inShiftPercent: number | null;
  /** The pages above the goal. */
  above: AuthorshipPage[];
}

export function withoutAuthorPercent(counts: { inShift: number; inShiftAuthored: number }): number | null {
  return counts.inShift === 0 ? null : (100 * (counts.inShift - counts.inShiftAuthored)) / counts.inShift;
}

export function aboveGoal(counts: { inShift: number; inShiftAuthored: number }): boolean {
  const percent = withoutAuthorPercent(counts);
  return percent !== null && percent > AUTHORSHIP_GOAL_PERCENT;
}

/**
 * How many of the pages' personal messages left without an author
 * (`teamAuthorship`). Hub reads it only back from today, at most 7 days: the
 * screen shows it only while the period goes on, with its own dates.
 */
export function useAuthorship(days: number, page: string | null, enabled: boolean) {
  const poll = useLivePollInterval(5 * MINUTE);
  const query = useQuery({
    queryKey: ["shifts", "authorship", days, moscowToday()] as const,
    queryFn: ({ signal }) => kernel.teamAuthorship({ query: { days } }, { signal }),
    enabled,
    staleTime: 5 * MINUTE,
    refetchInterval: enabled ? poll : false,
  });
  let state: AuthorshipState | undefined;
  if (query.data) {
    const pages = query.data.pages.filter((one) => page === null || one.pageLabel === page);
    const total = pages.reduce<AuthorshipCounts>((sum, one) => ({
      personal: sum.personal + one.total.personal,
      authored: sum.authored + one.total.authored,
      inShift: sum.inShift + one.total.inShift,
      inShiftAuthored: sum.inShiftAuthored + one.total.inShiftAuthored,
    }), { personal: 0, authored: 0, inShift: 0, inShiftAuthored: 0 });
    state = {
      from: query.data.from,
      to: query.data.to,
      pages,
      total,
      inShiftPercent: withoutAuthorPercent(total),
      above: pages.filter((one) => aboveGoal(one.total)),
    };
  }
  return { state, query };
}
