import type { WbKindState } from "@agency_hub_core/db";
import { CUSTOM_CLOSED_DAYS, moscowDayOfMs, OWN_SHIFTS_DAYS, RULED_SALES_LEAD_MS, WB_CUSTOM_LIVE_DAY, WB_MONEY_RULE_KEY, WORK_LONGEST_MS, type WbHeldKind, type WbKindName, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

const MONTH = 31;
const SHIFT_LEAD = Math.ceil(WORK_LONGEST_MS / 86_400_000);
const SALES_LEAD = Math.ceil(RULED_SALES_LEAD_MS / 86_400_000);
/** A report may begin the previous day and its work reach back another 36 hours. */
const SHIFT_MONTH = MONTH + 1 + SHIFT_LEAD;
/** Match the team's work window: replace the leading shift overlap with the longer PPV wait. */
const TEAM_SALES = SHIFT_MONTH - SHIFT_LEAD + SALES_LEAD;
/** The journal compares two calendar months, each with a report that can begin on the eve. */
const JOURNAL_REPORTS = 2 * MONTH + 1;
/** Thirty days beside the thirty before them, and the shift that began on the eve. */
const TWO_MONTHS = 70;
/** A full journal reads both calendar months, the eve and sales awaiting credit. */
const MONTH_SALES = 2 * MONTH + 1 + SALES_LEAD;
/** Both halves of a 30-day chart count streaks from one more month of work. */
const CHART = 30;
const CHART_WORK = 3 * CHART + 1 + SHIFT_LEAD;
/** This week and the one before, and the shift that began on the eve: the screens open on a week, and «←» is a step back. */
const TWO_WEEKS = 16;
/** The days come in these pieces, the newest first: what the screens open with is there after the first answer. */
const PIECES = [3, TWO_WEEKS, SHIFT_MONTH, MONTH_SALES];
const JOURNAL_PIECES = [7, CHART_WORK];
const PERSONAL_PIECES = [CHART_WORK];

/** Days held for all visible rows and the total depth for the reader, including their other logins. */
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
  // Include all active orders and both days at the ends of the rolling archive.
  custom: { reader: both(CUSTOM_CLOSED_DAYS + 1), leader: both(CUSTOM_CLOSED_DAYS + 1) },
  customBoard: "whole", finding: "whole", pot: "whole",
  work: { reader: both(SHIFT_MONTH), leader: both(TWO_MONTHS), journal: { own: CHART_WORK, others: SHIFT_MONTH } },
  shift: { ...LATELY, journal: { own: 2 * CHART + SHIFT_LEAD, others: 0 } },
  // For a personal journal count every login holding a share. A leader's team still needs every sale.
  sale: { ...LATELY, journal: { own: MONTH_SALES, others: TEAM_SALES } },
  dayPage: LATELY, ledgerReport: { ...LATELY, journal: both(JOURNAL_REPORTS) },
  // Of a colleague's report a chatter's screens tell only what it says to the next shift.
  reportCard: { reader: { own: MONTH, others: 3 }, leader: both(TWO_MONTHS), journal: { own: JOURNAL_REPORTS + 1, others: 7 } },
  // Full shift details are large. A tab that reads journal summaries can hold the whole month.
  shiftQuality: { reader: { own: SHIFT_MONTH, others: TWO_WEEKS }, leader: both(TWO_MONTHS), journal: { own: 2 * CHART + 1 + SHIFT_LEAD, others: SHIFT_MONTH } },
  ledgerPay: "whole", ledgerQuestion: "whole", guide: "whole",
  pulsePage: "whole", source: "whole", sourceView: "whole",
};

/** An open end: the rows of the days to come are the reader's too, and the stream brings them. */
export const WB_LAST_DAY = "9999-12-31";

export const dayBefore = (now: Date, days: number) => moscowDayOfMs(now.getTime() - days * 86_400_000);

export function tierNeeds(viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date, journal = false): WbNeed[] {
  const leads = viewer.owner || viewer.ledPages.size > 0 || (journal && viewer.role === "team_lead");
  // A lead needs everyone's week first. In a personal tab finish the chart and journal before
  // paging through the team's receipts, regardless of the database order of the kinds.
  const personalTab = journal && !leads;
  const pieces = !journal ? PIECES : personalTab ? PERSONAL_PIECES : JOURNAL_PIECES;
  const named = (Object.keys(DEPTHS) as WbHeldKind[]).filter((kind) => kinds.has(kind));
  const teamReceipts: WbNeed[] = [];
  return [
    // Of no day, and first: every sum of the shifts is counted by it.
    ...(kinds.has("dayPage") ? [{ kind: "dayPage" as const, keys: [WB_MONEY_RULE_KEY] }] : []),
    ...named.filter((kind) => DEPTHS[kind] === "whole").map((kind) => ({ kind })),
    ...pieces.flatMap((days, index) => named.flatMap((kind) => {
      const depth = DEPTHS[kind];
      // The journal reads the rule above. Day totals are for the server's audit.
      if (typeof depth === "string" || (journal && kind === "dayPage")) return [];
      const usual = leads ? depth.leader : depth.reader;
      const team = journal && leads && kind === "sale" ? both(MONTH_SALES) : usual;
      const personal = journal && (!viewer.owner || kind === "shift") ? depth.journal : undefined;
      // A lead can switch back to their own chart. Message counts ("shift") are only read by login.
      const held = !personal ? team : !leads || kind === "shift" ? personal
        : { own: Math.max(team.own, personal.own), others: team.others };
      const previous = pieces[index - 1] ?? 0;
      const first = kinds.get(kind)!.filledFrom!;
      const part = (start: number, end: number, own: boolean): WbNeed[] => {
        if (start >= end) return [];
        const to = start === 0 ? WB_LAST_DAY : dayBefore(now, start);
        if (first > to) return [];
        const from = dayBefore(now, end - 1);
        return [{ kind, days: { from: first > from ? first : from, to }, ...(own && { users: [...viewer.ownLogins] }) }];
      };
      if (personalTab && kind === "sale") {
        // readPortion sends overlapping keys just once within the same answer.
        teamReceipts.push(...part(0, held.others, false));
        return part(0, held.own, true);
      }
      return [
        ...part(previous, Math.min(days, held.others), false),
        ...part(Math.max(previous, held.others), Math.min(days, held.own), true),
      ];
    })),
    ...teamReceipts,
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
