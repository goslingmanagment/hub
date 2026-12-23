import { mattersListBuilder } from "@agency_hub_core/shared";

import { readMattersList } from "../../matters.ts";
import { rowsCheck } from "./check.ts";

export const mattersListCheck = rowsCheck({
  builder: mattersListBuilder,
  questions: () => [{ limit: 500 }, { view: "inbox" as const, limit: 500 }, { limit: 1 }],
  // The address keeps the old read for the console: the closed ones, and when a matter and a kind were last confirmed.
  old: async (app, principal, query, now) => {
    const { matters, kinds, serverNow } = await readMattersList(app, principal, { state: "open", ...query }, now);
    return {
      matters: matters.map(({ id, kind, title, object, pageLabels, owner, mine, money, evidence, link, openedAt }) =>
        ({ id, kind, title, object, pageLabels, owner, mine, money, evidence, link, openedAt })),
      kinds: kinds.map(({ kind, open, checked }) => ({ kind, open, checked })),
      serverNow,
    };
  },
});
