import type { WbBuilder } from "../builder.ts";
import type { WbPulseQueue } from "../kinds/pulse.ts";
import type { WbPulseStanding } from "../kinds/pulsePage.ts";
import { pulseEveryoneOf, pulsePageOf, pulseStandingOf, type WbPulsePage } from "./fanPulse.ts";

export interface WbPulsePagesAnswer {
  pages: (WbPulsePage & { counts?: Record<WbPulseQueue, number>; standing?: WbPulseStanding & { asOf: string } })[];
}

/** The reader's pages of «Пульс» and the people in each queue; `counts` "0" — the pages alone. */
export const fanPulsePagesBuilder: WbBuilder<{ counts?: "0" | "1" | undefined }, WbPulsePagesAnswer> = {
  operation: "fanPulsePages",
  build(rows, { counts }, _viewer, now) {
    const boards = new Map(rows.of("pulsePage").map((row) => [row.i, row.x]));
    const pages = rows.of("page").filter((page) => boards.has(page.i)).sort(({ x: left }, { x: right }) =>
      left.model.order - right.model.order || compare(left.model.name, right.model.name) || compare(left.platform, right.platform) || compare(left.label, right.label));
    return {
      pages: pages.map((page) => {
        const board = boards.get(page.i)!;
        return {
          ...pulsePageOf(page.x),
          ...(counts === "0" ? {} : { counts: board.counts, standing: { asOf: now.toISOString(), ...pulseStandingOf(board), ...pulseEveryoneOf(board) } }),
        };
      }),
    };
  },
};

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
