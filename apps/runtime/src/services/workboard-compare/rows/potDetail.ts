import type { PotDetailResponse } from "@agency_hub_core/contracts";
import { listPots } from "@agency_hub_core/db";
import { moscowDayOfMs, potDetailBuilder } from "@agency_hub_core/shared";

import { postableDays, potHashOf } from "../../pots-books.ts";
import { readPotDetail } from "../../pots.ts";
import { rowsCheck } from "./check.ts";

export const potDetailCheck = rowsCheck<{ potId: number; day?: string }, PotDetailResponse | null>({
  builder: potDetailBuilder,
  // As the owner opens it, and with the first day something may be posted for.
  questions: async ({ app, viewer, now }) => (viewer.owner ? Promise.all((await listPots(app.db)).map(async ({ id: potId }) => {
    const { sales } = await readPotDetail(app, potId, now);
    return [{ potId }, { potId, day: postableDays(sales, moscowDayOfMs(now.getTime()))[0]! }];
  })).then((asked) => asked.flat()) : []),
  async old(app, _principal, { potId, day }, now) {
    const detail = await readPotDetail(app, potId, now, day);
    // Of the rows alone in an answer, and what a post is checked by: said of the tables here.
    return { ...detail, contentHash: potHashOf(potId, day ?? moscowDayOfMs(now.getTime()), detail.sales, detail.activeParticipants) };
  },
});
