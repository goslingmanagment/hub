import type { Command } from "commander";

import { createDb, createPool } from "@agency_hub_core/db";

import { readOnlyConnectionString } from "./sale-rule-cli.ts";
import { checkLine, compareShiftNumbers, memoryStore, refreshShiftNumbers, tableStore, SHIFT_NUMBERS_CHECK_DAYS } from "./shift-numbers.ts";

const DAY_MS = 86_400_000;

/**
 * `shift-numbers:check` — the shadow check of the stored shift numbers (shift-numbers.ts), read-only: every closed
 * shift of the last days counted live against its row. `--memory` first fills the rows in memory with the same function
 * the job writes with (a database without the table, or one that may not be written, such as production through the
 * read-only probe).
 */
export function registerShiftNumbersCommands(program: Command): void {
  program
    .command("shift-numbers:check")
    .description("Stored shift numbers against the live count (read-only)")
    .option("--days <n>", "the window, days back from now", String(SHIFT_NUMBERS_CHECK_DAYS))
    .option("--memory", "fill the rows in memory first (the table is not read)")
    .option("--json", "the result as JSON")
    .action(async (options) => {
      const url = process.env.DATABASE_URL;
      if (url === undefined || url === "") throw new Error("DATABASE_URL is not set");
      const days = Number(options.days);
      if (!Number.isInteger(days) || days < 1 || days > 31) throw new Error("--days: 1 to 31");
      const report = await checkShiftNumbersReadOnly(url, { days, memory: options.memory === true });
      if (options.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(report.line);
        if (report.rowsFillMs !== null) console.log(`rows filled in memory in ${report.rowsFillMs} ms`);
      }
    });
}

/** The check on a read-only session of `url` (the CLI, and the production probe). */
export async function checkShiftNumbersReadOnly(url: string, input: { days: number; memory: boolean }) {
  const { days } = input;
  const pool = createPool(readOnlyConnectionString(url), { applicationName: "hub-shift-numbers-check" });
  try {
    const check = await pool.query<{ default_transaction_read_only: string }>("show default_transaction_read_only");
    if (check.rows[0]?.default_transaction_read_only !== "on") throw new Error("the session is not read-only: refusing to run");
    const app = { db: createDb(pool) };
    const now = new Date();
    const from = new Date(now.getTime() - days * DAY_MS);
    const store = input.memory ? memoryStore() : tableStore(app.db);

    let fillMs: number | null = null;
    if (input.memory) {
      const fillStart = Date.now();
      await refreshShiftNumbers(app, { from, now, store });
      fillMs = Date.now() - fillStart;
    }

    const result = await compareShiftNumbers(app, { from, now: new Date(), store });
    return { days, ...result, rowsFillMs: fillMs, line: checkLine(result) };
  } finally {
    await pool.end();
  }
}
