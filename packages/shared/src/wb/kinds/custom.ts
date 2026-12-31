import type { CustomOrderFacts, CustomOrderState, CustomPaidWordKind, CustomPhase } from "../../custom-order-rules.ts";

export interface WbCustomFan {
  platform: string;
  fanRef: string;
  username: string | null;
  displayName: string | null;
}

/**
 * An order of a custom: the fields of the contract (`customOrderSchema`) that hold still while the order does. What is
 * counted from the moment (the days left, whether it burns and why, the timer) is `customOrderAt`'s.
 */
export interface WbCustomOrder {
  pageLabel: string | null;
  platform: string | null;
  model: string | null;
  modelSlug: string | null;
  fan: WbCustomFan | null;
  buyer: string | null;
  fanErased: boolean;
  what: string;
  deadlineOn: string | null;
  deadlineDefault: boolean;
  state: CustomOrderState;
  leader: { name: string | null; phase: CustomPhase; product: "workboard" | "contentops" } | null;
  stateAt: string;
  stateNote: string | null;
  stateRef: string | null;
  paidGrossMills: number;
  paidNetMills: number;
  payments: number;
  /** The first sale that pays it: the forwarding timer runs from it. */
  firstPaidAt: string | null;
  givenAt: string | null;
  givenMessageRef: string | null;
  givenBy: string | null;
  acceptedBy: string | null;
  acceptedByUserId: number | null;
  acceptedByName: string | null;
  telegramRefs: string[];
  contentopsRef: string | null;
  origin: "extension" | "agent" | "workboard" | "import";
  facts: CustomOrderFacts;
  priceMills: number | null;
  paidWord: { kind: CustomPaidWordKind; note: string | null; by: string | null; at: string } | null;
  holdReason: string | null;
  issue: { text: string; by: string | null; at: string } | null;
  fanAskedAt: string | null;
  sentAt: string | null;
  move: {
    who: string | null;
    whoKind: "person" | "shift" | "model" | "fan" | "owner" | "none";
    userId: number | null;
    giver: "taker" | "lead" | null;
    onShift: { userId: number; name: string | null } | null;
    what: string;
  } | null;
  partsDone: ("video" | "photos")[];
  openRevisions: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** A step the system or an agent took on the order in the last 24 hours. */
export interface WbCustomChange {
  id: number;
  at: string;
  event: string;
  door: string;
  /** The agent key that took it, named by the board's row; null — Hub itself. */
  agentKeyId: number | null;
  changes: Record<string, unknown>;
  /** A sale's link or a delivery: whether it is still on the order; null — another step. */
  applied: boolean | null;
}

/**
 * An order on the board's lists. The key is its number, the page is the row's own, none — the page is not known. `day` —
 * the Moscow day an ended order was last touched, and `WB_CUSTOM_LIVE_DAY` of one that has not ended.
 */
export interface WbCustomDoc extends WbCustomOrder {
  /** The card's «Длительность»; the card itself is `customDetail`'s. */
  volume: string | null;
  /** The fan as «За сутки изменилось само» names him. */
  fanName: string | null;
  changes: WbCustomChange[];
}

/** The day of every order that has not ended: later than any other, so one window of days takes them all. */
export const WB_CUSTOM_LIVE_DAY = "9999-12-31";

/** Both the handover and the contact desk read only orders that have not ended. */
export const liveOrdersOn = (pages: Iterable<number>) => ({
  pages: [...pages], days: { from: WB_CUSTOM_LIVE_DAY, to: WB_CUSTOM_LIVE_DAY },
});

export interface WbCustomPayment {
  transactionRef: string;
  kind: string;
  grossMills: number;
  netMills: number;
  at: string;
  note: string | null;
}

/** What the order's own page shows besides its line on the board. The key is the order's number too. */
export interface WbCustomDetailDoc {
  card: {
    date?: string | undefined;
    name?: string | undefined;
    price?: string | undefined;
    duration?: string | undefined;
    task?: string | undefined;
    photos?: string | undefined;
    clothes?: string | undefined;
    face?: string | undefined;
    notes?: string | undefined;
    urgency?: string | undefined;
    deadlineNote?: string | undefined;
    attachments?: string[] | undefined;
    nameInVideo?: "yes" | "no" | "unknown" | undefined;
    wantsVideo?: boolean | undefined;
    wantsPhotos?: number | undefined;
  };
  cardText: string;
  sourceText: string | null;
  /** The fan's chat on the order's page; null — not known. */
  conversationRef: string | null;
  messages: {
    telegramRef: string | null;
    eventRef: string | null;
    ordinal: number;
    kind: "repost" | "delivery" | "revision" | "confirmation" | "note";
    part: "video" | "photos" | null;
    complete: boolean | null;
    at: string | null;
    author: string | null;
    excerpt: string | null;
    doneAt: string | null;
    retractedAt: string | null;
  }[];
  payments: WbCustomPayment[];
  paymentSuggestions: WbCustomPayment[];
  deliverySuggestions: { messageRef: string; at: string; mediaCount: number; priceMills: number | null }[];
  history: {
    id: number;
    at: string;
    event: string;
    /** A person's name; an agent key is named by the board's row. */
    actor: string | null;
    agentKeyId: number | null;
    onBehalfOf: string | null;
    door: string;
    changes: Record<string, unknown>;
  }[];
}

/** A page's customs and who leads them; a name null — the owner. */
export interface WbCustomPage {
  id: number;
  label: string;
  /** In work: only such a page is a board of its own. */
  active: boolean;
  modelId: number;
  model: string;
  check: string | null;
  /** The one «у кого сейчас» names. */
  shoot: string | null;
}

/** What the board shows besides its orders and findings: one row, `WB_CUSTOM_BOARD_KEY`. */
export interface WbCustomBoardDoc {
  /** The last good pass of the customs' reader and of the nightly reconciliation; null — never. */
  readerAt: string | null;
  nightlyAt: string | null;
  /** The reader as the people registry names them, else their login. */
  name: string | null;
  /** The pages whose customs they see. */
  pages: WbCustomPage[];
  /** The pages whose check and whose shooting they lead themselves. */
  leads: { check: number[]; shoot: number[] };
  /** The agent keys that took a step on an order or a finding, by number. */
  agents: Record<string, string>;
}

export const WB_CUSTOM_BOARD_KEY = "board";
