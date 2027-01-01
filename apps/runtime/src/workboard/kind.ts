import type { WbMark, WbRowChange, WbRowPlace } from "@agency_hub_core/db";
import type { WbAudience, WbKindName, WbLane, WbViewer } from "@agency_hub_core/shared";

import type { WbRead } from "./read.ts";

/**
 * What a kind of row is. One file a kind in kinds/, listed in registry.ts; the projector knows nothing else of it: which
 * marks lead to which keys, how the rows are computed, who sees what.
 *
 * A kind is pure but for its reads: the moment comes as `now`, its SQL asks for no clock (read.ts), and it imports nothing
 * of services/ (ESLint). It decides nothing: whatever writes money reads the source tables itself.
 */

/** A kind of a lane is computed after the lower stages, in the same transaction, and may read their rows. */
export type WbStage = 1 | 2 | 3 | 4 | 5;

/** A tracked table (0487 `wb_track`): its marks → the keys to compute. A mark `T` (the table was emptied) names no row. */
export interface WbTableInput {
  table: string;
  rows?: undefined;
  view?: undefined;
  timed?: undefined;
  /** How long marks may gather before they are taken: the minutes of activity, not a message. */
  coalesceMs?: number;
  keysOf(marks: readonly WbMark[], db: WbRead, now: Date): Promise<readonly string[]>;
  /**
   * The rows that only look around at such a thing, and mostly stay as they were: computed `ms` later, once for all the
   * marks that led to them meanwhile.
   */
  later?: { ms: number; keysOf(marks: readonly WbMark[], db: WbRead, now: Date): Promise<readonly string[]> };
}

/** Rows of a lower stage: what changed among them in this very step → the keys to compute. */
export interface WbRowsInput {
  rows: WbKindName;
  table?: undefined;
  view?: undefined;
  timed?: undefined;
  keysOf(changes: readonly WbRowChange[], db: WbRead, now: Date): Promise<readonly string[]>;
}

/** A view of columns too noisy to mark. Nobody says they changed, so every row of the kind has to have its `dueAt`. */
export interface WbTimerInput {
  view: `wb_v_${string}`;
  table?: undefined;
  rows?: undefined;
  timed?: undefined;
  /**
   * The fields of a row made of it (`ownerDoc.seen`): between two moments of the row they may differ from the data, and the
   * auditor takes a difference in any other for a mistake. Not given — all of them.
   */
  feeds?: readonly string[];
}

/**
 * A tracked table whose marks the kind lets pass: it changes with every message, and the row that reads it counts itself
 * anew by its `dueAt` within the minute. As with a view, every row of the kind has to have one.
 */
export interface WbTimedInput {
  timed: string;
  table?: undefined;
  rows?: undefined;
  view?: undefined;
}

export type WbInput = WbTableInput | WbRowsInput | WbTimerInput | WbTimedInput;

/** What the kind reads and hears nothing of. */
export const readsByTimer = (input: WbInput): boolean => input.view !== undefined || input.timed !== undefined;

export interface WbComputed<Doc = unknown, OwnerDoc = unknown> extends WbRowPlace {
  key: string;
  doc: Doc;
  /** What only the live owner gets; null — nothing. */
  ownerDoc: OwnerDoc;
  audience: WbAudience;
  /** When the row changes by time alone (`probeDue`). Has to be said: null — it does not depend on time. */
  dueAt: Date | null;
}

/** A stored row as `forViewer` takes it. */
export interface WbRow<Doc = unknown, OwnerDoc = unknown> extends WbRowPlace {
  key: string;
  rev: number;
  doc: Doc;
  ownerDoc: OwnerDoc;
}

export interface WbKind<Doc = unknown, OwnerDoc = unknown> {
  kind: WbKindName;
  lane: WbLane;
  stage: WbStage;
  /** Raised when the shape of the wire changes. */
  schema: number;
  /** The first Moscow day `allKeys` names keys of; not given — there is no such day. There is nothing of an older one. */
  since?: string;
  inputs: readonly WbInput[];
  /** Rebuild this small first-stage input before computing its readers, then ask for each reader once in full.
   * For membership in a set, a missing row can only mean "not in it" after the last slice. */
  rebuildFirst?: true;
  /** How many of its rows a step computes: a row that costs tenths of a second leaves the lane to the others. Not given — two hundred. */
  atOnce?: number;
  /** The rows of these keys. One it does not answer for is deleted. */
  compute(db: WbRead, keys: readonly string[], now: Date): Promise<readonly WbComputed<Doc, OwnerDoc>[]>;
  /** Every key there should be: the first fill, a rebuild and the auditor go through them. Short texts, thousands at most. */
  allKeys(db: WbRead, now: Date): Promise<readonly string[]>;
  /** The moment of these rows has come: the other keys that same moment makes or ends. Not given — each row changes alone. */
  dueKeys?(keys: readonly string[], db: WbRead, now: Date): Promise<readonly string[]>;
  /** Which fields this reader gets, on the server. Whether they get the row at all is its audience's to say. */
  forViewer(row: WbRow<Doc, OwnerDoc>, viewer: WbViewer): object;
}
