/**
 * The pots, in rows of three sorts: `all` — what is said of them all; a pot's id — the pot as it is now; `<id>:<Moscow day>` —
 * a day of it that has sales or distributions. Mills throughout. `owner` is in the owner's rows alone; the reader's own share
 * is `mine`, and nobody else's is in their rows.
 */
export type WbPotDoc = WbPotsDoc | WbPotHeadDoc | WbPotDayDoc;

export interface WbPotsDoc {
  part: "all";
  /** The first day of the pots; null — there are none yet. */
  potsFrom: string | null;
  /** Every pot, in the order the list has them. */
  ids: number[];
  owner?: {
    /** The sales no pot takes, oldest first. */
    unrouted: WbPotUnroutedSale[];
    /** Of what a pot is made. */
    models: { id: number; slug: string; name: string; pages: { id: number; label: string; platform: string }[] }[];
    people: { code: string; displayName: string; role: string; state: string }[];
    /** The pots the ledger kept before. */
    legacyArchive: WbPotsArchive;
  };
}

/** For whoever had a line in it, has one to come, or is in it today. */
export interface WbPotHeadDoc {
  part: "pot";
  code: string;
  name: string;
  pageLabels: string[];
  chargeOutstandingMills: number;
  /** For the participants of today; null — the reader is not one. */
  balanceMills: number | null;
  mine: WbPotMine | null;
  owner?: {
    pot: WbPotSummary;
    /** Its days that have rows, in order. */
    days: string[];
    /** Who takes part on each day a distribution may be posted for now, and what it would give (`potContentHash`). Another day is asked of the old read. */
    participants: { day: string; codes: string[]; contentHash: string }[];
    charges: WbPotCharge[];
  };
}

export interface WbPotDayDoc {
  part: "day";
  potId: number;
  mine: WbPotShare | null;
  owner?: { sales: WbPotSale[]; /** The latest first. */ distributions: WbPotDistribution[] };
}

/** What a person has in a pot now. */
export interface WbPotMine {
  /** A participant of today. */
  today: boolean;
  /** Their part of what the pot will still post by itself. */
  pendingMills: number;
}

/** What a person got of the distributions that stand; the split and the formula are the latest one's. */
export interface WbPotShare {
  mineMills: number;
  distributedMills: number;
  distributions: number;
  lastSplit: number;
  lastFormula: WbPotFormula["kind"];
}

export interface WbPotFormula {
  kind: "equal" | "weights" | "manual";
  params: Record<string, unknown>;
}

export interface WbPotSummary {
  id: number;
  code: string;
  name: string;
  modelId: number;
  modelSlug: string;
  modelName: string;
  pageIds: number[];
  pageLabels: string[];
  intakeReasons: ("post_tip" | "campaign")[];
  opensOn: string;
  closesOn: string | null;
  participantsMode: "page_workers" | "listed";
  participants: { personCode: string; fromDay: string; toDay: string | null }[];
  formula: WbPotFormula;
  autoPost: boolean;
  state: "open" | "closed";
  eligibleBaseMills: number;
  postedBaseMills: number;
  balanceMills: number;
  chargedMills: number;
  outstandingChargeMills: number;
  eligibleCount: number;
  distributionsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WbPotUnroutedSale {
  transactionId: number;
  pageId: number;
  pageLabel: string;
  modelSlug: string;
  kind: string;
  occurredAt: string;
  day: string;
  netMills: number;
  remainingBaseMills: number;
  reason: string;
  pot: string | null;
  why: "unknown_code" | "closed_or_outside" | "no_matching_page_pot" | "ambiguous_page_pot";
  matchingPotCodes: string[];
}

export interface WbPotsArchive {
  available: boolean;
  error: string | null;
  pots: {
    slug: string; name: string; model: string; pages: string[]; startsAt: string; endsAt: string | null; status: string;
    sales: number; netMills: number; participants: { person: string; from: string; to: string | null }[];
  }[];
}

export interface WbPotSale {
  transactionId: number;
  pageId: number;
  pageLabel: string;
  kind: string;
  occurredAt: string;
  day: string;
  netMills: number;
  distributedElsewhereMills: number;
  distributedHereMills: number;
  absorbedElsewhereMills: number;
  absorbedHereMills: number;
  remainingBaseMills: number;
  chargebackHeld: boolean;
  reason: string;
}

export interface WbPotCharge {
  deductionId: number;
  reversalId: number;
  transactionId: number;
  pageLabel: string;
  fanName: string | null;
  countedBaseMills: number;
  baseMills: number;
  absorbedMills: number;
  outstandingMills: number;
  state: "active" | "cancelled";
  decidedAt: string;
}

export interface WbPotDistribution {
  id: number;
  potId: number;
  day: string;
  formula: WbPotFormula;
  baseMills: number;
  lines: { personCode: string; baseMills: number; basis: string }[];
  parts: { transactionId: number; pageId: number; pageLabel: string; baseMills: number }[];
  postedAt: string;
  postedByName: string | null;
  reversedAt: string | null;
  reversedByName: string | null;
  reversedReason: string | null;
}
