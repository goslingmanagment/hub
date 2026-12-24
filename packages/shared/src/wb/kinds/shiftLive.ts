import type { Platform } from "../../types.ts";

/**
 * Who waits for a person in their shift going on: the key is the shift's row of kind `work`, a shift that is over has no
 * row. It keeps moments; which of them are late by now, and by how much, is counted when they are asked (`shiftLiveAt`).
 */
export interface WbShiftLiveDoc {
  /** The person's PPVs of the shift not bought and with no follow-up, however young, by when they were sent. */
  ppvs: Array<{ chat: string; at: string; /** The fan wrote after it. */ fanWrote: boolean; /** PPV after PPV with nothing between. */ twoInRow: boolean }>;
  /** The payments of the shift with no word to the fan since. `knownAt` — when Hub could know of it. */
  paid: Array<{ chat: string; kind: "ppv" | "tip"; at: string; knownAt: string }>;
  /** The fans waiting for an answer, `cameBack` — wrote again after a silence. */
  waits: Array<{ chat: string; since: string; cameBack: boolean }>;
  pace: WbShiftPace;
  /** The pages whose events reach Hub late, and since when. */
  late: Array<{ pageLabel: string; since: string }>;
  /** Of the chats above, the ones a screen may name, by their key. */
  chats: Record<string, WbShiftLiveChat>;
}

export interface WbShiftLiveChat {
  pageLabel: string;
  platform: Platform;
  conversationRef: string;
  /** Null — Hub knows no name of the fan. */
  fanName: string | null;
  /** The fan was seen online in the last minutes; no field — not seen. */
  online?: true;
}

/** The person's replies, the last hour's beside the whole shift's; a median is null without a reply. */
export interface WbShiftPace {
  hourMedianSeconds: number | null;
  hourReplies: number;
  shiftMedianSeconds: number | null;
  shiftReplies: number;
}
