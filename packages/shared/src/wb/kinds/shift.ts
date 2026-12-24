import type { WrittenBy } from "../own-stats.ts";

/**
 * What a person wrote in a piece of their work: the key is the work's, `<login>:<its start, ms>`. Of its time and pages the
 * row of kind `work` says, of its money the sales; here is what neither has. The person's own alone.
 */
export interface WbShiftDoc {
  /** Within the work, by the page's id: every page of the work and any other they wrote on. */
  pages: Record<string, WbShiftPage>;
  /**
   * Everything they sent up to the next piece of their work, by Moscow day and page: a message sent seconds after the
   * last minute is in no work and still theirs.
   */
  sent: Record<string, Record<string, WrittenBy>>;
}

export interface WbShiftPage {
  platform: string;
  messages: number;
  /** Of them, those with a price. */
  priced: number;
  /** The fans written to and, of them, who bought there after the first message and before the work was over: a mark of each, to count one once. */
  written: string[];
  paid: string[];
}
