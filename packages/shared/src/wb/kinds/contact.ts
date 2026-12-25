/** A short, source-backed reading of one chat, independent of the legacy decision.
 * Keys of lines use the platform's message ref, scoped by page and conversation.
 * A socket message keeps that identity in the archive. */
export type ContactSide = "fan" | "us" | "mass" | "auto" | "fundraiser" | "task";
export interface ContactLine {
  ref: string;
  at: string;
  side: ContactSide;
  author: string | null;
  text: string;
  media: number;
}
export interface ContactTurn {
  last: string;
  count: number;
  media: number;
  attachment?: string;
  questions: number;
  question?: string;
  since: string;
}
export type ContactTopic = "pet" | "travel" | "work" | "plans" | "hobby" | "food" | "project" | "nature" | "friends" | "language" | "support" | "style";
export type ContactTag = "topic" | "event" | "nuance" | "promise";
export type ContactLimit = "stop" | "initiative" | "pause";
export interface ContactSource {
  ref: string;
  /** A direct answer or the quote immediately preceding a reply. */
  context?: string;
  kind: ContactTopic | "budget" | "complaint" | "consent" | "permission" | "try" | "commitment" | "request" | "date" | "distance" | "stop";
  /** For a date mentioned in the chat. Always keep the original words beside it. */
  day?: string;
  through?: string;
}
export interface ContactSignal {
  /** The union of the lines behind the signals, once each, in conversation order. */
  lines: ContactLine[];
  signature?: string;
  fan?: ContactTurn;
  us?: ContactTurn;
  other?: string;
  latest: "us" | "fan" | null;
  /** A question and what actually came immediately after it. */
  asked?: { ref: string; reply?: string; match: "direct" | "likely" | "unclear" | "none" };
  earlier?: { ref: string; reply?: string }[];
  /** Separate attempts, leaving immediate replies out, with the most recent starts. */
  attempts: number;
  starts: string[];
  questions: number;
  topic?: ContactSource;
  related?: ContactSource[];
  event?: ContactSource;
  promise?: ContactSource;
  nuances: ContactSource[];
  distance?: ContactSource;
  dates?: ContactSource[];
  request?: ContactSource;
  gap?: true;
  pending?: true;
  uncertain?: string;
  taskRule?: "on_return" | "on_request" | "blocked";
  /** The page's active Online and queue dismissal. It is not a request from the fan. */
  dismissed?: { at: string; by: string | null };
  /** An active order exists. Its code, date and lead come from the reader's own custom rows alone. */
  order?: true;
  /** A recent personal contact on a page outside the reader's scope. */
  beside?: true;
}
export interface ContactEntry {
  revision: number;
  by: string | null;
  at: string;
  memo?: string;
  day?: string;
  line?: ContactLine;
  missing?: true;
}
export interface ContactWork {
  /** Can transfer a colleague's assignment or release a boundary on this very page. */
  manager?: true;
  holder?: {
    revision: number;
    /** A closed assignment can be reclaimed. Another page outside the viewer's grant is never named. */
    active: boolean;
    mine?: boolean;
    name?: string | null;
    at?: string;
    page?: string;
    hidden?: true;
  };
  boundary?: ContactEntry & { condition?: ContactLimit; page?: string; mine?: boolean };
  /** No detail of a decision from a page the reader cannot see. */
  restricted?: true;
  topic?: ContactEntry;
  event?: ContactEntry;
  nuance?: ContactEntry;
  promise?: ContactEntry;
  seen?: { revision: number; basis?: string };
  remind?: { revision: number; day?: string };
}
export type ContactReading = ContactSignal & { work: ContactWork };
