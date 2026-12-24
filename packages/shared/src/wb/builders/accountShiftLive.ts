import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { shiftLiveAt, shiftThresholdLeft, type ShiftLiveBlocks } from "../shift-live.ts";
import { shiftPageLabels, workKeyOf, workOfRow, WORK_LONGEST_MS } from "../work.ts";

export interface WbAccountShiftLive {
  serverNow: string;
  shifts: Array<ShiftLiveBlocks & { key: string; startedAt: string; pages: string[]; threshold: { leftMinutes: number; leftMessages: number } | null }>;
}

/** «Моя смена»: the reader's own shifts going on. Null — one began this minute and what waits in it is not counted yet. */
export const accountShiftLiveBuilder: WbBuilder<object, WbAccountShiftLive | null> = {
  operation: "accountShiftLive",
  build(rows, _query, viewer, now) {
    const users = [...viewer.ownLogins];
    const days = { from: moscowDayOfMs(now.getTime() - WORK_LONGEST_MS), to: moscowDayOfMs(now.getTime()) };
    const going = rows.of("work", { users, days }).filter((row) => row.x.kind === "shift" && row.x.endedAt === null)
      .flatMap((row) => workOfRow(row, now.getTime(), null) ?? [])
      .sort((a, b) => a.work.startedAt - b.work.startedAt || a.userId - b.userId);
    const waiting = new Map(rows.of("shiftLive", { users }).map((row) => [row.i, row.x]));
    const shifts: WbAccountShiftLive["shifts"] = [];
    for (const { userId, work } of going) {
      const facts = waiting.get(workKeyOf(userId, work.startedAt));
      if (facts === undefined) return null;
      const startedAt = new Date(work.startedAt).toISOString();
      shifts.push({
        key: `${userId}:${startedAt}`, startedAt, pages: shiftPageLabels(work), threshold: shiftThresholdLeft(work.ifClosedNow),
        ...shiftLiveAt(facts, now.getTime()),
      });
    }
    return { serverNow: now.toISOString(), shifts };
  },
};
