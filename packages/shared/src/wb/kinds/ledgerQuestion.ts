/** The open questions «whose is this sale» the ledger keeps, all in the row `open`: the owner's alone. */
export interface WbLedgerQuestionDoc {
  /** Without it: Hub cannot read what the ledger answered, so the ledger is asked. */
  questions?: {
    /** They wait for the owner; the oldest first. */
    owner: WbLedgerQuestion[];
    /** The chatters settle these among themselves. */
    chatters: WbLedgerQuestion[];
  };
}

export interface WbLedgerQuestion {
  id: number;
  pageLabel: string;
  fanRef: string | null;
  fanName: string | null;
  transactionRef: string | null;
  netMills: number | null;
  occurredAt: string | null;
  question: string;
  who: string;
  askedAt: string;
  sourceLink: string | null;
  note: string;
}
