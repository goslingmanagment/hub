import { readWorkboardSpeed, type WorkboardSpeedLine } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { ms, table } from "./lag.ts";

const KIND = { open: "opening", move: "move" };

/**
 * `cli workboard:speed`: how long people waited for a screen without placeholders — from the beginning of the page's
 * navigation (`opening`) or from the press (`move`) — and how much of it the screen, already drawn, still asked of Hub.
 */
export async function workboardSpeed(app: Pick<AppContext, "db">, days: number, now: Date = new Date()): Promise<string> {
  const lines = await readWorkboardSpeed(app.db, new Date(now.getTime() - days * 86_400_000));
  if (lines.length === 0) return `Nothing was measured in the last ${days} d`;
  const cells = (line: WorkboardSpeedLine) =>
    [KIND[line.kind], line.role, String(line.count), ms(line.p50Ms), ms(line.p95Ms), ms(line.waitP50Ms), ms(line.waitP95Ms)];
  const head = ["", "role", "times", "p50", "p95", "of it asked p50", "p95"];
  return [
    `The last ${days} d`,
    "",
    table(["screen", "view", ...head], lines.flatMap((line) => (line.screen === null ? [] : [[line.screen, line.view ?? "", ...cells(line)]]))),
    "",
    table(["login", ...head], lines.flatMap((line) => (line.userId === null ? [] : [[String(line.userId), ...cells(line)]]))),
  ].join("\n");
}
