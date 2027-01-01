import type { ContactReading } from "./kinds/contact.ts";
import type { WbNeed } from "./rows.ts";
import type { WbCursor, WbHealth, WireChange, WireRow } from "./types.ts";
import type { WbViewerWire } from "./viewer.ts";

/** A part of a kind that is all here: what a builder asks for and what an answer says it holds are one shape. */
export type WbSet = WbNeed;

/** Whose rows a door gives: everything the reader has, or what ChatGoose shows beside one chat. */
export const WB_SCOPES = ["all", "narrow"] as const;
export type WbScope = (typeof WB_SCOPES)[number];

/**
 * What a write's answer says: the cursor its rows are in, and whether they are still being computed. `pending` — the cursor
 * is the soonest they can come at, and a write that moves no row never brings it: whoever waits stops as well at a beat
 * whose lanes are less behind (`dirtyMs`) than the write is old.
 */
export const WB_CURSOR_HEADER = "x-wb-cursor";
export const WB_PENDING_HEADER = "x-wb-pending";

/** Rows of one moment of the database, and what is known of them. */
export interface WbRowsState {
  /** The sum of the kinds' versions of the wire. Another one: this code does not read those rows. */
  schema: number;
  /** The build of Workboard this Hub serves. */
  build: string;
  /** The print of the code that cuts a row for its reader. Another one: a row of the same revision may say something else. */
  cut: string;
  epoch: string;
  /** The stream goes on from here: every change after it comes there, some of them may be in these rows already. */
  cursor: WbCursor;
  now: string;
  /** The reader's own rights, for the builders, and their print, for the stream. */
  viewer: WbViewerWire;
  rights: string;
  rows: WireRow[];
  /** The parts that are here whole once these rows are in: `WbRowSet.load(sets, rows)`. */
  sets: WbSet[];
  /** Asked for and not to be had from the rows: not computed yet, or older than the kind goes back. */
  absent: WbNeed[];
  health: WbHealth;
}

export interface WbRowsAnswer extends WbRowsState {
  /** With pulseThrough, these rows stand in the tab's roster. Complete them by key and exact revision before loading sets. */
  readings?: { i: string; r: number; reading: ContactReading | null }[];
  /** There is more of what was asked: ask with `more` and, on a tier walk, any `held` hints. `cursor` stays the first portion's. */
  more: string | null;
  /** A continuation can come from a newer snapshot. This is its actual cursor, never a stream acknowledgement. */
  readAt?: WbCursor;
  /**
   * Of an answer to `since` alone, which has no rows and no parts: what changed after that place up to `cursor`, of every kind but
   * `WB_ASKED_KINDS`. `workOnly` excludes the chat lane too. Null — the rows are to be asked for anew.
   */
  changes?: WireChange[] | null;
}

/**
 * The page's `<script type="application/json" id="wb-snapshot">`: what its first screen is made of. `Me` and `Nav` are the
 * answers of `me` and `workboardNav`, letter for letter; `Home` — of `accountHomePreferences`, for whose first screen is
 * arranged by it: no row holds it. `rest` — the parts the page brings after them, in its second script.
 */
export type WbSnapshot<Me = unknown, Nav = unknown, Home = unknown> =
  | (WbRowsState & { v: 1; me: Me; nav: Nav; previewId?: number; home?: Home; rest?: WbNeed[] })
  /** Nobody is signed in: the way to the sign-in needs no request. */
  | { v: 1; me: null; build: string };

/** The page's second script (`wb-rest`): the parts that stand behind the first screen, of the same moment. */
export type WbSnapshotRest = Pick<WbRowsState, "rows" | "sets">;
