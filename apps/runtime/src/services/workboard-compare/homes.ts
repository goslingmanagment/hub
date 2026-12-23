import { listOwnerLoginIds, listSaleHomes, type Database } from "@agency_hub_core/db";

import { computeHomesNow } from "../homes-now.ts";
import { readScreenHomes, screenHomesOf } from "../sale-rule-screens.ts";
import { exceptAll, type CompareResult } from "./index.ts";

/**
 * `workboard:compare`'s `homes`: a closed Moscow day's homes as `sale_homes` stores them against the same day computed
 * now (homes-now.ts, the computation the api's memory keeps), both as the screens read them: the kind, the reason, each
 * share, its work and its day. The day's settled rows alone: a sale still waiting, one no row has yet, and a row that
 * gives an owner's login a share are the ones the screens compute now anyway.
 */
export async function compareDayHomes(db: Database, input: { from: Date; to: Date; now: Date }): Promise<CompareResult> {
  const started = performance.now();
  const owners = await listOwnerLoginIds(db);
  const settled = (await listSaleHomes(db, { from: input.from, to: input.to }))
    .filter((row) => row.home !== "waiting" && !row.shares.some((share) => owners.has(share.userId)));
  // Nothing of them is open or missing: the stored rows as the screens show them, not one computed.
  const stored = await readScreenHomes(db, { sales: settled, openFrom: Number.POSITIVE_INFINITY, now: input.now, live: false });
  const read = performance.now();
  if (stored.size === 0) return { rows: 0, onlyOld: 0, onlyNew: 0, oldMs: read - started, newMs: 0 };
  const computed = await screenHomesOf(db, await computeHomesNow(db, { ...input, only: new Set(stored.keys()) }));
  return {
    rows: stored.size, ...exceptAll([...stored.values()], [...computed.values()]),
    oldMs: read - started, newMs: performance.now() - read,
  };
}
