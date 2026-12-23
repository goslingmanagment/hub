import type { WbLane, WorkboardRowsMode } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { startPgListener } from "../services/pg-listen.ts";
import { loadEffectiveConfigField } from "../services/effective-config.ts";
import { WbLaneSteps, startWbLane } from "./lane.ts";
import { WB_KINDS } from "./registry.ts";
import { wbRuleHash } from "./rule-hashes.ts";

const LANES: readonly WbLane[] = ["chat", "work"];

/** How long a process goes on by the switch it read last. */
const MODE_KEEP_MS = 3_000;

/**
 * Workboard's rows in the scheduler process: two lanes and the ear for `wb_dirty`. Only the leader starts them, so each
 * lane has one writer. The switch `workboardRows` is read live: `off` throws the marks away and computes nothing.
 */
export async function startWorkboard(app: AppContext, options: { onFatal(error: unknown): void }): Promise<{ stop(): Promise<void> }> {
  // A build without a kind's formula fails here, at the start, and not at the lane's first step.
  const ruleHashes = new Map<string, string>(WB_KINDS.map((kind) => [kind.kind, wbRuleHash(kind.kind)]));
  let read: { at: number; mode: Promise<WorkboardRowsMode> } | null = null;
  const mode = () => {
    if (read === null || Date.now() - read.at >= MODE_KEEP_MS) {
      const asked = loadEffectiveConfigField(app.db, app.config, "workboardRows").then((value) => value ?? "off");
      read = { at: Date.now(), mode: asked };
      // A failed read is not kept: the lane's next look asks again.
      asked.catch(() => {
        read = null;
      });
    }
    return read.mode;
  };
  const laneOf = (lane: WbLane) =>
    startWbLane({ lane, pool: app.pool, logger: app.logger, kinds: WB_KINDS, ruleHashOf: (kind) => ruleHashes.get(kind)!, mode, onFatal: options.onFatal });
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
  return {
    async stop() {
      await listener.close();
      await Promise.all([lanes.chat.stop(), lanes.work.stop()]);
    },
  };
}

/** Asks for every row of these kinds (none named — of all) anew. Null — no such kind in this release. */
export async function rebuildWorkboard(app: AppContext, names: readonly string[]): Promise<{ kind: string; keys: number | null }[]> {
  const steps = LANES.map((lane) => new WbLaneSteps({ lane, pool: app.pool, logger: app.logger, kinds: WB_KINDS, ruleHashOf: wbRuleHash }));
  const asked: { kind: string; keys: number | null }[] = [];
  for (const kind of names.length > 0 ? names : WB_KINDS.map((one) => one.kind)) {
    let keys: number | null = null;
    for (const lane of steps) keys ??= await lane.ask(kind);
    asked.push({ kind, keys });
  }
  return asked;
}
