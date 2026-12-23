import type { WbBuilder } from "../builder.ts";
import { moneyTasks, type WbOffPlatformReport } from "../kinds/moneyTask.ts";

/** The reports with «мимо площадки» waiting for the owner, the oldest line first. */
export const offPlatformPendingBuilder: WbBuilder<{ shiftId?: number | undefined }, { reports: WbOffPlatformReport[]; serverNow: string }> = {
  operation: "offPlatformPending",
  build: (rows, { shiftId }, _viewer, now) => ({
    reports: moneyTasks(rows, "off").map((task) => task.report)
      .filter((report) => shiftId === undefined || report.shiftId === shiftId)
      .sort((left, right) => Date.parse(left.lines[0]!.addedAt) - Date.parse(right.lines[0]!.addedAt) || left.lines[0]!.id - right.lines[0]!.id),
    serverNow: now.toISOString(),
  }),
};
