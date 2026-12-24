import type { WbBuilder, WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../../../bootstrap.ts";
import type { HumanAuthPrincipal } from "../../auth.ts";

/** Everything a check may ask its questions from. */
export interface RowsAsk {
  app: AppContext;
  principal: HumanAuthPrincipal;
  viewer: WbViewer;
  /** Moscow days, today first. */
  days: readonly string[];
  now: Date;
  /** The clock goes on while the questions are asked, and each has its own moment; else every one is asked at `now`. */
  live?: boolean;
}

export interface RowsCheck<Query, Answer> {
  builder: WbBuilder<Query, Answer>;
  /** The questions this reader's screens ask; none — the reader has no such screen. */
  questions(ask: RowsAsk): Promise<readonly Query[]> | readonly Query[];
  /** The question at the moment it is asked, when it names one itself. */
  at?(query: Query, now: Date): Query;
  /** The old read, cut to the fields the builder gives. `app` has the snapshot for its database and no memory. */
  old(app: AppContext, principal: HumanAuthPrincipal, query: Query, now: Date): Promise<Answer>;
  /** The paths where the two are meant to differ, and why: a fault of the old read that the rows do not repeat. */
  known?: Readonly<Record<string, string>>;
  /** Null of the builder is not an answer but «ask the old address»: there is nothing to compare, and it is counted apart. */
  nullLeavesIt?: true;
}

/** A check as the list keeps it: what its question and answer are is its own affair. */
export type AnyRowsCheck = RowsCheck<unknown, unknown>;
export const rowsCheck = <Query, Answer>(check: RowsCheck<Query, Answer>): AnyRowsCheck => check as unknown as AnyRowsCheck;
