import { readWorkboardSpeed, type WorkboardSpeedLine } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { ms, table } from "./lag.ts";

const KIND = { open: "opening", move: "move" };

/**
 * `cli workboard:speed`: how long people waited for a screen without placeholders — from the beginning of the page's
 * navigation (`opening`) or from the press (`move`) — and how much of it the screen, already drawn, still asked of Hub.
 * A wait cut short stands apart: how many people left, and after how long. By screen and by login, or by build, the last first.
 */
export async function workboardSpeed(app: Pick<AppContext, "db">, days: number, by: "screen" | "build", now: Date = new Date()): Promise<string> {
  const lines = await readWorkboardSpeed(app.db, new Date(now.getTime() - days * 86_400_000));
  if (lines.length === 0) return `Nothing was measured in the last ${days} d`;
  const time = (value: number | null) => (value === null ? "—" : ms(value));
  const cells = (line: WorkboardSpeedLine) => [
    KIND[line.kind], line.role, String(line.count), time(line.p50Ms), time(line.p95Ms), time(line.waitP50Ms), time(line.waitP95Ms),
    String(line.timeouts), String(line.left), time(line.leftP50Ms),
  ];
  const head = ["", "role", "times", "p50", "p95", "of it asked p50", "p95", "over a minute", "left", "after p50"];
  const of = (what: WorkboardSpeedLine["of"]) => lines.filter((line) => line.of === what);
  const tables = by === "build"
    ? [table(["build", "since", ...head], of("build").sort((one, other) => other.since.getTime() - one.since.getTime())
      .map((line) => [line.build ?? "—", line.since.toISOString().slice(0, 16), ...cells(line)]))]
    : [
      table(["screen", "view", ...head], of("screen").map((line) => [line.screen!, line.view!, ...cells(line)])),
      table(["login", ...head], of("login").map((line) => [String(line.userId), ...cells(line)])),
    ];
  return [`The last ${days} d`, ...tables].join("\n\n");
}
