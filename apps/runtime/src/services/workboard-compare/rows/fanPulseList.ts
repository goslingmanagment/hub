import type { FanPulseList } from "@agency_hub_core/contracts";
import { fanPulseListBuilder, type WbPulseListQuery, type WbPulsePosition } from "@agency_hub_core/shared";

import { pulseList, pulseWalk, readFanPulsePaged } from "../../fan-pulse.ts";
import { rowsCheck } from "./check.ts";
import { pulseAskedPage, pulseLabelsOf } from "./pulse-ground.ts";

/** A cursor is signed for its reader and by the minute: the place it stands for is compared. */
type Answer = Omit<FanPulseList, "next"> & { next?: WbPulsePosition | null };

export const fanPulseListCheck = rowsCheck<WbPulseListQuery, Answer | null>({
  builder: fanPulseListBuilder,
  questions: async (ask) => (await pulseLabelsOf(ask)).flatMap((pageLabel) => [
    { pageLabel },
    { pageLabel, queue: "shift", limit: 50 },
    // The second part of a walk, wherever in the page this place is.
    { pageLabel, queue: "all", limit: 20, from: { asOf: ask.now.getTime(), after: { priority: 500, gross: 0, member: 1 } } },
  ]),
  known: { "calibration.reach": "the owner's thirty days are the rows' own, as of the last midnight" },
  at: (query, now) => (query.from === undefined ? query : { ...query, from: { ...query.from, asOf: now.getTime() } }),
  old: async (app, principal, { pageLabel, queue, limit, from }, now) => {
    const { page, user, related, ground } = await pulseAskedPage(app, principal, pageLabel, now);
    if (queue === undefined && limit === undefined) {
      const { next: _, ...whole } = await pulseList(app, page, user, related, { ground });
      return whole;
    }
    const walk = pulseWalk(app, page, { user, related }, { queue, limit });
    const part = await readFanPulsePaged(app, page, { user, related }, { queue, limit, cursor: from && walk.sign(from) }, { ground });
    return { ...part, next: part.next === null ? null : walk.open(part.next) };
  },
});
