import type { PotsListResponse } from "@agency_hub_core/contracts";
import { readWbLedgerBody } from "@agency_hub_core/db";
import { potsListBuilder } from "@agency_hub_core/shared";

import { potsArchiveOf } from "../../pots-archive.ts";
import { readPotsList } from "../../pots.ts";
import { rowsCheck } from "./check.ts";

export const potsListCheck = rowsCheck<Record<never, never>, PotsListResponse | null>({
  builder: potsListBuilder,
  questions: ({ viewer }) => (viewer.owner ? [{}] : []),
  old: async (app, _principal, _query, now) => ({
    ...await readPotsList(app, { now, includeLegacyArchive: false }),
    // The ledger is not asked inside a snapshot: its old pots are the mirror's on both sides.
    legacyArchive: potsArchiveOf(await readWbLedgerBody(app.db, { feed: "pots", scope: "" })),
  }),
});
