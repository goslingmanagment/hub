import pg from "pg";

import type { AppContext } from "../bootstrap.ts";

// One LISTEN connection for one consumer in a process. A plain client outside
// the pool: a subscription belongs to its session, and a pooled session goes
// to whoever asks next.
//
// A notification is a hint, never the data: Postgres drops it when nobody
// listens. So the caller reads the truth from its tables on every wake-up, and
// `onListening` runs after each (re)connection to catch up what was sent
// while nobody listened.

export const PG_LISTEN_RECONNECT_MIN_MS = 1_000;
export const PG_LISTEN_RECONNECT_MAX_MS = 30_000;
const PG_LISTEN_CONNECT_TIMEOUT_MS = 5_000;

export interface PgListenerOptions {
  connectionString: string;
  /** The connection's `pg_stat_activity.application_name`. */
  applicationName: string;
  /** What each channel's notification does. Runs on the socket's event: quick,
   *  and an error it throws is logged. */
  channels: Readonly<Record<string, (payload: string) => void>>;
  /** After the first connection and after each reconnection, with every channel
   *  already subscribed. A failure is logged. */
  onListening?: () => void | Promise<void>;
  logger: Pick<AppContext["logger"], "warn">;
  /** The pause before a reconnection, doubled up to `maxMs` until one succeeds. */
  reconnect?: { minMs: number; maxMs: number };
}

export interface PgListener {
  readonly listening: boolean;
  /** No handler starts after this; a catch-up in progress is waited for. */
  close(): Promise<void>;
}

/** Resolves after the first attempt, whatever its outcome: a database that is
 *  not there yet is retried like a lost connection. */
export async function startPgListener(options: PgListenerOptions): Promise<PgListener> {
  const { applicationName, channels, logger } = options;
  const { minMs, maxMs } = options.reconnect
    ?? { minMs: PG_LISTEN_RECONNECT_MIN_MS, maxMs: PG_LISTEN_RECONNECT_MAX_MS };
  let client: pg.Client | null = null;
  let connecting: Promise<void> = Promise.resolve();
  let catchingUp: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delayMs = minMs;
  let closed = false;

  const reconnectLater = () => {
    if (closed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      connecting = connect();
    }, delayMs);
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, maxMs);
  };

  const connect = async () => {
    const next = new pg.Client({
      connectionString: options.connectionString,
      application_name: applicationName,
      connectionTimeoutMillis: PG_LISTEN_CONNECT_TIMEOUT_MS,
      keepAlive: true,
    });
    const lost = () => {
      if (client !== next) return;
      client = null;
      void next.end().catch(() => undefined);
      logger.warn({ applicationName }, "Postgres LISTEN connection lost; reconnecting");
      reconnectLater();
    };
    next.on("error", lost);
    next.on("end", lost);
    next.on("notification", (message) => {
      if (closed) return;
      try {
        channels[message.channel]?.(message.payload ?? "");
      } catch (error) {
        logger.warn({ err: error, applicationName, channel: message.channel }, "Postgres notification handler failed");
      }
    });
    try {
      await next.connect();
      for (const channel of Object.keys(channels)) await next.query(`listen ${next.escapeIdentifier(channel)}`);
    } catch (error) {
      void next.end().catch(() => undefined);
      if (!closed) logger.warn({ err: error, applicationName }, "Postgres LISTEN connection failed; retrying");
      reconnectLater();
      return;
    }
    if (closed) {
      await next.end().catch(() => undefined);
      return;
    }
    client = next;
    delayMs = minMs;
    catchingUp = catchUp();
  };

  const catchUp = async () => {
    try {
      await options.onListening?.();
    } catch (error) {
      logger.warn({ err: error, applicationName }, "Postgres LISTEN is up, but catching up what it missed failed");
    }
  };

  connecting = connect();
  await connecting;

  return {
    get listening() {
      return client !== null;
    },
    async close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const current = client;
      client = null;
      await current?.end().catch(() => undefined);
      await connecting;
      await catchingUp;
    },
  };
}
