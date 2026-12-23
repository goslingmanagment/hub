type Freshness = "ready" | "waiting" | "late" | "unknown";

/** What a source's screen says of the data itself, looked at by timer. The key is the source's binding. */
export interface WbSourceSyncDoc {
  /** The server's ChatSpace tab can open a chat of this page. */
  chatReady: boolean;
  /** The end of the last whole walk of the link's subscribers. */
  walkedAt: string | null;
  roster: { cadenceSeconds: number; state: Freshness };
  dialogs: { cadenceSeconds: number; state: Freshness; at: string | null };
  /** Member → when they were last seen online. */
  online: Record<string, string>;
}
