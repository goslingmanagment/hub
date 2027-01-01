import type { WbKindState } from "@agency_hub_core/db";
import {
  CUSTOM_CLOSED_DAYS, linkedCustomOrder, liveOrdersOn, matterLines, mattersRead, moscowDayOfMs, NEWCOMER_NORM_DAYS, opensOwnDay, opensOwnShifts, ordersToGive, ownDayPeriod, parseCustomOrderCode, salesCardLogins, TEAM_NOW_DAYS, todayMatters, WB_MATTERS_LIMIT,
  WB_MONEY_RULE_KEY, WB_NEED_KEYS_MAX, WB_PERSONAL_LINKS, WB_PULSE_NAMED, WB_TEAM_LINKS, wbNeedText,
  type WbKindName, type WbNeed, type WbRowsState, type WbSnapshotRest, type WbViewer, type WireRow,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { dayBefore, ownReportNeeds, ownShiftsNeed, WB_LAST_DAY } from "./depths.ts";
import { readWbMoment } from "./moment.ts";
import { emptyPortion, readPortion, wbRowsState, wholeOf, type WbLimits } from "./portions.ts";
import type { WbReader } from "./reader.ts";
import { inViewerSnapshot } from "./rows-read.ts";
import { namesPeriod, workboardPeriodOf, type WorkboardAddress } from "./screens.ts";

/**
 * The rows the page itself comes with, of one moment of the database: what the first screen of its address is made of, and
 * behind it, once that is on its way, what stands below the window or comes into the screen without moving it. The parts
 * stand in the order of their worth: the first that does not fit, or is late, is left to the tab with everything after it,
 * and the tab asks at once: the second piece comes behind a whole first one alone. A part is here whole or not at all, so
 * nothing is ever counted of the beginning of a list.
 */

/** Before compression. */
const LIMITS: WbLimits = { rows: 1_000, bytes: 180_000 };
/** A report is sixty kilobytes of the same words, five once compressed: a person's week of them fits. */
const REPORTS: WbLimits = { rows: 1_000, bytes: 600_000 };
/** Weeks of a person or of the teams: every sale of the pages, half a kilobyte each, and the cards of everybody's reports. */
const WEEKS: WbLimits = { rows: 5_000, bytes: 5_000_000 };

interface Shown {
  viewer: WbViewer;
  /** The address's period and what is behind it. */
  search: URLSearchParams;
  now: Date;
  match: RegExpExecArray;
}

/** Everything of these kinds. */
const all = (...kinds: WbKindName[]): WbNeed[] => kinds.map((kind) => ({ kind }));
/** The person's own rows alone. */
const own = (viewer: WbViewer) => ({ users: [...viewer.ownLogins] });
/** As the tab knows it from `me` (useMe.ts, `leadsTeam`): a team lead without a team yet opens the team's screens too. */
const leads = (viewer: WbViewer) => viewer.owner || viewer.role === "team_lead" || viewer.ledPages.size > 0;

const since = (now: Date, days: number) => ({ from: dayBefore(now, days), to: WB_LAST_DAY });
/** Yesterday, today and whatever comes: a shift begins before midnight. */
const lately = (now: Date) => since(now, 1);

const before = (day: string, days: number) => dayBefore(new Date(`${day}T12:00:00Z`), days);
/**
 * A window with the days its shifts are looked for on: a night belongs to a day beside the one it began on, so the builders
 * look wider than the window is.
 */
const around = ({ from, to }: { from: string; to: string }) => ({ from: before(from, 3), to: to === WB_LAST_DAY ? to : before(to, -2) });

/** The period of the address: its last day by now first, then the days before it. */
function shown({ search, now }: Shown): { from: string; to: string }[] {
  const today = moscowDayOfMs(now.getTime());
  const { from, to } = workboardPeriodOf(search, today);
  const last = to < today ? to : today;
  const newest = { from: last, to: to < today ? to : WB_LAST_DAY };
  return from < last ? [newest, { from, to: before(last, 1) }] : [newest];
}

const byDays = (days: readonly { from: string; to: string }[], kinds: readonly WbKindName[], where: { users?: number[] } = {}): WbNeed[] =>
  days.flatMap((some) => kinds.map((kind) => ({ kind, ...where, days: some })));

/** The person's own work of a window with its numbers, and the shift going on. */
const ownWork = (viewer: WbViewer, now: Date, window: { from: string; to: string }): WbNeed[] => [
  ...byDays([around(window)], ["work", "shiftQuality"], own(viewer)),
  ...byDays([since(now, 2)], ["work"], own(viewer)), { kind: "shiftLive", ...own(viewer) },
];

/** What the shifts' money is counted by. */
const MONEY_RULE: WbNeed = { kind: "dayPage", keys: [WB_MONEY_RULE_KEY] };

/** «Ждут вас» and its number: the matters, whether their kinds were asked for, the orders nobody leads. */
const WAITING = all("matter", "matterCheck", "waitingOrders");

/** Every screen of Workboard: whose pages and people these are, and whether messages come in. */
const FRAME = all("page", "person", "sourceHealth");
/** What the menu is made of beside them: until these are here Hub's own answer, in the page too, stands for it. */
const MENU: WbNeed[] = [...WAITING, ...all("source", "pulsePage")];

/** Whom a sale is credited to is looked for in the week behind the shifts too. */
const salesFrom = (window: { from: string }) => before(window.from, 9);

/** What makes the person's own work of a window their journal, in two pieces: the small rows, and the sales with the cards of their reports. */
const ownJournal = (viewer: WbViewer, window: { from: string; to: string }, reports = window): [WbNeed[], WbNeed[]] => [
  [MONEY_RULE, ...all("ledgerPay", "guide"), ...byDays([around(window)], ["shift"], own(viewer)), ...byDays([around(reports)], ["ledgerReport"])],
  [...byDays([{ from: salesFrom(window), to: around(window).to }], ["sale"], own(viewer)), ...byDays([around(reports)], ["reportCard"], own(viewer))],
];

/** What the teams' shifts of a window came to in money. */
const teamMoney = (window: { from: string; to: string }): WbNeed[] =>
  [MONEY_RULE, ...byDays([around(window)], ["work"]), ...byDays([{ from: salesFrom(window), to: around(window).to }], ["sale"])];

/** The numbers of the teams' shifts, by far the heaviest rows: they are read for the window alone, so a day less is looked back. */
const teamQuality = ({ from, to }: { from: string; to: string }): WbNeed[] => byDays([{ ...around({ from, to }), from: before(from, 2) }], ["shiftQuality"]);

/** A period, and the same days with the ones they are compared with. */
interface Period {
  window: { from: string; to: string };
  compared: { from: string; to: string };
}

/**
 * «Продажи по дням» of a leader's teams and the journal under it: the money of a window beside the one before it, the notes
 * under a day's last shift, and the shifts' numbers.
 */
const teamJournal = ({ window, compared }: Period): WbNeed[] => [
  ...teamMoney(compared), ...all("guide"), { kind: "ledgerPay", keys: ["mirrored"] }, ...byDays([window], ["ledgerReport"]),
  ...teamQuality(window),
];

/** The period of the address with the one it is compared with. */
function period({ search, now }: Shown): Period & { days: number } {
  const today = moscowDayOfMs(now.getTime());
  const { to, days } = workboardPeriodOf(search, today);
  // Like shiftsWindow in the tab, clip a custom range at its last day.
  const from = before(to, days - 1);
  const window = { from, to: to < today ? to : WB_LAST_DAY };
  return { days, window, compared: { from: before(from, days), to: window.to } };
}

/** «Смены» of a chatter: the period beside the one before it, and the shift going on whatever the period. */
function mine(at: Shown): WbNeed[] {
  const { window, compared } = period(at);
  return [
    ...ownWork(at.viewer, at.now, compared), ...ownJournal(at.viewer, compared).flat(),
    ...(window.to === WB_LAST_DAY ? [] : [...ownWork(at.viewer, at.now, since(at.now, 3)), ...ownJournal(at.viewer, since(at.now, 3)).flat()]),
  ];
}

/** Whether the window has the last `days` before today, and today. */
const holds = ({ window }: Period, now: Date, days: number) => window.from <= dayBefore(now, days) && window.to === WB_LAST_DAY;

/** Send the week for the next tab behind «Мои». The personal journal can already be read.
 * For a longer or past range keep just the team's averages until asked for the journal itself. */
function mineBehind(at: Shown): WbNeed[] {
  if (!opensOwnShifts(at.viewer)) return [];
  const { days, window, compared } = period(at);
  if (days !== 7 || window.to !== WB_LAST_DAY) return comparison(at.viewer, window);
  return [...teamMoney(compared), ...byDays([around(window)], ["shiftQuality"])];
}

/** The journal of the teams: «Сейчас на смене» is of yesterday and today, whatever the period. */
function shifts(at: Shown): WbNeed[] {
  const asked = period(at);
  return [...teamJournal(asked), ...(holds(asked, at.now, 1) ? [] : [...teamMoney(since(at.now, 3)), ...teamQuality(lately(at.now))])];
}

/** «Команда» and a person's card: the period beside the money of the one before it. */
function people(at: Shown): WbNeed[] {
  const { window, compared } = period(at);
  return [
    // Who is on shift is said beside any period.
    ...teamMoney(compared), ...byDays([around(since(at.now, TEAM_NOW_DAYS + 1))], ["work"]), ...teamQuality(window),
  ];
}

/** The numbers of everybody in the person's teams: their average stands beside the person's own once it is here. */
const teamNumbers = (window: { from: string; to: string }) => byDays([around(window)], ["work", "shiftQuality"]);
const comparison = (viewer: WbViewer, window: { from: string; to: string }) => viewer.teamPages.size ? teamNumbers(window) : [];

type Addressed = Pick<Shown, "viewer" | "search" | "now">;
const ownDay = ({ viewer, search }: Pick<Addressed, "viewer" | "search">) => opensOwnDay({ role: viewer.role, leads: leads(viewer) }, search);

/** Personal «Сегодня» draws both periods. Streaks need one more period of work. */
function personalToday({ viewer, search, now }: Shown): WbNeed[] {
  const days = ownDayPeriod(search);
  const [window, compared] = [since(now, 2 * days - 1), since(now, 3 * days - 1)];
  // Only the weekly card reads reports. Keep the two weeks it uses to resolve an empty week.
  const [light, heavy] = ownJournal(viewer, window, since(now, 13));
  return [
    ...ownWork(viewer, now, window), ...WAITING, ...all("team"), ...(leads(viewer) ? byDays([since(now, 3)], ["work"]) : []),
    ...light, ...all("pot"), ...handedOver(viewer, now), ...heavy,
    ...byDays([{ from: around(compared).from, to: before(around(window).from, 1) }], ["work"], own(viewer)),
  ];
}

/** «Сегодня» of the teams: who is on shift and the boards beside it are of the last seven days, the journal under them of the period, if the address names one. */
function teamToday(at: Shown): WbNeed[] {
  const week: Period = { window: since(at.now, 6), compared: since(at.now, 13) };
  const asked = namesPeriod(at.search) ? period(at) : week;
  return [...WAITING, ...all("team"), ...handedOver(at.viewer, at.now), ...(holds(asked, at.now, 6) ? [] : teamJournal(week)), ...teamJournal(asked)];
}

/** The boards under it, and the own weeks of whoever leads a team and works in it. */
const ordersBoard = (now: Date) => [...all("customBoard", "finding"), ...byDays([since(now, CUSTOM_CLOSED_DAYS)], ["custom"])];

function belowTeamToday({ viewer, now }: Shown): WbNeed[] {
  return [
    ...ordersBoard(now), ...all("pot"),
    ...(viewer.owner ? [] : [...ownWork(viewer, now, since(now, 20)), ...ownJournal(viewer, since(now, 13)).flat()]),
    // How many of the week's reports are handed in.
    ...byDays([since(now, 6)], ["reportCard"]),
    // A newcomer stands beside the average of two weeks.
    ...teamNumbers(since(now, NEWCOMER_NORM_DAYS)),
  ];
}

/** «От прошлой смены» is in the colleagues' reports, the orders to give are of the person's own pages; the owner has neither. */
const handedOver = (viewer: WbViewer, now: Date): WbNeed[] =>
  (viewer.assignedPages === null ? [] : [{ kind: "custom", ...liveOrdersOn(viewer.assignedPages) }, ...byDays([since(now, 2)], ["reportCard"])]);

/** Only the orders linked from the first lines of «Сегодня», in the same order as in the tab.
 * Their contents stay in the second part of the page and take the same access checks as a click. */
function todayOrders(rows: readonly WireRow[], { viewer, now, search }: Addressed): WbNeed[] {
  const personal = ownDay({ viewer, search });
  const links = personal ? WB_PERSONAL_LINKS : WB_TEAM_LINKS;
  const waiting = rows.filter((row): row is WireRow<"matter"> => row.k === "matter");
  const orders = rows.filter((row): row is WireRow<"custom"> => row.k === "custom");
  const inbox = matterLines(mattersRead(waiting, viewer), { view: leads(viewer) ? undefined : "inbox", limit: WB_MATTERS_LIMIT });
  const keys = new Set<string>();
  for (const { matter } of todayMatters(inbox, viewer.owner, now.getTime()).slice(0, links.matters)) {
    const id = linkedCustomOrder(matter.link);
    if (id !== null) keys.add(String(id));
  }
  for (const order of ordersToGive(orders).slice(0, links.orders)) keys.add(String(order.id));
  if (!keys.size) return [];
  // On the team's day the board comes below the fold anyway.
  return [...(personal ? ordersBoard(now) : []), { kind: "customDetail", keys: [...keys] }];
}

/** The linked short queue, or «На смену» of each page in the directory. All keys come from this reader's own figures. */
function pulseQueues(rows: readonly WireRow[], { search }: Addressed): WbNeed[] {
  if (search.has("source") || search.has("mode") || search.has("pulseModel")) return [];
  const label = search.get("pulsePage");
  const queue = WB_PULSE_NAMED.find((name) => name === (search.get("queue") ?? "shift"));
  if (!queue || (label === null && queue !== "shift")) return [];
  const page = rows.find((row) => row.k === "page" && (row as WireRow<"page">).x.label === label);
  const lists = rows.flatMap((row) => {
    const people = row.k === "pulsePage" && (label === null || row.i === page?.i) ? (row as WireRow<"pulsePage">).x.named?.[queue] : undefined;
    return !people?.length ? [] : [{ page: row.i, keys: people.map(([member]) => `${row.i}:${member}`) }];
  });
  const keys = lists.flatMap((one) => one.keys);
  if (!keys.length || keys.length > WB_NEED_KEYS_MAX) return [];
  return [{ kind: "presence", keys: lists.map((one) => one.page) }, { kind: "pulse", keys }];
}

interface Screen {
  at: RegExp;
  /** What its first screen is made of. */
  needs: (shown: Shown) => WbNeed[];
  /** What it needs a moment later: it stands below the window, or comes into its place and moves nothing. */
  rest?: (shown: Shown) => WbNeed[];
  /** And what of that only the rows of the first screen can name. */
  named?: (rows: readonly WireRow[], at: Addressed) => WbNeed[];
  limits?: WbLimits;
}

/** An address → its parts beside the frame's; the first that matches. One that is not here comes with the frame alone. */
const SCREENS: readonly Screen[] = [
  {
    at: /^\/(?:today)?$/, limits: WEEKS,
    named: todayOrders,
    needs: (at) => (ownDay(at) ? personalToday(at) : teamToday(at)),
    rest: (at) => (ownDay(at) ? comparison(at.viewer, since(at.now, ownDayPeriod(at.search) - 1)) : belowTeamToday(at)),
  },
  {
    at: /^\/shifts(?:\/mine)?$/, limits: WEEKS,
    needs: (at) => (opensOwnShifts(at.viewer) ? mine(at) : shifts(at)),
    rest: mineBehind,
  },
  { at: /^\/shifts\/team$/, limits: WEEKS, needs: shifts },
  {
    at: /^\/shifts\/reports$/, limits: WEEKS,
    needs: (at) => [...teamMoney(period(at).compared), ...byDays([period(at).window], ["reportCard"]), ...teamQuality(period(at).window)],
  },
  // Who has no shift by the schedule is said to the leader alone, and of nobody's reports; a swap stands in its team's card.
  { at: /^\/shifts\/schedule$/, needs: ({ now }) => [...all("team", "question"), ...byDays([since(now, 3)], ["work"])] },
  {
    at: /^\/report(?:\/(\d{1,15}))?$/, limits: REPORTS,
    // One's own board names their other shifts, so their cards are a part of either; its post is looked for in the ledger's reports.
    needs: ({ viewer, now, match }) => [
      ...(match[1] === undefined ? ownReportNeeds(viewer, now) : [{ kind: "report" as const, keys: [String(Number(match[1]))] }, ownShiftsNeed(viewer, now)]),
      ...(leads(viewer) ? [] : [{ kind: "ledgerPay" as const, keys: ["mirrored"] }, ...byDays([lately(now)], ["ledgerReport"])]),
    ],
  },
  { at: /^\/waiting$/, needs: ({ viewer }) => [...WAITING, ...all("question", "heldSend", "moneyTask"), ...(viewer.owner ? [{ kind: "ledgerQuestion" as const, keys: ["open"] }] : [])] },
  { at: /^\/reactivation$/, needs: () => all("pulsePage", "source"), named: pulseQueues },
  {
    at: /^\/customs(?:\/([^/]+))?$/,
    needs: ({ match, search, now }) => {
      const id = parseCustomOrderCode(match[1] ?? search.get("order") ?? "");
      const order = id === null ? [] : (["custom", "customDetail"] as const).map((kind) => ({ kind, keys: [String(id)] }));
      return [...all("customBoard"), ...order, ...byDays([since(now, CUSTOM_CLOSED_DAYS)], ["custom"]), ...all("finding")];
    },
  },
  { at: /^\/team\/newcomers$/, limits: WEEKS, needs: ({ now }) => teamNumbers(since(now, NEWCOMER_NORM_DAYS)) },
  // A person's card is told from what the list is, on every tab: who is on shift now stands in its header.
  { at: /^\/team(?:\/[^/]+){0,2}$/, limits: WEEKS, needs: people },
  { at: /^\/money(?:\/mine)?$/, needs: () => all("ledgerPay", "guide") },
  { at: /^\/money\/(?:debts|reports)$/, needs: (at) => [...all("ledgerPay", "ledgerQuestion"), ...byDays(shown(at), ["ledgerReport"])] },
  { at: /^\/money\/pots$/, needs: () => all("pot") },
];

const screenOf = (path: string) => SCREENS.find(({ at }) => at.test(path));

export function snapshotNeeds(
  { path, search }: WorkboardAddress, viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date,
): { first: WbNeed[]; rest: WbNeed[] } {
  const screen = screenOf(path);
  const at = screen && { viewer, search, now, match: screen.at.exec(path)! };
  const first = [...FRAME, ...(at ? screen.needs(at) : [])].filter((need) => kinds.has(need.kind));
  const named = new Set(first.map(wbNeedText));
  const rest = [...MENU, ...(at ? screen.rest?.(at) ?? [] : [])];
  return { first, rest: rest.filter((need) => kinds.has(need.kind) && !named.has(wbNeedText(need))) };
}

/** What the page brings behind its first screen. */
export interface SnapshotRest {
  /** All of it is read, its time is out, or the database is away. */
  over: Promise<unknown>;
  /** The parts that are here by now. */
  soFar(): WbSnapshotRest;
}

export interface SnapshotRows {
  /** With the names of the parts that follow: the tab does not ask for those. */
  first: WbRowsState & { rest?: WbNeed[] };
  rest: SnapshotRest | null;
}

/** `until`, ms: nothing more is read of the first screen, and of what follows it. */
export function readSnapshotRows(
  app: Pick<AppContext, "db">, reader: WbReader, address: WorkboardAddress, build: string, now: Date, until: { first: number; rest: number },
): Promise<SnapshotRows> {
  return new Promise((ready, failed) => {
    const over = inViewerSnapshot(app.db, reader, async (tx) => {
      const moment = await readWbMoment(tx);
      const needs = snapshotNeeds(address, reader.viewer, moment.kinds, now);
      const read = await readPortion(tx, reader, moment, { needs: needs.first, after: null }, { ...(screenOf(address.path)?.limits ?? LIMITS), until: until.first }, {
        db: app.db, detailsFor: (rows) => salesCardLogins(address.path, rows),
      });
      const { rows, sets } = wholeOf(read);
      const first = wbRowsState(moment, reader, build, now, { rows, sets, absent: read.absent });
      const named = screenOf(address.path)?.named?.(rows, { viewer: reader.viewer, search: address.search, now }) ?? [];
      const behind = [...named.filter((part) => moment.kinds.has(part.kind)), ...needs.rest];
      if (read.rest !== null || behind.length === 0) return ready({ first, rest: null });
      const portion = emptyPortion();
      ready({ first: { ...first, rest: behind }, rest: { over, soFar: () => wholeOf(portion) } });
      await readPortion(tx, reader, moment, { needs: behind, after: null }, { ...WEEKS, until: until.rest }, { db: app.db, before: rows, portion });
    });
    // Heard here whoever else listens: the page may be gone by the time it fails.
    over.catch(failed);
  });
}
