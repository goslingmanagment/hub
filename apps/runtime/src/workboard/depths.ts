import type { WbKindState } from "@agency_hub_core/db";
import { CUSTOM_CLOSED_DAYS, moscowDayOfMs, OWN_SHIFTS_DAYS, WB_CUSTOM_LIVE_DAY, WB_MONEY_RULE_KEY, type WbKindName, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

/**
 * What a tab holds from the start, so that no move between the screens waits for Hub (`tier=1`): `whole` — every row of
 * the kind, `days` — the last month of it (two for whoever leads), `own` — the same of the reader's own rows and less of
 * everybody else's, `asked` — nothing: a screen names the part it needs.
 * A new kind says here how deep it goes.
 */
const DEPTHS: Record<WbKindName, "whole" | "days" | "own" | "asked"> = {
  page: "whole", person: "whole", team: "whole", shiftLive: "whole", presence: "whole", sourceHealth: "whole",
  matter: "whole", matterCheck: "whole", waitingOrders: "whole", question: "whole", heldSend: "whole", moneyTask: "whole",
  custom: "whole", customBoard: "whole", customDetail: "whole", finding: "whole", pot: "whole",
  work: "days", shift: "days", shiftQuality: "days", dayPage: "days", report: "own", reportNote: "days", sale: "days",
  ledgerPay: "whole", ledgerReport: "days", ledgerQuestion: "whole", guide: "whole",
  pulsePage: "whole", source: "whole", sourceView: "whole", pulse: "asked", sourceFan: "asked", sourceSync: "asked",
  // Other rows are made of them; no screen shows them.
  sourceTexts: "asked", burst: "asked",
};

const DAYS = 31;
const LEADERS_DAYS = 62;
/** A report is thirty kilobytes, and a colleague's of last month is hardly ever opened: that one is asked for then. */
const OTHERS_DAYS = 10;
/** The days come in these pieces, the newest first: what the screens open with is there after the first answer. */
const PIECES = [3, 10, DAYS, LEADERS_DAYS];

/** An open end: the rows of the days to come are the reader's too, and the stream brings them. */
export const WB_LAST_DAY = "9999-12-31";

export const dayBefore = (now: Date, days: number) => moscowDayOfMs(now.getTime() - days * 86_400_000);

export function tierNeeds(viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date): WbNeed[] {
  const named = [...kinds.keys()];
  const byDays = named.filter((kind) => DEPTHS[kind] === "days" || DEPTHS[kind] === "own");
  const [depth, others] = viewer.owner || viewer.ledPages.size > 0 ? [LEADERS_DAYS, DAYS] : [DAYS, OTHERS_DAYS];
  const pieces = PIECES.filter((days) => days <= depth).map((days, index) => ({
    whose: days <= others ? {} : { users: [...viewer.ownLogins] },
    from: dayBefore(now, days - 1),
    to: index === 0 ? WB_LAST_DAY : dayBefore(now, PIECES[index - 1]!),
  }));
  return [
    ...named.filter((kind) => DEPTHS[kind] === "whole").map((kind) => ({ kind })),
    ...pieces.flatMap(({ from, to, whose }) => byDays.flatMap((kind) => {
      const first = kinds.get(kind)!.filledFrom!;
      return first > to ? [] : [{ kind, days: { from: first > from ? first : from, to }, ...(DEPTHS[kind] === "own" ? whose : {}) }];
    })),
    // Of no day: every sum of the shifts is counted by it.
    ...(kinds.has("dayPage") ? [{ kind: "dayPage" as const, keys: [WB_MONEY_RULE_KEY] }] : []),
  ];
}

/** «Отчёт» of a person: their board that needs them most, and the other shifts it names, are looked for among these. */
export function ownReportNeed(viewer: WbViewer, now: Date): WbNeed {
  // As the builder asks (`livingOf`): the day a shift begins may be the one after its report's.
  return { kind: "report", users: [...viewer.ownLogins], days: { from: dayBefore(now, OWN_SHIFTS_DAYS + 1), to: WB_LAST_DAY } };
}

const NARROW_DAYS = 3;

/** What ChatGoose shows beside a chat: the person's own shifts and reports, what waits for them, customs, the one fan. */
export function narrowNeeds(viewer: WbViewer, chat: { pageId: number; fanId: number | null } | null, now: Date): WbNeed[] {
  const own = { users: [...viewer.ownLogins], days: { from: dayBefore(now, NARROW_DAYS - 1), to: WB_LAST_DAY } };
  return [
    { kind: "shift", ...own },
    ownReportNeed(viewer, now),
    { kind: "matter" },
    { kind: "matterCheck" },
    { kind: "waitingOrders" },
    { kind: "question" },
    // The board as «Кастомы» of the frame asks for it, of every page the reader sees; an order's card is asked for when opened.
    { kind: "customBoard" },
    { kind: "custom", days: { from: dayBefore(now, CUSTOM_CLOSED_DAYS), to: WB_CUSTOM_LIVE_DAY } },
    { kind: "finding" },
    ...(chat?.fanId == null ? [] : [{ kind: "pulse" as const, keys: [`${chat.pageId}:${chat.fanId}`] }]),
  ];
}
