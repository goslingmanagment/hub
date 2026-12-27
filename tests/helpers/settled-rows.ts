import { vi } from "vitest";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import type * as OwnWrite from "../../apps/runtime/src/workboard/own-write.ts";
import type * as RowsRead from "../../apps/runtime/src/workboard/rows-read.ts";

/**
 * The api answers Workboard's screens from the rows the worker's projector keeps, and a test has no worker. So a test's own
 * answer first has every change taken into the rows, as a moment later in life, and the answer of a write waits for nobody.
 * A test that watches the projector itself settles the rows by hand (`RowsBench`), and everything is as in life.
 */
const projector = () => import("./settle-for-answer.ts");
const bench = () => import("./workboard-rows.ts");

vi.mock("../../apps/runtime/src/workboard/rows-read.ts", async (original) => {
  const real = await original<typeof RowsRead>();
  const settled = async ({ pool }: AppContext): Promise<void> => {
    // A unit test's app has a database made by hand, or none.
    if (typeof (pool as AppContext["pool"] | undefined)?.connect === "function") await (await projector()).settleForAnswer(pool);
  };
  return {
    ...real,
    askRows: async (app, ...rest) => { await settled(app); return real.askRows(app, ...rest); },
    fromRows: async (app, ...rest) => { await settled(app); return real.fromRows(app, ...rest); },
    fromRowsOr: async (app, ...rest) => { await settled(app); return real.fromRowsOr(app, ...rest); },
  } satisfies typeof RowsRead;
});

vi.mock("../../apps/runtime/src/workboard/own-write.ts", async (original) => {
  const real = await original<typeof OwnWrite>();
  return {
    ...real,
    awaitOwnWrite: async (app, ...rest) => ((await bench()).settledByHand.has(app.pool) ? real.awaitOwnWrite(app, ...rest) : null),
  } satisfies typeof OwnWrite;
});
