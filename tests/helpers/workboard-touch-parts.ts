import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { reportKind } from "../../apps/runtime/src/workboard/kinds/report.ts";
import { reportCardKind } from "../../apps/runtime/src/workboard/kinds/reportCard.ts";
import { WB_KINDS } from "../../apps/runtime/src/workboard/registry.ts";
import type { WbKind } from "../../apps/runtime/src/workboard/kind.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./db.ts";
import { REPORTS_NOW, seedReports } from "./reports-fixture.ts";
import { createTestAppContext } from "./runtime.ts";
import { TOUCH_TIMEOUT_MS } from "./timeouts.ts";
import { partOf, trackedTables } from "./workboard-changes.ts";
import { PULSE_NOW, PulseFans } from "./workboard-pulse.ts";
import { RowsBench, type TouchReport } from "./workboard-rows.ts";
import { WaitingTeams } from "./workboard-waiting.ts";

/**
 * The touches (workboard-rows.ts) too long for one file of a shard, shared out among files that run on their own:
 * `wb-<kind>-touch-<at>-of-<N>.integration.test.ts`. The name of a file is all that says which tables it changes, and the
 * text of all N is one. A file fails unless every one of the N is there and says the same, so no table is left to a file
 * nobody has: a kind is shared out among more or fewer files by renaming them all.
 */
const FILE = /^(wb-(\w+)-touch)-(\d+)-of-(\d+)\.integration\.test\.ts$/;

interface Touched {
  kinds: readonly WbKind[];
  now: Date;
  seed(testDb: StartedTestDatabase): Promise<unknown>;
  /** Of the whole touch, whichever file meets them; the other lists are empty. */
  known: Partial<Pick<TouchReport, "idle" | "broken">>;
}

const TOUCHED: Readonly<Record<string, Touched>> = {
  report: {
    kinds: [reportKind, reportCardKind],
    now: REPORTS_NOW,
    seed: (testDb) => seedReports(createTestAppContext(testDb), testDb.pool),
    known: {
      idle: [
        // Read with a reversal's other facts; nothing of an order is in a report.
        "custom_order_payments", "custom_orders",
        // The database lets none of them be changed or taken out; the last example of wb-report adds to them.
        "pot_distribution_parts", "pot_distributions", "reversal_deductions", "shift_handin_versions",
      ],
      // The archive's list of media is a list, always.
      broken: ["message_archive.media_metadata"],
    },
  },
  pulse: {
    kinds: WB_KINDS.filter(({ kind }) => kind === "burst" || kind === "pulse"),
    now: PULSE_NOW,
    seed: async (testDb) => PulseFans.found(await WaitingTeams.found(createTestAppContext(testDb)), PULSE_NOW),
    // Nobody writes an object of nothing there.
    known: { broken: ["fan_pulse_reviews.assessment", "message_archive.media_metadata"] },
  },
};

/** The one test of a file named so. */
export function touchPart(url: string): void {
  const file = path.basename(fileURLToPath(url));
  const [, name, kind, at, of] = FILE.exec(file) ?? [];
  const touched = TOUCHED[kind ?? ""];
  if (touched === undefined) throw new Error(`${file}: which kind it touches is in its name`);
  const part = { at: Number(at) - 1, of: Number(of) };

  it(`the rows of ${kind} learn of every change: part ${at} of ${of}`, async (context) => {
    const folder = path.dirname(fileURLToPath(url));
    const files = (await readdir(folder)).filter((one) => one.startsWith(`${name}-`)).sort();
    expect(files).toEqual(Array.from({ length: part.of }, (_, index) => `${name}-${index + 1}-of-${part.of}.integration.test.ts`).sort());
    expect(new Set(await Promise.all(files.map((one) => readFile(path.join(folder, one), "utf8")))).size, "The parts say different things").toBe(1);

    const testDb = await startIntegrationTestDatabase();
    if (!testDb) return context.skip();
    try {
      await touched.seed(testDb);
      const tables = (await trackedTables(testDb.pool)).map((table) => table.name);
      const here = partOf(tables, part);
      const known = (list: readonly string[] = []) => {
        for (const one of list) expect(tables, one).toContain(tableOf(one));
        return list.filter((one) => here.includes(tableOf(one))).sort();
      };
      const bench = new RowsBench(testDb.pool, touched.kinds);
      bench.now = touched.now;
      const { idle, broken, ...report } = await bench.touch(kind as WbKind["kind"], { part });
      expect({ ...report, idle: idle.sort(), broken: broken.sort() }).toMatchObject({
        missed: [], unseeded: [], unlisted: [], idle: known(touched.known.idle), broken: known(touched.known.broken),
      });
      expect(await bench.failed()).toEqual([]);
    } finally {
      await testDb.stop();
    }
  }, TOUCH_TIMEOUT_MS);
}

/** Of `table`, `table.column`, `table (delete)`. */
const tableOf = (name: string): string => /^\w+/.exec(name)![0];
