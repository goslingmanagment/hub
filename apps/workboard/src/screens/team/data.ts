/**
 * Люди and Человек — the data layer (spec §4.3, §4.4). The screens read only
 * this file; query keys start with "people", except the shared reads of src/shared/reads.ts.
 *
 * ── The reads (contracts chatter-stats.ts) ────────────────────────────────
 *   - `teamPeopleSummary` { from, to, pageLabel? } — «Команда» in ONE request:
 *     every person of the period over all of their logins (Hub joins them),
 *     who is on shift now, the period's work against the window before, the
 *     pace across all shifts and the review's averages over finished shifts.
 *   - `adminAiSpendLogins` { from, to } — the owner's column beside it: what
 *     each login spent on the AI. It changes with every call and is in no row
 *     of Workboard's, so it is asked of Hub on the spot.
 *   - `teamPersonShifts` { userId, from, to, pageLabel? } — a card's «Работа»
 *     and its header's status, of the rows «Команда» is made of: the login's
 *     row of «Смены» to the mill, every shift with its sales and numbers, the
 *     visits, who of the person is on shift now; for a login no person holds,
 *     its name, role and pages too. What the rows do not know is asked of Hub:
 *     a period from before them, a login that is not in them (unknown — a 404).
 *   - `teamChatterStats` { days, until?, userId } — «Продажи» only: every sale of
 *     the period's shifts, the fans, the pages, over every login of the person;
 *     the period's own window (both in the key). Hub answers an unknown `userId`
 *     with the FIRST person: every answer is checked.
 *   - «Продажи → Цена, Скорость» read exactly what «Что продаёт» reads for its
 *     chatter panel — `teamSalesPpv` / `teamSalesReplies` through the sales
 *     group's data layer (`useSalesPpv`, `priceView`, `MIN_SAMPLE`…): one
 *     window, one comparison (everyone together), one small-sample rule, so
 *     one chatter shows the same shares on both screens (X1).
 *
 * The three quality numbers (D1) are Hub's, by the review's rules
 * (`shiftQualityOf` of a shift, `averageShiftQuality` of a period: «…, в среднем
 * за смену») — never `week.*` or `composed.reply / messages`.
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { teamPeopleSummaryBuilder, teamPersonSalesBuilder, teamPersonShiftsBuilder, type PaceCounts, type PersonShifts } from "@agency_hub_core/shared";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { moscowDayOf } from "@agency_hub_core/ui/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { kernel } from "@/shared/hub";
import { withPrevious } from "@/shared/rows/compared";
import { useAnswerOrAsk } from "@/shared/rows/useBuilt";
import type { HubRead } from "@/shared/ScreenHeader";
import { SHIFT_READS_MAX_DAYS, shiftParams, shiftsWindow } from "@/shared/shiftsWindow";
import { MAX_DAYS, MIN_SAMPLE, priceView, readWindow, speedView, useSalesPpv, useSalesReplies, type ReadWindow } from "@/screens/sales/data";
import type { PeriodQuality as AveragedQuality } from "@/shared/metrics";
import { useMe } from "@/shared/useMe";
import type { PersonNow, PersonRole, PersonState, SaleKind } from "@agency_hub_core/ui/people/words";
import { soldOf } from "./personSales.js";

const MINUTE = 60_000;

type PeopleSummaryAnswer = KernelOperationResponse<"teamPeopleSummary">;
type ChatterStatsAnswer = KernelOperationResponse<"teamChatterStats">;
export type Stats = NonNullable<ChatterStatsAnswer["stats"]>;
export type { PersonNow, PersonRole, PersonState, SaleKind };

// ─────────────────────────────────────────────── The screens' shapes

export interface WorkTotals {
  shifts: number;
  workedMinutes: number;
  salesNetMills: number;
  /** Per worked hour of the shifts (their own money); null without worked time. */
  perHourMills: number | null;
}

/** The period's work, against the window of the same length right before (cut at the same point). */
export interface PeriodWork extends WorkTotals {
  /** Of `salesNetMills`: sales another chatter's shift holds too. */
  overlapNetMills: number;
  /** null — Hub did not have the person's activity for the whole window before. */
  previous: WorkTotals | null;
}

/**
 * How the person answers and writes, all pages: the three numbers of the
 * review's rules, each the average over the period's finished shifts
 * («…, в среднем за смену»), and how many replies came within an hour.
 */
export interface PeriodQuality extends AveragedQuality {
  replies: number;
  /** Of the replies, answered within an hour. */
  repliesWithinHour: number;
}

/** One person of a card's header: who it is now and the period's numbers. */
export interface PersonSummary {
  userId: number;
  username: string;
  /** null — not known. */
  role: PersonRole | null;
  state: PersonState | null;
  disabledAt: string | null;
  pages: string[];
  now: PersonNow;
  /** null — not here yet. */
  work: PeriodWork | null;
  /** undefined — still being read (or Hub did not answer: see the card's `quality`); null — none (no finished shift). */
  quality: PeriodQuality | null | undefined;
  /** A finished shift's numbers are still being counted by Hub: the period's average waits for them (not a zero). */
  qualityPending: boolean;
  /** undefined — still being read, not the viewer's to see, or Hub did not read it; null — none. */
  aiSpendMicroUsd: number | null | undefined;
}

/** One sale of a shift: a bead on the ribbon. */
export interface ShiftSale {
  at: string;
  netMills: number;
  kind: SaleKind;
  pageLabel: string;
  fanName: string | null;
  /** Another chatter's shift holds it too, and neither wrote to the fan. */
  overlap: boolean;
}

/** The card shows the same per-shift numbers as the review. */
export type ShiftNumbers = NonNullable<CardShift["quality"]["value"]>;

/** One shift of the person (`teamPersonShifts.shifts[]`). */
export interface PersonShift {
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  /** The Moscow day the shift counts on. */
  date: string;
  workedMinutes: number;
  pauses: { from: string; to: string }[];
  /** The pages it worked, the most messages first. */
  pages: string[];
  salesNetMills: number;
  overlapNetMills: number;
  sales: number;
  perHourMills: number | null;
  /** undefined — not here (still being read, or Hub did not answer); null — Hub is still counting them (`numbersPending`). */
  numbers: ShiftNumbers | null | undefined;
  /** Hub has not counted this shift's numbers yet: «считаются», never a zero. */
  numbersPending: boolean;
  /** Every sale, for the ribbon; undefined — not read. */
  saleList: ShiftSale[] | undefined;
}

/** Work outside a shift (too short or too few messages): not in the money. */
export interface PersonVisit {
  startedAt: string;
  endedAt: string;
  workedMinutes: number;
  messages: number;
}

// ─────────────────────────────────────────────── Windows

/** The period as `teamChatterStats` takes it (Смены' `shiftsWindow`): `days` up to `until`. null — longer than Hub reads. */
export function salesWindow(period: ResolvedPeriod): { days: number; until: string } | null {
  if (period.days > SHIFT_READS_MAX_DAYS) return null;
  return shiftParams(shiftsWindow(period));
}

/**
 * The period as `teamPeopleSummary` and `teamPersonShifts` take it: its Moscow days, both included (a week going on —
 * to its Sunday). null — longer than Hub reads.
 */
export function periodWindow(period: ResolvedPeriod): { from: string; to: string } | null {
  if (period.days > SHIFT_READS_MAX_DAYS) return null;
  const { from, to } = shiftsWindow(period);
  return { from, to };
}

// ─────────────────────────────────────────────── Small pure helpers

const ROLES: ReadonlySet<string> = new Set(["owner", "team_lead", "chatter"]);

function roleOf(role: string | undefined): PersonRole | null {
  return role !== undefined && ROLES.has(role) ? (role as PersonRole) : null;
}

const NOBODY_NOW: PersonNow = { onShiftSince: null, lastShiftEnd: null, quietDays: 0 };

type WorkOf = PeopleSummaryAnswer["people"][number]["work"];

function workOf(work: NonNullable<WorkOf>, previous: PeopleSummaryAnswer["people"][number]["previous"]): PeriodWork {
  return {
    shifts: work.shifts,
    workedMinutes: work.workedMinutes,
    salesNetMills: work.salesNetMills,
    perHourMills: work.perHourMills,
    overlapNetMills: work.overlapNetMills,
    previous,
  };
}

type QualityOf = PeopleSummaryAnswer["people"][number]["quality"];

/** A period's numbers as the screens take them: null — no finished shift, or Hub still counts one (`pending`). */
function qualityOf(quality: QualityOf): PeriodQuality | null {
  return quality.value === null ? null : { ...quality.value };
}

/** A read's state for the screen: still coming, here, or failed (not a zero). */
export type ReadState = "loading" | "ready" | "failed" | "off";

function stateOfRead(query: { isPending: boolean; isError: boolean; data?: unknown }, enabled = true): ReadState {
  if (!enabled) return "off";
  if (query.data !== undefined) return "ready";
  if (query.isError) return "failed";
  return "loading";
}

// ─────────────────────────────────────────────── «Люди»

const summaryBeside = (own: PeopleSummaryAnswer, asked: PeopleSummaryAnswer): PeopleSummaryAnswer =>
  ({ ...own, comparable: asked.comparable, people: withPrevious(own.people, asked.people, (one) => one.personId ?? `login:${one.userIds.join()}`) });

/**
 * «Команда»'s numbers of everyone (`teamPeopleSummary`), one answer per window and page. Hub is asked for a period from
 * before the rows begin.
 */
function usePeopleSummary(period: ResolvedPeriod, page: string | null) {
  const window = periodWindow(period);
  const query = window === null ? null : { ...window, ...(page ? { pageLabel: page } : {}) };
  return useAnswerOrAsk(teamPeopleSummaryBuilder, query, {
    queryKey: ["people", "summary", query],
    queryFn: ({ signal }) => kernel.teamPeopleSummary({ query: query! }, { signal }),
  }, summaryBeside);
}

/** What each login spent on the AI in the period, the owner's alone (`adminAiSpendLogins`). */
function useAiSpend(period: ResolvedPeriod, enabled: boolean) {
  const window = periodWindow(period);
  return useQuery({
    queryKey: ["people", "ai-spend", window?.from ?? null, window?.to ?? null] as const,
    queryFn: async ({ signal }) => new Map((await kernel.adminAiSpendLogins({ query: window! }, { signal })).logins.map((login) => [login.userId, login.microUsd])),
    enabled: enabled && window !== null,
    refetchInterval: period.current ? 5 * MINUTE : false,
  });
}

export interface PeopleList {
  /** Median of the people's average reply times, for highlighting slow replies. */
  teamReplyMedianSeconds: number | null;
  /** How many people have the review's numbers (the outliers are marked among three or more). */
  withQuality: number;
  /** Someone has a whole window before to compare with; false — nobody (Hub has not counted shifts that long). */
  comparable: boolean;
  /** The first day Hub has anyone's activity. */
  knownSince: string | null;
  main: ReadState;
  quality: ReadState;
  spend: ReadState;
  /** The period is longer than Hub reads. */
  tooLong: boolean;
  refresh: () => void;
  /**
   * One person's numbers (the registry's person with every login they ever had, registry.ts), summed over the logins:
   * found by the person's code, else by any of these. `work` null — none of them worked the period or the window before.
   */
  of: (person: { code: string; userIds: readonly number[] }) => PersonNumbers;
}

/** A person's numbers of the period, whatever logins they hold (`PeopleList.of`). */
export interface PersonNumbers {
  now: PersonNow;
  work: PeriodWork | null;
  /** Across every login, including the ongoing shift even if there are no finished ones. */
  pace?: PaceCounts;
  quality: PeriodQuality | null | undefined;
  /** A finished shift's numbers are still being counted by Hub. */
  qualityPending: boolean;
  aiSpendMicroUsd: number | null | undefined;
}

export function usePeopleList(period: ResolvedPeriod, page: string | null): PeopleList {
  const { isOwner } = useMe();
  const summary = usePeopleSummary(period, page);
  const spend = useAiSpend(period, isOwner);
  const { data } = summary;
  const tooLong = periodWindow(period) === null;
  const main = stateOfRead(summary, !tooLong);
  const spent = spend.data;
  // A registry row names a person by code first. A fallback over several logins must still
  // take the first match in Hub's answer, independent of the order of the person's logins.
  const { of, withQuality } = useMemo(() => {
    const people = data?.people ?? [];
    const byCode = new Map<string, number>();
    const byLogin = new Map<number, number>();
    let withQuality = 0;
    for (const [i, person] of people.entries()) {
      if (person.personCode !== null && !byCode.has(person.personCode)) byCode.set(person.personCode, i);
      for (const id of person.userIds) if (!byLogin.has(id)) byLogin.set(id, i);
      if (person.quality.value !== null) withQuality++;
    }
    const of: PeopleList["of"] = ({ code, userIds }) => {
      const index = byCode.get(code) ?? userIds.reduce((first, id) => Math.min(first, byLogin.get(id) ?? people.length), people.length);
      const found = people[index];
      const aiSpendMicroUsd = spentOf(spent, userIds);
      if (data === undefined) return { now: NOBODY_NOW, work: null, quality: undefined, qualityPending: false, aiSpendMicroUsd };
      // Not in the list: no shift in the period nor the window before, not on shift now.
      if (found === undefined) return { now: NOBODY_NOW, work: null, quality: null, qualityPending: false, aiSpendMicroUsd };
      return {
        now: found.now,
        work: found.work === null ? null : workOf(found.work, found.previous),
        pace: found.quality,
        quality: qualityOf(found.quality),
        qualityPending: found.quality.status === "pending",
        aiSpendMicroUsd,
      };
    };
    return { of, withQuality };
  }, [data, spent]);

  return {
    teamReplyMedianSeconds: data?.team.replyMedianSeconds ?? null,
    withQuality,
    comparable: data === undefined || summary.comparing || data.comparable,
    knownSince: data?.meta.knownSince ? moscowDayOf(data.meta.knownSince) : null,
    main,
    quality: main,
    spend: stateOfRead(spend, isOwner && !tooLong),
    tooLong,
    refresh: () => {
      void summary.refetch();
      if (isOwner && !tooLong) void spend.refetch();
    },
    of,
  };
}

/** Of a person's logins together; undefined — not read, null — no request. */
function spentOf(spent: ReadonlyMap<number, number> | undefined, userIds: readonly number[]): number | null | undefined {
  if (spent === undefined) return undefined;
  const theirs = userIds.flatMap((id) => spent.get(id) ?? []);
  return theirs.length === 0 ? null : theirs.reduce((sum, one) => sum + one, 0);
}

// ─────────────────────────────────────────────── «Человек»

export interface PersonCard {
  /** null while not known; `missing` — Hub has no such person on the viewer's pages. */
  person: PersonSummary | null;
  missing: boolean;
  shifts: PersonShift[];
  visits: PersonVisit[];
  /** The period before is not known yet: nothing is said of there being none. */
  comparing: boolean;
  /** The first day Hub has the person's activity; before it the days are unknown, not empty. */
  knownSince: string | null;
  /** The sales of the shifts are read (the ribbon's beads). */
  salesRead: ReadState;
  /** Who is on shift now is known (the header's status): until then the status is a placeholder, so the line never moves. */
  nowKnown: boolean;
  /** The login working the shift going on now (its review is that login's). */
  onShiftUserId: number | null;
  main: ReadState;
  quality: ReadState;
  tooLong: boolean;
  /** What is shown is read again. */
  refreshing: boolean;
  /** The request itself, for the screen's header; null — the rows answered. */
  read: HubRead | null;
  refresh: () => void;
}

const cardBeside = (own: PersonShifts, asked: PersonShifts | null): PersonShifts => ({ ...own, previous: asked?.previous ?? null });

/**
 * One login's «Работа» (`teamPersonShifts`): the card's numbers, shifts, sales, visits and its header's status. Hub is
 * asked for a period from before the rows begin, and for a login the rows do not tell this reader of.
 */
export function usePersonShifts(userId: number, period: ResolvedPeriod, page: string | null) {
  const window = periodWindow(period);
  const query = window === null || !Number.isInteger(userId) || userId <= 0 ? null : { userId, ...window, ...(page ? { pageLabel: page } : {}) };
  return useAnswerOrAsk(teamPersonShiftsBuilder, query, {
    queryKey: ["people", "person-shifts", query],
    queryFn: ({ signal }) => kernel.teamPersonShifts({ query: query! }, { signal }),
    staleTime: 30_000,
    // A login Hub does not know (or the viewer does not see) is a 404: asked again it stays one.
    retry: (count, error) => hubErrorStatus(error) !== 404 && count < 2,
  }, cardBeside);
}

/**
 * What a person sold in the period («Продажи»), by every login of theirs: made of the rows, at once. The fans written to
 * are Hub's (`teamChatterStats`) and come after; where the rows do not know the period, all of it is. A new period shows its
 * own numbers only: never the period before's under the new one's name.
 */
export function usePersonSold(userId: number, period: ResolvedPeriod) {
  const window = salesWindow(period);
  const days = periodWindow(period);
  const known = window !== null && days !== null && Number.isInteger(userId) && userId > 0;
  const statistics = {
    queryKey: ["people", "stats", userId, window?.days ?? null, window?.until ?? null] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => kernel.teamChatterStats({ query: { ...window!, userId } }, { signal }),
    staleTime: MINUTE,
  };
  // Hub answers an unknown id with the first person it knows: only the asked one's numbers count.
  const theirs = ({ stats }: KernelOperationResponse<"teamChatterStats">) => (stats?.user.userId === userId ? stats : null);
  const read = useAnswerOrAsk(teamPersonSalesBuilder, known ? { userId, ...days, alone: true } : null, {
    ...statistics,
    select: (answer) => {
      const stats = theirs(answer);
      return stats === null ? null : soldOf(stats, period);
    },
  });
  const fans = useQuery({
    ...statistics, enabled: known,
    select: (answer) => {
      const totals = theirs(answer)?.totals;
      return totals === undefined ? null : { written: totals.fansWritten, paid: totals.fansPaid };
    },
  });
  return {
    read,
    /** null — the period is longer than Hub reads. */
    window,
    /** Null — not here, or Hub answered of someone else (nobody's shifts on the reader's pages). */
    sold: read.data ?? null,
    fans: fans.data ?? null,
    /** The fans are still being counted: their place is kept. */
    counting: fans.isPending,
  };
}

/** A login as the people registry gives it (a person's card): who it is without asking Hub for the login. */
export interface KnownLogin {
  username: string;
  role: string;
  state: "active" | "invited" | "disabled" | "deleted";
}

type CardShift = PersonShifts["shifts"][number];

function shiftOf(shift: CardShift): PersonShift {
  return {
    startedAt: shift.startedAt,
    endedAt: shift.endedAt,
    ongoing: shift.ongoing,
    date: shift.date,
    workedMinutes: shift.workedMinutes,
    pauses: shift.pauses,
    pages: shift.pages,
    salesNetMills: shift.salesNetMills,
    overlapNetMills: shift.overlapNetMills,
    sales: shift.sales,
    perHourMills: shift.perHourMills,
    numbers: shift.quality.value,
    numbersPending: shift.quality.status === "pending",
    saleList: shift.saleList,
  };
}

/**
 * The card of one login (`WorkTab`), from `teamPersonShifts`. `login` — the people registry's (a person's card,
 * `PersonCard`): its name, role and state come from there; absent — a login no person holds (`LoginCard`): the answer
 * names it, and the owner's AI spend comes beside it, later than the card.
 */
export function usePersonCard(userId: number, period: ResolvedPeriod, page: string | null, login?: KnownLogin): PersonCard {
  const { isOwner } = useMe();
  const read = usePersonShifts(userId, period, page);
  const spend = useAiSpend(period, isOwner && login === undefined);
  const { data } = read;
  const missing = read.isError && hubErrorStatus(read.error) === 404;
  const main = stateOfRead(read, periodWindow(period) !== null);
  // The answer is made anew every minute; what did not change in it keeps its identity.
  const [worked, looked] = [data?.shifts, data?.visits];
  const shifts = useMemo(() => (worked ?? []).map(shiftOf), [worked]);
  const visits = useMemo(
    () => (looked ?? []).map((visit) => ({ startedAt: visit.startedAt, endedAt: visit.endedAt, workedMinutes: visit.workedMinutes, messages: visit.messages })),
    [looked],
  );

  const person: PersonSummary | null = data === undefined ? null : {
    userId,
    username: login?.username ?? data.person.username,
    role: roleOf(login?.role ?? data.person.role),
    // A deleted login of the registry reads as switched off (it signs in no more).
    state: login !== undefined ? (login.state === "deleted" ? "disabled" : login.state) : data.person.state,
    disabledAt: data.person.disabledAt,
    pages: data.person.pages,
    now: data.now,
    work: workOf(data.work, data.previous),
    quality: qualityOf(data.quality),
    qualityPending: data.quality.status === "pending",
    aiSpendMicroUsd: spentOf(spend.data, [userId]),
  };

  return {
    person,
    missing,
    shifts,
    visits,
    comparing: read.comparing,
    knownSince: data?.meta.knownSince ? moscowDayOf(data.meta.knownSince) : null,
    salesRead: main,
    nowKnown: data !== undefined || read.isError,
    onShiftUserId: data?.now.onShiftUserId ?? null,
    main: missing ? "failed" : main,
    quality: main,
    tooLong: periodWindow(period) === null,
    refreshing: data !== undefined && read.isFetching,
    read: read.hub,
    refresh: () => void read.refetch(),
  };
}

// ─────────────────────────────────────────────── «Продажи» of a person

export interface RateRow {
  key: string;
  label: string;
  /** Of `base`, how many came through (bought). */
  hits: number;
  base: number;
  teamHits: number;
  teamBase: number;
  netMills: number | null;
}

export { personSalesOf } from "./personSales.js";

// ─────────────────────────────────────────────── «Продажи → Цена, Скорость» of a person

export interface PersonRates {
  /** The window both reads cover (the panel's own): the period, or as much of it as Hub reads. */
  window: ReadWindow;
  /** The person's paid messages by price against everyone together; null — not here yet or failed (see `price`). */
  byPrice: RateRow[] | null;
  /** The person's replies by delay and whether the fan bought within a day, against everyone together. */
  byDelay: RateRow[] | null;
  price: ReadState;
  speed: ReadState;
  /** Below these samples a share is shown pale, «4 из 14»: the panel's rule. */
  min: { ppv: number; replies: number };
  retry: () => void;
}

/**
 * The person's prices and reply speeds as «Что продаёт» shows them in its
 * chatter panel (X1): the same reads and window, the same comparison —
 * everyone together on the pages on screen — and the same small sample.
 * The person's own numbers cover every page: Hub does not split a chatter by page. `userIds` — every login of theirs:
 * one person's numbers, whichever login sent.
 */
export function usePersonRates(userIds: readonly number[], period: ResolvedPeriod, today: string, page: string | null): PersonRates {
  const window = readWindow(period, today, MAX_DAYS.sales);
  const ppv = useSalesPpv(window);
  const replies = useSalesReplies(window);
  const price = ppv.data ? priceView(ppv.data, page) : null;
  const speed = replies.data ? speedView(replies.data, page) : null;
  const own = (line: { userId: number | null }) => line.userId !== null && userIds.includes(line.userId);
  const myPrice = price?.chatters.filter(own) ?? [];
  const mySpeed = speed?.chatters.filter(own) ?? [];
  const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);
  const byPrice = price === null ? null : price.all.byPrice.map((team) => {
    const mine = myPrice.flatMap((line) => line.byPrice.filter((cell) => cell.bucket === team.bucket));
    return {
      key: team.bucket, label: team.label, hits: total(mine.map((cell) => cell.bought)), base: total(mine.map((cell) => cell.sent)),
      teamHits: team.bought, teamBase: team.sent, netMills: total(mine.map((cell) => cell.netMills)),
    };
  });
  const byDelay = speed === null ? null : speed.all.byDelay.map((team) => {
    const mine = mySpeed.flatMap((line) => line.byDelay.filter((cell) => cell.bucket === team.bucket));
    return {
      key: team.bucket, label: team.label, hits: total(mine.map((cell) => cell.bought)), base: total(mine.map((cell) => cell.replies)),
      teamHits: team.bought, teamBase: team.replies, netMills: null,
    };
  });
  return {
    window,
    byPrice,
    byDelay,
    price: window.beyond ? "off" : stateOfRead(ppv),
    speed: window.beyond ? "off" : stateOfRead(replies),
    min: { ppv: MIN_SAMPLE.ppv, replies: MIN_SAMPLE.replies },
    retry: () => {
      void ppv.refetch();
      void replies.refetch();
    },
  };
}
