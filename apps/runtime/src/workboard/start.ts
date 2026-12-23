import type { WbLane } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { startPgListener } from "../services/pg-listen.ts";
import { startWbAudit } from "./audit.ts";
import { startWbDays } from "./day-loop.ts";
import { SaleDays, WB_DAY_KIND } from "./days.ts";
import { WbLaneSteps, startWbLane } from "./lane.ts";
import { startLedgerMirror } from "./ledger-mirror.ts";
import { startLedgerNudge } from "./ledger-nudge.ts";
import { workboardRowsMode } from "./mode.ts";
import { WB_KINDS } from "./registry.ts";
import { wbRuleHash } from "./rule-hashes.ts";

const LANES: readonly WbLane[] = ["chat", "work"];

/**
 * Workboard's rows in the scheduler process: two lanes, the days of sales beside the second (day-loop.ts), the ear for
 * `wb_dirty`, the auditor (audit.ts), the mirror of the ledger and the nudge to it. Only the leader starts them, so each
 * lane and the mirror have one writer. The switch `workboardRows` is read live: `off` throws the marks away, computes
 * nothing and asks the ledger nothing.
 */
export async function startWorkboard(app: AppContext, options: { onFatal(error: unknown): void }): Promise<{ stop(): Promise<void> }> {
  // A build without a kind's formula fails here, at the start, and not at the lane's first step.
  const ruleHashes = new Map<string, string>(WB_KINDS.map((kind) => [kind.kind, wbRuleHash(kind.kind)]));
  const mode = () => workboardRowsMode(app);
  const nudge = startLedgerNudge(app);
  const saleDays = new SaleDays({ logger: app.logger, ruleHash: wbRuleHash(WB_DAY_KIND) });
  const days = startWbDays({ app, mode });
  const laneOf = (lane: WbLane) =>
    startWbLane({
      lane, pool: app.pool, logger: app.logger, kinds: WB_KINDS, ruleHashOf: (kind) => ruleHashes.get(kind)!, mode, onFatal: options.onFatal,
      ...(lane === "work" ? { heard: nudge.heard, days: saleDays, onDays: days.wake } : {}),
    });
  const lanes: Record<WbLane, ReturnType<typeof startWbLane>> = { chat: laneOf("chat"), work: laneOf("work") };
  const wakeAll = () => {
    lanes.chat.wake();
    lanes.work.wake();
  };
  const listener = await startPgListener({
    connectionString: app.config.databaseUrl,
    applicationName: "agency-hub-workboard-lanes",
    channels: { wb_dirty: (lane) => (lane === "chat" || lane === "work" ? lanes[lane].wake() : wakeAll()) },
    onListening: wakeAll,
    logger: app.logger,
  });
  const audit = startWbAudit({
    app, pool: app.pool, kinds: WB_KINDS, ruleHashOf: (kind) => ruleHashes.get(kind)!, mode, wake: (lane) => lanes[lane].wake(), onFatal: options.onFatal,
  });
  const mirror = startLedgerMirror(app);
  return {
    async stop() {
      await listener.close();
      await Promise.all([lanes.chat.stop(), lanes.work.stop(), days.stop(), audit.stop(), mirror.stop(), nudge.stop()]);
    },
  };
}

/** Asks for every row of these kinds (none named — of all; `day` — every day's sales) anew. Null — no such kind in this release. */
export async function rebuildWorkboard(app: AppContext, names: readonly string[]): Promise<{ kind: string; keys: number | null }[]> {
  const steps = LANES.map((lane) => new WbLaneSteps({
    lane, pool: app.pool, logger: app.logger, kinds: WB_KINDS, ruleHashOf: wbRuleHash,
    ...(lane === "work" ? { days: new SaleDays({ logger: app.logger, ruleHash: wbRuleHash(WB_DAY_KIND) }) } : {}),
  }));
  const asked: { kind: string; keys: number | null }[] = [];
  for (const kind of names.length > 0 ? names : [...WB_KINDS.map((one) => one.kind), WB_DAY_KIND]) {
    let keys: number | null = null;
    for (const lane of steps) keys ??= await lane.ask(kind);
    asked.push({ kind, keys });
  }
  return asked;
}
