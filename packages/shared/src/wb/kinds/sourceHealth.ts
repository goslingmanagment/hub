/** Whether a page's messages reach Hub now. The key is the page. */
export interface WbSourceHealthDoc {
  /** `live` — at once, `delayed` — with a delay, `stopped` — they do not. */
  state: "live" | "delayed" | "stopped";
  reason: "socket_down" | "socket_ahead" | "browser_off" | "hold" | "of_backlog" | "of_paused" | null;
  /** Stopped: everything before this minute is here. Null — never was, or it is not stopped. */
  since: string | null;
}
