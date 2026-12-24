import { createAppContext } from "./bootstrap.ts";
import { buildApiServer } from "./api/server.ts";
import {
  startFanslySendGuardMonitor,
  type FanslySendGuardMonitor,
} from "./services/fansly-send-guard/monitor.ts";
import {
  startRuntimeHeartbeat,
  type RuntimeHeartbeat,
} from "./services/runtime-heartbeat.ts";
import { startOpsWatchdog, type OpsWatchdog } from "./services/ops-watchdog.ts";

export async function runApiRuntime() {
  const appContext = await createAppContext({ processRole: "api" });
  const server = await buildApiServer(appContext);
  const keepAlive = setInterval(() => {}, 60_000);
  let heartbeat: RuntimeHeartbeat | null = null;
  let watchdog: OpsWatchdog | null = null;
  let sendGuardMonitor: FanslySendGuardMonitor | null = null;

  try {
    await server.listen({
      host: appContext.config.apiHost,
      port: appContext.config.apiPort,
    });
    appContext.logger.info({
      host: appContext.config.apiHost,
      port: appContext.config.apiPort,
    }, "API server started");
    // The one that answers for seconds while a deploy replaces the api (docker-compose.production.yml, api-standby) does
    // nothing but answer: what one api alone may do stays with the other.
    if (process.env.API_STANDBY !== "1") {
      // Advertise as live only once the server is actually accepting connections.
      heartbeat = startRuntimeHeartbeat(appContext, "api", { pools: { main: appContext.pool, analytics: appContext.analyticsPool } });
      // W5.2 (A53): the api is the deadman for the scheduler + sampler — the
      // one long-lived process independent of both — and delivers the pages
      // itself while either is down. The whole context: Telegram egress needs it.
      watchdog = startOpsWatchdog(appContext);
      // Plan §2.5/§10: the alerts of the send guard — a closed page, and any two
      // sends of a page closer than the pause setting (the journal, every
      // source, behind a durable cursor). One api runs it.
      sendGuardMonitor = startFanslySendGuardMonitor(appContext);
    }
  } catch (error) {
    clearInterval(keepAlive);
    await sendGuardMonitor?.stop().catch(() => undefined);
    await watchdog?.stop();
    await heartbeat?.stop().catch(() => undefined);
    await server.close().catch(() => undefined);
    await appContext.close().catch(() => undefined);
    throw error;
  }

  const shutdown = async () => {
    clearInterval(keepAlive);
    // First: Workboard's tabs wait up to 25 s for a change or listen for as long as they are open, and `server.close()`
    // waits for every request under way.
    await server.workboardFeed.drain();
    // The watchdog lets a fallback Telegram send settle its outbox row before
    // the pool ends. These stops are bounded at 5 s each and run side by side,
    // well inside the api's 45 s stop grace (docker-compose.production.yml).
    await Promise.all([
      watchdog?.stop(),
      heartbeat?.stop().catch(() => undefined),
      sendGuardMonitor?.stop().catch(() => undefined),
    ]);
    await server.close();
    await appContext.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
