import type { WbKindState } from "@agency_hub_core/db";
import {
  CUSTOM_CLOSED_DAYS, moscowDayOfMs, NEWCOMER_NORM_DAYS, parseCustomOrderCode, TEAM_NOW_DAYS, WB_MONEY_RULE_KEY, type WbKindName, type WbNeed, type WbRowsState, type WbViewer,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { dayBefore, ownReportNeed, WB_LAST_DAY } from "./depths.ts";
import { readWbMoment } from "./moment.ts";
import { readPortion, wbRowsState, type WbLimits } from "./portions.ts";
import type { WbReader } from "./reader.ts";
import { inWbSnapshot } from "./rows-read.ts";
import { workboardPeriodOf, type WorkboardAddress } from "./screens.ts";

/**
 * The rows the page itself comes with: what the first screen of its address is made of, of one moment of the database. The
 * parts stand in the order of their worth: the first that does not fit goes with everything after it, and is asked for by
 * the tab. A part is here whole or not at all, so nothing is ever counted of the beginning of a list.
 */

/** Before compression. */
const LIMITS: WbLimits = { rows: 1_000, bytes: 180_000 };
/** A report is sixty kilobytes of the same words, five once compressed: a person's week of them fits. */
const REPORTS: WbLimits = { rows: 1_000, bytes: 600_000 };
/** Weeks of a person or of a team: their reports, and every sale of the pages, half a kilobyte each. */
const WEEKS: WbLimits = { rows: 4_000, bytes: 3_200_000 };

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
const leads = (viewer: WbViewer) => viewer.owner || viewer.ledPages.size > 0;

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
const WAITING = all("matter", "matterCheck", "waitingOrders", "question");

/** Every screen of Workboard: whose pages and people these are, and whether messages come in. */
const FRAME = all("page", "person", "sourceHealth");

/** Whom a sale is credited to is looked for in the week behind the shifts too. */
const salesFrom = (window: { from: string }) => before(window.from, 9);

/** What makes the person's own work of a window their journal, in two pieces: the small rows, and the sales with their reports. */
const ownJournal = (viewer: WbViewer, window: { from: string; to: string }): [WbNeed[], WbNeed[]] => [
  [MONEY_RULE, ...all("ledgerPay", "guide"), ...byDays([around(window)], ["shift"], own(viewer)), ...byDays([around(window)], ["ledgerReport"])],
  [...byDays([{ from: salesFrom(window), to: around(window).to }], ["sale"]), ...byDays([around(window)], ["report"], own(viewer))],
];

/** «Продажи по дням» and the journal of a leader's teams, and their «Кастомы»; the shifts' numbers, by far the heaviest, last. */
const teamJournal = (now: Date, window: { from: string; to: string }): WbNeed[] => [
  ...all("guide"), ...byDays([around(window)], ["work"]), ...byDays([{ from: salesFrom(window), to: around(window).to }], ["sale"]),
  ...all("customBoard", "finding"), ...byDays([since(now, CUSTOM_CLOSED_DAYS)], ["custom"]),
  ...byDays([around(window)], ["shiftQuality"]),
];

/** «Мои смены»: the period beside the one before it. */
function mine({ viewer, search, now }: Shown): WbNeed[] {
  const today = moscowDayOfMs(now.getTime());
  const { from, to, days } = workboardPeriodOf(search, today);
  const window = { from: before(from, days), to: to < today ? to : WB_LAST_DAY };
  return [...ownWork(viewer, now, window), ...ownJournal(viewer, window).flat()];
}

/** «Команда» and a person's card: the period beside the money of the one before it; the shifts' numbers, by far the heaviest, of the period alone and last. */
function people({ search, now }: Shown): WbNeed[] {
  const today = moscowDayOfMs(now.getTime());
  const { from, to, days } = workboardPeriodOf(search, today);
  const window = { from, to: to < today ? to : WB_LAST_DAY };
  const compared = { from: before(from, days), to: window.to };
  return [
    // Who is on shift is said beside any period.
    MONEY_RULE, ...byDays([around(compared), around(since(now, TEAM_NOW_DAYS + 1))], ["work"]), ...byDays([{ from: salesFrom(compared), to: around(compared).to }], ["sale"]),
    ...byDays([around(window)], ["shiftQuality"]),
  ];
}

/** An address → its parts beside the frame's; the first that matches. One that is not here comes with the frame alone. */
const SCREENS: readonly { at: RegExp; needs: (shown: Shown) => WbNeed[]; limits?: WbLimits }[] = [
  {
    at: /^\/(?:today)?$/, limits: WEEKS,
    needs: ({ viewer, search, now }) => {
      // The person's week beside the one before it, and that one, by its sales alone, beside its own.
      const [window, compared] = [since(now, 13), since(now, 20)];
      // Whoever leads a team and is not a chatter opens with the team, unless the address says otherwise (screens/today/index.tsx).
      const home = search.get("home");
      const personal = !leads(viewer) || (!viewer.owner && (home === "mine" || (home === null && viewer.role === "chatter")));
      const [light, heavy] = personal ? ownJournal(viewer, window) : [[], teamJournal(now, window)];
      return [
        ...ownWork(viewer, now, compared), ...WAITING, ...all("team"),
        ...(leads(viewer) ? [...all("heldSend", "moneyTask"), ...byDays([since(now, 3)], ["work"]), ...byDays([lately(now)], ["dayPage"]), MONEY_RULE] : []),
        ...light, ...(viewer.owner ? [] : all("ledgerPay")), ...all("pot"), ...(viewer.assignedPages === null ? [] : [{ kind: "custom" as const, pages: [...viewer.assignedPages] }]),
        ...heavy,
        // «От прошлой смены» is in the colleagues' reports.
        ...byDays([since(now, 2)], ["report"]),
        ...(personal ? byDays([{ from: salesFrom(compared), to: before(salesFrom(window), 1) }], ["sale"]) : [{ kind: "ledgerPay" as const, keys: ["mirrored"] }, ...byDays([since(now, 7)], ["ledgerReport"])]),
      ];
    },
  },
  { at: /^\/shifts\/mine$/, limits: WEEKS, needs: mine },
  { at: /^\/shifts$/, needs: (at) => (leads(at.viewer) ? [...byDays(shown(at), ["work", "dayPage", "report"]), MONEY_RULE] : mine(at)) },
  { at: /^\/shifts\/(?:team|reports)$/, needs: (at) => [...byDays(shown(at), ["work", "dayPage", "report"]), MONEY_RULE] },
  {
    at: /^\/report(?:\/(\d{1,15}))?$/, limits: REPORTS,
    // One's own board names their other shifts, so the week of them is a part of either; its post is looked for in the ledger's reports.
    needs: ({ viewer, now, match }) => [
      ...(match[1] === undefined ? [] : [{ kind: "report" as const, keys: [String(Number(match[1]))] }]),
      ownReportNeed(viewer, now),
      ...(leads(viewer) ? [] : [{ kind: "ledgerPay" as const, keys: ["mirrored"] }, ...byDays([lately(now)], ["ledgerReport"])]),
    ],
  },
  { at: /^\/waiting$/, needs: () => [...WAITING, ...all("heldSend", "moneyTask")] },
  { at: /^\/reactivation$/, needs: () => all("pulsePage", "source") },
  {
    at: /^\/customs(?:\/([^/]+))?$/,
    needs: ({ match }) => {
      const id = parseCustomOrderCode(match[1] ?? "");
      const order = id === null ? [] : (["custom", "customDetail"] as const).map((kind) => ({ kind, keys: [String(id)] }));
      return [...all("customBoard"), ...order, ...all("custom", "finding")];
    },
  },
  { at: /^\/team\/newcomers$/, limits: WEEKS, needs: ({ now }) => byDays([around(since(now, NEWCOMER_NORM_DAYS))], ["work", "shiftQuality"]) },
  // A person's card is told from what the list is, on every tab: who is on shift now stands in its header.
  { at: /^\/team(?:\/[^/]+){0,2}$/, limits: WEEKS, needs: people },
  { at: /^\/money(?:\/mine)?$/, needs: () => all("ledgerPay", "guide") },
  { at: /^\/money\/(?:debts|reports)$/, needs: (at) => [...all("ledgerPay", "ledgerQuestion"), ...byDays(shown(at), ["ledgerReport"])] },
  { at: /^\/money\/pots$/, needs: () => all("pot") },
];

const screenOf = (path: string) => SCREENS.find(({ at }) => at.test(path));

export function snapshotNeeds({ path, search }: WorkboardAddress, viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date): WbNeed[] {
  const screen = screenOf(path);
  return [...FRAME, ...(screen?.needs({ viewer, search, now, match: screen.at.exec(path)! }) ?? [])].filter((need) => kinds.has(need.kind));
}

/** `until`, ms: what is not read by then is left to the tab, as what does not fit. */
export function readSnapshotRows(app: Pick<AppContext, "db">, reader: WbReader, address: WorkboardAddress, build: string, now: Date, until: number): Promise<WbRowsState> {
  return inWbSnapshot(app.db, async (tx) => {
    const moment = await readWbMoment(tx);
    const needs = snapshotNeeds(address, reader.viewer, moment.kinds, now);
    const limits = { ...(screenOf(address.path)?.limits ?? LIMITS), until };
    const { rows, whole, sets, absent } = await readPortion(tx, reader, moment, { needs, after: null }, limits);
    return wbRowsState(moment, reader, build, now, { rows: rows.slice(0, whole), sets, absent });
  });
}
