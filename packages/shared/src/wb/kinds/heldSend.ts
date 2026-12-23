/** A send of the extension whose outcome nobody reported: its ticket ran out, a person decides. The key is the attempt's id, `p` — the page, `u` — who sent. */
export interface WbHeldSendDoc {
  pageLabel: string;
  fanRef: string;
  username: string;
  instanceId: string;
  purpose: string;
  generationRef: string;
  variant: number;
  partIndex: number;
  partCount: number;
  createdAt: string;
  updatedAt: string;
  ticketExpiresAt: string | null;
  /** The fan's confirmed greeting, the one this send's part confirmed first. */
  greeting: {
    state: string;
    at: string | null;
    source: string | null;
    firstPartIsThisAttempt: boolean;
  };
}
