import { readWbAccess, readWbKinds, readWbRows, type Database, type WbKindState } from "@agency_hub_core/db";
import { wbBuild, WbRowSet, type WbBuilder, type WbKindName, type WbNeed, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ConflictError, RowsNotReadyError, UnauthorizedError } from "../services/errors.ts";
import { wbSignInOf, type WbReader } from "./reader.ts";
import { wbViewerOf } from "./viewer.ts";
import { wbKindOf, wireOf } from "./wire.ts";

/** A builder asks, gets, and may ask for more by what it got: a report, then its sales, then their pages. */
const ROUNDS_MAX = 8;

/** One snapshot of the database for an answer, whatever it is made of. */
export const inWbSnapshot = <T>(db: Database, run: (tx: Database) => Promise<T>): Promise<T> =>
  db.transaction((tx) => run(tx), { isolationLevel: "repeatable read", accessMode: "read only" });

/** Reject a stale reader before reading even the first portion of a document or a catch-up. */
export function inViewerSnapshot<T>(db: Database, reader: WbReader, run: (tx: Database) => Promise<T>): Promise<T> {
  return inWbSnapshot(db, async (tx) => {
    const { mark, expired } = await readWbAccess(tx, reader.signIn ? [reader.signIn] : []);
    if (expired.size) throw new UnauthorizedError();
    if (reader.mark !== undefined && reader.mark !== mark) throw new ConflictError("Workboard access changed while signing in");
    return run(tx);
  });
}

/** The rows of these parts as this reader has them. */
export async function loadWireRows(db: Database, viewer: WbViewer, needs: readonly WbNeed[]): Promise<WireRow[]> {
  return (await readWbRows(db, needs)).flatMap((row) => wireOf(row, viewer) ?? []);
}

/** The kind is computed whole, by this release's shape. A day before its first (`since`) has nothing of it, and that is the answer. */
export function filled(states: ReadonlyMap<string, WbKindState>, name: WbKindName): boolean {
  const kind = wbKindOf(name);
  const state = states.get(name);
  return kind !== undefined && state !== undefined && state.schema === kind.schema && state.filledFrom !== null;
}

/** The answer made of the rows of this snapshot; null — they are not computed yet. */
export async function buildFromRows<Query, Answer>(
  tx: Database, builder: WbBuilder<Query, Answer>, query: Query, viewer: WbViewer, now: Date,
): Promise<{ value: Answer; kinds: ReadonlySet<WbKindName> } | null> {
  const states = await readWbKinds(tx);
  const set = new WbRowSet();
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const built = wbBuild(builder, set, query, viewer, now);
    if (built.ok) return built;
    if (!built.needs.every((need) => filled(states, need.kind))) return null;
    set.load(built.needs, await loadWireRows(tx, viewer, built.needs));
  }
  throw new Error(`Workboard's ${builder.operation} still asks for rows after ${ROUNDS_MAX} rounds`);
}

/** What the rows say to this reader; null — a kind it takes is not computed yet by this release's shape. */
export async function askRows<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer>, query: Query, access?: { mark: string | undefined },
): Promise<{ value: Answer } | null> {
  const viewer = await wbViewerOf(app, principal);
  const build = (tx: Database) => buildFromRows(tx, builder, query, viewer, new Date());
  if (!access) return inWbSnapshot(app.db, build);
  if (access.mark === undefined) throw new ConflictError("Missing Workboard access mark");
  return inViewerSnapshot(app.db, { mark: access.mark, signIn: wbSignInOf(principal), viewer, only: null }, build);
}

/** The same with a plain count behind it: of the days before the sale rule, and of what the rows do not hold yet. */
export async function fromRowsOr<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer | null>, query: Query, count: () => Promise<Answer>,
): Promise<Answer> {
  return (await askRows(app, principal, builder, query))?.value ?? count();
}

/** A GET made of rows. While they are not computed it has no answer («Считаем, минуту», 503), never an empty one. */
export async function fromRows<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer>, query: Query, access?: { mark: string | undefined },
): Promise<Answer> {
  const built = await askRows(app, principal, builder, query, access);
  if (built === null) throw new RowsNotReadyError();
  return built.value;
}
