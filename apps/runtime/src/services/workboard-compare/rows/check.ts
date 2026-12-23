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
}

export interface RowsCheck<Query, Answer> {
  builder: WbBuilder<Query, Answer>;
  /** The questions this reader's screens ask; none — the reader has no such screen. */
  questions(ask: RowsAsk): Promise<readonly Query[]> | readonly Query[];
  /** The old read, cut to the fields the builder gives. `app` has the snapshot for its database and no memory. */
  old(app: AppContext, principal: HumanAuthPrincipal, query: Query, now: Date): Promise<Answer>;
  /** The paths where the two are meant to differ, and why: a fault of the old read that the rows do not repeat. */
  known?: Readonly<Record<string, string>>;
}

/** A check as the list keeps it: what its question and answer are is its own affair. */
export type AnyRowsCheck = RowsCheck<unknown, unknown>;
export const rowsCheck = <Query, Answer>(check: RowsCheck<Query, Answer>): AnyRowsCheck => check as unknown as AnyRowsCheck;
