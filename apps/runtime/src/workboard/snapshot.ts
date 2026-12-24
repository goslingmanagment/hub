import type { WbKindState } from "@agency_hub_core/db";
import {
  moscowDayOfMs, parseCustomOrderCode, workboardPeriodOf, WB_MONEY_RULE_KEY, type WbKindName, type WbNeed, type WbRowsState, type WbViewer, type WorkboardBootAddress,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { dayBefore, ownReportNeed, WB_LAST_DAY } from "./depths.ts";
import { readWbMoment } from "./moment.ts";
import { readPortion, wbRowsState } from "./portions.ts";
import type { WbReader } from "./reader.ts";
import { inWbSnapshot } from "./rows-read.ts";

/**
 * The rows the page itself comes with: what the first screen of its address is made of, of one moment of the database. The
 * parts stand in the order of their worth: the first that does not fit goes with everything after it, and is asked for by
 * the tab. A part is here whole or not at all, so nothing is ever counted of the beginning of a list.
 */

/** Before compression. */
const LIMITS = { rows: 1_000, bytes: 180_000 };
/** A report is sixty kilobytes of the same words, five once compressed: a person's week of them fits. */
const REPORTS_BYTES = 600_000;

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

/** Yesterday, today and whatever comes: a shift begins before midnight. */
const lately = (now: Date) => ({ from: dayBefore(now, 1), to: WB_LAST_DAY });

/** The period of the address: its last day by now first, then the days before it. */
function shown({ search, now }: Shown): { from: string; to: string }[] {
  const today = moscowDayOfMs(now.getTime());
  const { from, to } = workboardPeriodOf(search, today);
  const last = to < today ? to : today;
  const newest = { from: last, to: to < today ? to : WB_LAST_DAY };
  return from < last ? [newest, { from, to: dayBefore(new Date(`${last}T12:00:00Z`), 1) }] : [newest];
}

const byDays = (days: readonly { from: string; to: string }[], kinds: readonly WbKindName[], where: { users?: number[] } = {}): WbNeed[] =>
  days.flatMap((some) => kinds.map((kind) => ({ kind, ...where, days: some })));

/** What the shifts' money is counted by. */
const MONEY_RULE: WbNeed = { kind: "dayPage", keys: [WB_MONEY_RULE_KEY] };

/** «Ждут вас» and its number: the matters, whether their kinds were asked for, the orders nobody leads. */
const WAITING = all("matter", "matterCheck", "waitingOrders", "question");

/** Every screen of Workboard: whose pages and people these are, and whether messages come in. */
const FRAME = all("page", "person", "sourceHealth");

/** An address → its parts beside the frame's; the first that matches. One that is not here comes with the frame alone. */
const SCREENS: readonly { at: RegExp; needs: (shown: Shown) => WbNeed[]; bytes?: number }[] = [
  {
    at: /^\/(?:today)?$/,
    needs: ({ viewer, now }) => (leads(viewer)
      ? [...WAITING, ...all("heldSend", "moneyTask", "pot"), ...byDays([lately(now)], ["work", "dayPage", "report"]), MONEY_RULE]
      : [...byDays([lately(now)], ["work", "shift", "shiftQuality", "report"], own(viewer)), ...WAITING, ...all("pot")]),
  },
  {
    at: /^\/shifts(?:\/mine)?$/,
    needs: (at) => (leads(at.viewer)
      ? [...byDays(shown(at), ["work", "dayPage", "report"]), MONEY_RULE]
      : [...byDays(shown(at), ["work", "shift", "shiftQuality"], own(at.viewer)), MONEY_RULE, ...all("ledgerPay"), ...byDays(shown(at), ["sale"])]),
  },
  { at: /^\/shifts\/(?:team|reports)$/, needs: (at) => [...byDays(shown(at), ["work", "dayPage", "report", "reportNote"]), MONEY_RULE] },
  {
    at: /^\/report(?:\/(\d{1,15}))?$/, bytes: REPORTS_BYTES,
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
  { at: /^\/team$/, needs: (at) => byDays(shown(at), ["work"]) },
  { at: /^\/money(?:\/mine)?$/, needs: () => all("ledgerPay", "guide") },
  { at: /^\/money\/(?:debts|reports)$/, needs: (at) => [...all("ledgerPay", "ledgerQuestion"), ...byDays(shown(at), ["ledgerReport"])] },
  { at: /^\/money\/pots$/, needs: () => all("pot") },
];

const screenOf = (path: string) => SCREENS.find(({ at }) => at.test(path));

export function snapshotNeeds({ path, search }: WorkboardBootAddress, viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date): WbNeed[] {
  const screen = screenOf(path);
  return [...FRAME, ...(screen?.needs({ viewer, search, now, match: screen.at.exec(path)! }) ?? [])].filter((need) => kinds.has(need.kind));
}

export function readSnapshotRows(app: Pick<AppContext, "db">, reader: WbReader, address: WorkboardBootAddress, build: string, now: Date): Promise<WbRowsState> {
  return inWbSnapshot(app.db, async (tx) => {
    const moment = await readWbMoment(tx);
    const needs = snapshotNeeds(address, reader.viewer, moment.kinds, now);
    const { rows, whole, sets, absent } = await readPortion(tx, reader, moment, { needs, after: null }, { ...LIMITS, bytes: screenOf(address.path)?.bytes ?? LIMITS.bytes });
    return wbRowsState(moment, reader, build, now, { rows: rows.slice(0, whole), sets, absent });
  });
}
