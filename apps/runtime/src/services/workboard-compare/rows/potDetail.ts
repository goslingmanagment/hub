import type { PotDetailResponse } from "@agency_hub_core/contracts";
import { listPots } from "@agency_hub_core/db";
import { moscowDayOfMs, potDetailBuilder } from "@agency_hub_core/shared";

import { postableDays } from "../../pots-books.ts";
import { readPotDetail } from "../../pots.ts";
import { rowsCheck } from "./check.ts";

export const potDetailCheck = rowsCheck<{ potId: number; day?: string }, PotDetailResponse | null>({
  builder: potDetailBuilder,
  // As the owner opens it, and with the first day something may be posted for.
  questions: async ({ app, viewer, now }) => (viewer.owner ? Promise.all((await listPots(app.db)).map(async ({ id: potId }) => {
    const { sales } = await readPotDetail(app, potId, now);
    return [{ potId }, { potId, day: postableDays(sales, moscowDayOfMs(now.getTime()))[0]! }];
  })).then((asked) => asked.flat()) : []),
  old: (app, _principal, { potId, day }, now) => readPotDetail(app, potId, now, day),
});
