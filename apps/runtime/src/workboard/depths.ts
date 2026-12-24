import type { WbKindState } from "@agency_hub_core/db";
import { CUSTOM_CLOSED_DAYS, moscowDayOfMs, OWN_SHIFTS_DAYS, WB_CUSTOM_LIVE_DAY, WB_MONEY_RULE_KEY, type WbKindName, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

const MONTH = 31;
/** Thirty days beside the thirty before them, and the shift that began on the eve. */
const TWO_MONTHS = 70;
/** This week and the one before, and the shift that began on the eve: the screens open on a week, and «←» is a step back. */
const TWO_WEEKS = 16;
/** The days come in these pieces, the newest first: what the screens open with is there after the first answer. */
const PIECES = [3, TWO_WEEKS, MONTH, TWO_MONTHS];

/** How many of the last days a tab holds: of the reader's own rows and of everybody else's. Each is one of PIECES. */
interface Days { own: number; others: number }
const both = (days: number): Days => ({ own: days, others: days });
const LATELY = { reader: both(MONTH), leader: both(TWO_MONTHS) };

/**
 * What a tab holds from the start, so that no move between the screens waits for Hub (`tier=1`): `whole` — every row of
 * the kind, days — the rows of the last of them, more of them for whoever leads, `asked` — nothing: a screen names the part
 * it needs, and a day further back than these is asked for in the same way.
 * A new kind says here how deep it goes.
 */
const DEPTHS: Record<WbKindName, "whole" | "asked" | { reader: Days; leader: Days }> = {
  page: "whole", person: "whole", team: "whole", shiftLive: "whole", presence: "whole", sourceHealth: "whole",
  matter: "whole", matterCheck: "whole", waitingOrders: "whole", question: "whole", heldSend: "whole", moneyTask: "whole",
  custom: "whole", customBoard: "whole", finding: "whole", pot: "whole",
  work: LATELY, shift: LATELY, dayPage: LATELY, sale: LATELY, ledgerReport: LATELY,
  // Of a colleague's report a chatter's screens tell only what it says to the next shift.
  reportCard: { reader: { own: MONTH, others: 3 }, leader: both(TWO_MONTHS) },
  // A shift's numbers name every fan and every wait.
  shiftQuality: { reader: { own: MONTH, others: TWO_WEEKS }, leader: both(TWO_MONTHS) },
  // One is opened at a time: a report is up to a hundred kilobytes, an order's whole story ten.
  report: "asked", customDetail: "asked",
  ledgerPay: "whole", ledgerQuestion: "whole", guide: "whole",
  pulsePage: "whole", source: "whole", sourceView: "whole", pulse: "asked", sourceFan: "asked", sourceSync: "asked",
  // Other rows are made of them; no screen shows them.
  sourceTexts: "asked", burst: "asked",
};

/** An open end: the rows of the days to come are the reader's too, and the stream brings them. */
export const WB_LAST_DAY = "9999-12-31";

export const dayBefore = (now: Date, days: number) => moscowDayOfMs(now.getTime() - days * 86_400_000);

export function tierNeeds(viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date): WbNeed[] {
  const named = [...kinds.keys()];
  const leads = viewer.owner || viewer.ledPages.size > 0;
  return [
    // Of no day, and first: every sum of the shifts is counted by it.
    ...(kinds.has("dayPage") ? [{ kind: "dayPage" as const, keys: [WB_MONEY_RULE_KEY] }] : []),
    ...named.filter((kind) => DEPTHS[kind] === "whole").map((kind) => ({ kind })),
    ...PIECES.flatMap((days, index) => named.flatMap((kind) => {
      const depth = DEPTHS[kind];
      if (typeof depth === "string") return [];
      const held = leads ? depth.leader : depth.reader;
      const [from, to] = [dayBefore(now, days - 1), index === 0 ? WB_LAST_DAY : dayBefore(now, PIECES[index - 1]!)];
      const first = kinds.get(kind)!.filledFrom!;
      if (days > held.own || first > to) return [];
      return [{ kind, days: { from: first > from ? first : from, to }, ...(days > held.others && { users: [...viewer.ownLogins] }) }];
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
