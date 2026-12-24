import type { WbKindState } from "@agency_hub_core/db";
import { moscowDayOfMs, type WbKindName, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

/**
 * What a tab holds from the start, so that no move between the screens waits for Hub (`tier=1`): `whole` — every row of
 * the kind, `days` — the last month of it (two for whoever leads), `asked` — nothing: a screen names the part it needs.
 * A new kind says here how deep it goes.
 */
const DEPTHS: Record<WbKindName, "whole" | "days" | "asked"> = {
  page: "whole", person: "whole", presence: "whole", sourceHealth: "whole",
  matter: "whole", matterCheck: "whole", waitingOrders: "whole", question: "whole", heldSend: "whole", moneyTask: "whole",
  custom: "whole", customBoard: "whole", customDetail: "whole", finding: "whole", pot: "whole",
  shift: "days", shiftQuality: "days", dayPage: "days", report: "days", reportNote: "days", sale: "days",
  ledgerPay: "whole", ledgerReport: "days", ledgerQuestion: "whole", guide: "whole",
  pulsePage: "whole", source: "whole", sourceView: "whole", pulse: "asked", sourceFan: "asked", sourceSync: "asked",
  // Other rows are made of them; no screen shows them.
  work: "asked", sourceTexts: "asked", burst: "asked",
};

const DAYS = 31;
const LEADERS_DAYS = 62;
/** The days come in these pieces, the newest first: what the screens open with is there after the first answer. */
const PIECES = [3, 10, DAYS, LEADERS_DAYS];

/** An open end: the rows of the days to come are the reader's too, and the stream brings them. */
export const WB_LAST_DAY = "9999-12-31";

export const dayBefore = (now: Date, days: number) => moscowDayOfMs(now.getTime() - days * 86_400_000);

export function tierNeeds(viewer: WbViewer, kinds: ReadonlyMap<WbKindName, Pick<WbKindState, "filledFrom">>, now: Date): WbNeed[] {
  const named = [...kinds.keys()];
  const byDays = named.filter((kind) => DEPTHS[kind] === "days");
  const depth = viewer.owner || viewer.ledPages.size > 0 ? LEADERS_DAYS : DAYS;
  const pieces = PIECES.filter((days) => days <= depth).map((days, index) => ({
    from: dayBefore(now, days - 1),
    to: index === 0 ? WB_LAST_DAY : dayBefore(now, PIECES[index - 1]!),
  }));
  return [
    ...named.filter((kind) => DEPTHS[kind] === "whole").map((kind) => ({ kind })),
    ...pieces.flatMap(({ from, to }) => byDays.flatMap((kind) => {
      const first = kinds.get(kind)!.filledFrom!;
      return first > to ? [] : [{ kind, days: { from: first > from ? first : from, to } }];
    })),
  ];
}

const NARROW_DAYS = 3;

/** What ChatGoose shows beside a chat: the person's own shifts and reports, what waits for them, customs, the one fan. */
export function narrowNeeds(viewer: WbViewer, chat: { pageId: number; fanId: number | null } | null, now: Date): WbNeed[] {
  const own = { users: [...viewer.ownLogins], days: { from: dayBefore(now, NARROW_DAYS - 1), to: WB_LAST_DAY } };
  return [
    { kind: "shift", ...own },
    { kind: "report", ...own },
    { kind: "matter" },
    { kind: "matterCheck" },
    { kind: "waitingOrders" },
    { kind: "question" },
    { kind: "custom", pages: [...new Set([...viewer.assignedPages ?? [], ...(chat === null ? [] : [chat.pageId])])] },
    ...(chat?.fanId == null ? [] : [{ kind: "pulse" as const, keys: [`${chat.pageId}:${chat.fanId}`] }]),
  ];
}
