import { readFile } from "node:fs/promises";
import { sendGapReport } from "./send-gap-report.ts";
import { InvalidArgumentError, type Command } from "commander";

import { createDb, createPool, readSaleRuleSwitch, setSaleRuleSwitch } from "@agency_hub_core/db";

import { createAppContext } from "../bootstrap.ts";
import { refreshSaleHomes } from "./sale-homes.ts";
import { formatBeforeAfter, runBeforeAfter } from "./sale-rule-before-after.ts";
import { syncShiftRowsSince } from "./shift-rows.ts";

/**
 * The one rule of whose a sale is and the shift rows, from a terminal:
 *  - `sale-rule:compare` — read-only on Hub alone: «было и стало» of the screens' switch (sale-rule-before-after.ts),
 *    «Смены» off and on from `--screens-from`. It forces its own session read-only and refuses to run if the database
 *    does not say so.
 *  - `sale-homes:refresh`, `shifts:sync` — write Hub's own shadow tables (`sale_homes`, `shifts`), as their jobs do.
 *  - `sale-rule:switch` — the screens' switch to the rule (off until the owner's date).
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function parseDay(value: string): string {
  if (!DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new InvalidArgumentError("a Moscow day, YYYY-MM-DD");
  return value;
}

function parseDays(value: string): number {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 62) throw new InvalidArgumentError("1 to 62 days");
  return days;
}

const mskStart = (day: string) => new Date(`${day}T00:00:00+03:00`);

/** A connection string whose every session is read-only, whatever the string already sets. */
export function readOnlyConnectionString(url: string): string {
  const parsed = new URL(url);
  const options = parsed.searchParams.get("options");
  parsed.searchParams.set("options", `${options === null ? "" : `${options} `}-c default_transaction_read_only=on`);
  return parsed.toString();
}

export function registerSaleRuleCommands(program: Command): void {
  program.command("send-gap:report")
    .description("Sales during gaps in client authorship, read only")
    .requiredOption("--page <label>").requiredOption("--from <iso>").requiredOption("--to <iso>")
    .option("--session-log <path>", "ChatSpace session export").option("--account <id>", "ChatSpace account of this page")
    .action(async (options: { page: string; from: string; to: string; sessionLog?: string; account?: string }) => {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error("DATABASE_URL is not set");
      const from = new Date(options.from);
      const to = new Date(options.to);
      if (!(from < to)) throw new Error("Invalid window");
      if (options.sessionLog && !options.account) throw new Error("Supply --account with --session-log");
      const log = options.sessionLog ? await readFile(options.sessionLog, "utf8") : "";
      const pool = createPool(readOnlyConnectionString(url), { applicationName: "hub-send-gap-report" });
      try {
        const result = await sendGapReport(createDb(pool), options.page, from, to, log, options.account);
        console.log(JSON.stringify(result));
      } finally {
        await pool.end();
      }
    });

  program
    .command("sale-rule:compare")
    .description("«Было и стало» of the screens' switch: «Смены» off and on, per person and day (read-only)")
    .requiredOption("--from <day>", "first Moscow day, YYYY-MM-DD", parseDay)
    .option("--to <day>", "last Moscow day, YYYY-MM-DD (default: --from)", parseDay)
    .option("--before-after", "«было и стало» of the screens' switch (default and only mode)")
    .option("--screens-from <day>", "the switch's first Moscow day (default: --from)", parseDay)
    .option("--homes <stored|live>", "the homes as the screens read them (stored, the open window now) or all computed now", "stored")
    .option("--json", "the whole comparison as JSON")
    .action(async (options) => {
      const url = process.env.DATABASE_URL;
      if (url === undefined || url === "") throw new Error("DATABASE_URL is not set");
      const first = options.from as string;
      const last = (options.to as string | undefined) ?? first;
      if (last < first) throw new Error("--to is before --from");
      if (options.homes !== "stored" && options.homes !== "live") throw new Error("--homes: stored or live");
      const pool = createPool(readOnlyConnectionString(url), { applicationName: "hub-sale-rule-compare" });
      try {
        const db = createDb(pool);
        const check = await pool.query<{ default_transaction_read_only: string }>("show default_transaction_read_only");
        if (check.rows[0]?.default_transaction_read_only !== "on") throw new Error("the session is not read-only: refusing to run");
        const report = await runBeforeAfter(db, {
          first, last, screensFrom: (options.screensFrom as string | undefined) ?? first, live: options.homes === "live", now: new Date(),
        });
        console.log(options.json ? JSON.stringify(report, null, 2) : formatBeforeAfter(report));
      } finally {
        await pool.end();
      }
    });

  program
    .command("sale-homes:refresh")
    .description("Recompute whose each sale of the Moscow days is (sale_homes) by the people registry's slots, as the hourly job does for two weeks")
    .requiredOption("--from <day>", "first Moscow day, YYYY-MM-DD", parseDay)
    .option("--to <day>", "last Moscow day, YYYY-MM-DD (default: today)", parseDay)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const now = new Date();
        const to = options.to === undefined ? now : new Date(Math.min(now.getTime(), mskStart(String(options.to)).getTime() + DAY_MS));
        const result = await refreshSaleHomes(app.db, { from: mskStart(String(options.from)), to });
        console.log(`sale homes: ${result.sales} sales, ${result.written} rows written`);
      } finally {
        await app.close();
      }
    });

  program
    .command("shifts:sync")
    .description("Write everyone's shifts of the last days as rows with a stable id (shifts), as the job does for two days")
    .option("--days <n>", "how many days back", parseDays, 14)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const now = new Date();
        const result = await syncShiftRowsSince(app.db, { from: new Date(now.getTime() - (options.days as number) * DAY_MS), now });
        console.log(`shifts: opened ${result.opened}, updated ${result.updated}, merged ${result.merged}, dropped ${result.dropped}, traced ${result.traced}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("sale-rule:switch")
    .description("The screens' switch to the one rule of whose a sale is: show it, or set the owner's date")
    .option("--screens-from <day>", "the first Moscow day the screens count by the rule", parseDay)
    .option("--off", "turn it off")
    .option("--by <who>", "whose word it is (with --screens-from or --off)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        if (options.screensFrom !== undefined || options.off === true) {
          if (options.screensFrom !== undefined && options.off === true) throw new Error("--screens-from or --off, not both");
          if (typeof options.by !== "string" || options.by.trim() === "") throw new Error("--by: whose word it is");
          await setSaleRuleSwitch(app.db, { screensFrom: options.off === true ? null : String(options.screensFrom), setBy: options.by.trim(), at: new Date() });
        }
        const state = await readSaleRuleSwitch(app.db);
        console.log(state.screensFrom === null ? "off: the screens count as before" : `on from ${state.screensFrom} (${state.setBy ?? "?"}, ${state.setAt?.toISOString() ?? "?"})`);
      } finally {
        await app.close();
      }
    });
}
