import type { WbKindState } from "@agency_hub_core/db";
import { CUSTOM_CLOSED_DAYS, moscowDayOfMs, OWN_SHIFTS_DAYS, RULED_SALES_LEAD_MS, WB_CUSTOM_LIVE_DAY, WB_MONEY_RULE_KEY, type WbHeldKind, type WbKindName, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

const MONTH = 31;
/** A report may begin the previous day and its work reach back another 36 hours. */
const SHIFT_MONTH = MONTH + 3;
/** Thirty days beside the thirty before them, and the shift that began on the eve. */
const TWO_MONTHS = 70;
/** Even a month shown alone reads the previous month's work, its eve and sales awaiting credit. */
const MONTH_SALES = 2 * MONTH + 1 + Math.ceil(RULED_SALES_LEAD_MS / 86_400_000);
/** This week and the one before, and the shift that began on the eve: the screens open on a week, and «←» is a step back. */
const TWO_WEEKS = 16;
/** The days come in these pieces, the newest first: what the screens open with is there after the first answer. */
const PIECES = [3, TWO_WEEKS, SHIFT_MONTH, MONTH_SALES];

/** How many days to hold. A switch to own rows only falls on a boundary of PIECES. */
interface Days { own: number; others: number }
const both = (days: number): Days => ({ own: days, others: days });
const LATELY = { reader: both(MONTH), leader: both(TWO_MONTHS) };

/**
 * What a tab holds from the start, so that no move between the screens waits for Hub (`tier=1`): `whole` — every row of
 * the kind, days — the rows of the last of them, more of them for whoever leads. A day further back than these is asked for by
 * the screen that shows it, as is every row of a kind that is not here (`WB_ASKED_KINDS`).
 * A new kind says here how deep it goes, or is named there.
 */
const DEPTHS: Record<WbHeldKind, "whole" | { reader: Days; leader: Days; journal?: Days }> = {
  page: "whole", person: "whole", team: "whole", shiftLive: "whole", presence: "whole", sourceHealth: "whole",
  matter: "whole", matterCheck: "whole", waitingOrders: "whole", question: "whole", heldSend: "whole", moneyTask: "whole",
  custom: "whole", customBoard: "whole", finding: "whole", pot: "whole",
  work: { reader: both(SHIFT_MONTH), leader: both(TWO_MONTHS), journal: { own: TWO_MONTHS, others: SHIFT_MONTH } },
  shift: { ...LATELY, journal: both(SHIFT_MONTH) },
  sale: { ...LATELY, journal: both(MONTH_SALES) },
  dayPage: LATELY, ledgerReport: { ...LATELY, journal: both(SHIFT_MONTH) },
  // Of a colleague's report a chatter's screens tell only what it says to the next shift.
  reportCard: { reader: { own: MONTH, others: 3 }, leader: both(TWO_MONTHS), journal: { own: SHIFT_MONTH, others: 3 } },
  // Full shift details are large. A tab that reads journal summaries can hold the whole month.
  shiftQuality: { reader: { own: SHIFT_MONTH, others: TWO_WEEKS }, leader: both(TWO_MONTHS), journal: both(SHIFT_MONTH) },
  ledgerPay: "whole", ledgerQuestion: "whole", guide: "whole",
  pulsePage: "whole", source: "whole", sourceView: "whole",
};

/** An open end: the rows of the days to come are the reader's too, and the stream brings them. */
export const WB_LAST_DAY = "9999-12-31";

export const dayBefore = (now: Date, days: number) => moscowDayOfMs(now.getTime() - days * 86_400_000);

export function tierNeeds(viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date, journal = false): WbNeed[] {
  const named = [...kinds.keys()].filter((kind): kind is WbHeldKind => kind in DEPTHS);
  const leads = viewer.owner || viewer.ledPages.size > 0 || (journal && viewer.role === "team_lead");
  return [
    // Of no day, and first: every sum of the shifts is counted by it.
    ...(kinds.has("dayPage") ? [{ kind: "dayPage" as const, keys: [WB_MONEY_RULE_KEY] }] : []),
    ...named.filter((kind) => DEPTHS[kind] === "whole").map((kind) => ({ kind })),
    ...PIECES.flatMap((days, index) => named.flatMap((kind) => {
      const depth = DEPTHS[kind];
      if (typeof depth === "string") return [];
      const usual = leads ? depth.leader : depth.reader;
      const held = journal && depth.journal && (!leads || kind === "sale") ? depth.journal : usual;
      const previous = PIECES[index - 1] ?? 0;
      const [from, to] = [dayBefore(now, Math.min(days, held.own) - 1), previous === 0 ? WB_LAST_DAY : dayBefore(now, previous)];
      const first = kinds.get(kind)!.filledFrom!;
      if (previous >= held.own || first > to) return [];
      return [{ kind, days: { from: first > from ? first : from, to }, ...(previous >= held.others && { users: [...viewer.ownLogins] }) }];
    })),
  ];
}

/** The person's week as «Отчёт» asks for it (`livingOf`): the day a shift begins may be the one after its report's. */
const ownWeek = (viewer: WbViewer, now: Date) => ({ users: [...viewer.ownLogins], days: { from: dayBefore(now, OWN_SHIFTS_DAYS + 1), to: WB_LAST_DAY } });

/** The person's other shifts, which a board of theirs names. */
export const ownShiftsNeed = (viewer: WbViewer, now: Date): WbNeed => ({ kind: "reportCard", ...ownWeek(viewer, now) });

/** «Отчёт» of a person: which of their shifts needs them most is told by the cards, and its board is among the reports. */
export const ownReportNeeds = (viewer: WbViewer, now: Date): WbNeed[] => [ownShiftsNeed(viewer, now), { kind: "report", ...ownWeek(viewer, now) }];

/**
 * What the screens of ChatGoose's frame are made of, and not a kind more: «Отчёт», «Кастомы» of every page the reader sees and
 * its form. A person's week of reports is up to three quarters of a megabyte, the customs a tenth: one answer holds both
 * (portions.ts). The orders' cards would not fit beside them, so an opened one is asked for, as a question's form asks.
 */
export function narrowNeeds(viewer: WbViewer, now: Date): WbNeed[] {
  return [
    // Whose pages these are and whether messages come in: a board says it of its own.
    { kind: "page" },
    { kind: "sourceHealth" },
    { kind: "customBoard" },
    { kind: "custom", days: { from: dayBefore(now, CUSTOM_CLOSED_DAYS), to: WB_CUSTOM_LIVE_DAY } },
    { kind: "finding" },
    ...ownReportNeeds(viewer, now),
    // Whether the ledger has seen the post of the report handed in.
    { kind: "ledgerPay", keys: ["mirrored"] },
    { kind: "ledgerReport", days: { from: dayBefore(now, 1), to: WB_LAST_DAY } },
  ];
}
