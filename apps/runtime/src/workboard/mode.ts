import type { Database } from "@agency_hub_core/db";
import type { WorkboardRowsMode } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { loadEffectiveConfigField } from "../services/effective-config.ts";

const MODE_KEEP_MS = 3_000;
const modes = new WeakMap<Database, { at: number; mode: Promise<WorkboardRowsMode> }>();

/** How far the rows have come (the switch `workboardRows`), asked of the database at most every three seconds. */
export function workboardRowsMode(app: Pick<AppContext, "db" | "config">): Promise<WorkboardRowsMode> {
  const known = modes.get(app.db);
  if (known !== undefined && Date.now() - known.at < MODE_KEEP_MS) return known.mode;
  const mode = loadEffectiveConfigField(app.db, app.config, "workboardRows").then((value) => value ?? "off");
  modes.set(app.db, { at: Date.now(), mode });
  // A failed read is not kept.
  mode.catch(() => modes.delete(app.db));
  return mode;
}
