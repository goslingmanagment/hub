import { readWbKinds, readWbRows, type Database, type WbKindState } from "@agency_hub_core/db";
import { wbBuild, WbRowSet, type WbBuilder, type WbKindName, type WbNeed, type WbViewer, type WireRow, type WorkboardRowsMode } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { loadEffectiveConfigField } from "../services/effective-config.ts";
import { wbViewerOf } from "./viewer.ts";
import { wbKindOf, wireOf } from "./wire.ts";

/** A builder asks, gets, and may ask for more by what it got: a report, then its sales, then their pages. */
const ROUNDS_MAX = 8;

/** One snapshot of the database for an answer, whatever it is made of. */
export const inWbSnapshot = <T>(db: Database, run: (tx: Database) => Promise<T>): Promise<T> =>
  db.transaction((tx) => run(tx), { isolationLevel: "repeatable read", accessMode: "read only" });

/** The rows of these parts as this reader has them. */
export async function loadWireRows(db: Database, viewer: WbViewer, needs: readonly WbNeed[]): Promise<WireRow[]> {
  return (await readWbRows(db, needs)).flatMap((row) => wireOf(row, viewer) ?? []);
}

/** The part of a kind is computed whole, by this release's shape. */
function filled(states: ReadonlyMap<string, WbKindState>, need: WbNeed): boolean {
  const kind = wbKindOf(need.kind);
  const state = states.get(need.kind);
  if (kind === undefined || state === undefined || state.schema !== kind.schema || state.filledFrom === null) return false;
  return need.days === undefined || need.days.from >= state.filledFrom;
}

/** A row asked for by name and not found, of a kind that starts on some day: it may be of a day before. */
const mayBeOlder = ({ kind, keys }: WbNeed, rows: readonly WireRow[]): boolean =>
  keys !== undefined && wbKindOf(kind)?.since !== undefined && keys.some((key) => !rows.some((row) => row.k === kind && row.i === key));

/**
 * The answer made of the rows of this snapshot; null — they do not go that far back, or are not computed yet. `arrange` is
 * the check's: an answer must not depend on the order the rows come in.
 */
export async function buildFromRows<Query, Answer>(
  tx: Database, builder: WbBuilder<Query, Answer>, query: Query, viewer: WbViewer, now: Date,
  arrange: (rows: WireRow[]) => WireRow[] = (rows) => rows,
): Promise<{ value: Answer; kinds: ReadonlySet<WbKindName> } | null> {
  const states = await readWbKinds(tx);
  const set = new WbRowSet();
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const built = wbBuild(builder, set, query, viewer, now);
    if (built.ok) return built;
    if (!built.needs.every((need) => filled(states, need))) return null;
    const rows = arrange(await loadWireRows(tx, viewer, built.needs));
    if (built.needs.some((need) => mayBeOlder(need, rows))) return null;
    set.load(built.needs, rows);
  }
  throw new Error(`Workboard's ${builder.operation} still asks for rows after ${ROUNDS_MAX} rounds`);
}

const MODE_KEEP_MS = 3_000;
const modes = new WeakMap<Database, { at: number; mode: Promise<WorkboardRowsMode> }>();

/** How far the rows have come, asked of the database at most every three seconds. */
export function workboardRowsMode(app: Pick<AppContext, "db" | "config">): Promise<WorkboardRowsMode> {
  const known = modes.get(app.db);
  if (known !== undefined && Date.now() - known.at < MODE_KEEP_MS) return known.mode;
  const mode = loadEffectiveConfigField(app.db, app.config, "workboardRows").then((value) => value ?? "off");
  modes.set(app.db, { at: Date.now(), mode });
  // A failed read is not kept.
  mode.catch(() => modes.delete(app.db));
  return mode;
}

/** Whether this reader is answered from the rows. «Глазами чаттера» is the owner's own look, but another person's answer. */
export async function servedFromRows(app: Pick<AppContext, "db" | "config">, principal: HumanAuthPrincipal): Promise<boolean> {
  const mode = await workboardRowsMode(app);
  return mode === "serve" || (mode === "serve:owner" && principal.user.role === "owner");
}

/** An old GET: from the rows where they are ready for this reader, else as before. */
export async function fromRows<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer>, query: Query, old: () => Promise<Answer>,
): Promise<Answer> {
  if (!await servedFromRows(app, principal)) return old();
  const viewer = await wbViewerOf(app, principal);
  const built = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, builder, query, viewer, new Date()));
  return built === null ? old() : built.value;
}
