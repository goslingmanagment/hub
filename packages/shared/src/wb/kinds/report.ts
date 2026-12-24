/**
 * A shift's report as `GET /api/v1/shift-reports/:shiftId` answers it. The contract is routes-shift-handins.ts of
 * packages/contracts, which stands on this package and so cannot be asked for its types: these are their shape, and Hub
 * takes one for the other in both directions, so a field added there and not here does not compile.
 */

export type WbReportPhase = "draft" | "checking" | "confirm" | "counted" | "fixing";

type Door = "extension" | "workboard" | "telegram";
type Platform = "fansly" | "onlyfans";
type HubCheck = "statement" | "running" | "matched" | "found" | "unchecked";

interface PersonRef {
  userId: number;
  name: string;
}

export interface WbNameForms {
  nom: string;
  gen: string;
  acc: string;
  ins: string;
  dat: string;
}

interface Person extends PersonRef {
  forms: WbNameForms;
}

interface Fan {
  fanRef: string | null;
  name: string | null;
  username: string | null;
  alias?: string | null | undefined;
}

interface Owner {
  kind: "me" | "share" | "user" | "pot" | "nobody" | "waiting" | "decide";
  userId: number | null;
  name: string | null;
  words: string;
}

interface Decider {
  kind: "owner" | "team_lead";
  user: Person | null;
  words: string;
}

export interface WbReportVersion {
  version: number;
  submittedAt: string;
  door: Door;
  by: string;
  totalMills: number;
  madeFor: string | null;
}

interface LineFacts {
  ppv: { senderUserId: number | null; senderName: string | null; sentAt: string | null; withoutAuthor: boolean } | null;
  lastWriter: (PersonRef & { at: string; within48h: boolean }) | null;
  writers: (PersonRef & { messages: number })[];
  holders: (PersonRef & { slotRunning: boolean | null })[] | null;
  ownSlotRunning: boolean | null;
  otherReports: (PersonRef & { shiftId: number; reportDate: string })[];
  pot: string | null;
  renewalOf: string | null;
}

export interface WbReportLine {
  transactionId: number;
  group: "mine" | "near";
  pageLabel: string;
  platform: string;
  kind: string;
  occurredAt: string;
  netMills: number;
  fan: Fan;
  rule: { home: string; reason: string; words: string; toUserId: number | null; toName: string | null; shareMills: number };
  statement: "mine" | "not_mine" | "share" | null;
  shareWithUserId: number | null;
  shareWithName: string | null;
  note: string | null;
  amountMills: number;
  claimedMills: number | null;
  added: boolean;
  disputed: boolean;
  alreadyIn: { shiftId: number; reportDate: string } | null;
  facts: LineFacts | null;
}

export interface WbReportView {
  source: "version" | "draft";
  version: number | null;
  submittedAt: string | null;
  door: Door | null;
  lines: WbReportLine[];
  offPlatform: { id: number; amountMills: number; fromWhom: string; whatFor: string; state: "pending" | "confirmed" | "rejected"; pageLabel: string | null }[];
  comment: string;
  comments: { modelSlug: string; modelName: string; comment: string }[];
  pages: { pageLabel: string; platform: string; amountMills: number }[];
  totalMills: number;
  cut: boolean;
  /** Of a draft: the moment it is read at. */
  computedAt: string;
}

export interface WbReportClaim {
  id: number;
  kind: "claim" | "double" | "imported" | "question";
  transactionId: number | null;
  pageLabel: string | null;
  claimant: PersonRef | null;
  statement: "mine" | "share" | null;
  note: string | null;
  claimedAt: string;
  side: PersonRef | null;
  sideShiftId: number | null;
  state: "asked" | "agreed" | "owner" | "decided" | "withdrawn";
  answer: "agree" | "disagree" | null;
  answerNote: string | null;
  answeredAt: string | null;
  escalatedWhy: "double" | "imported" | "question" | "disagree" | "silence" | "no_side" | "paid" | "appeal" | null;
  arbiterUntil?: string | null | undefined;
  decision: { outcome: "imported" | "first" | "second" | "half" | "nobody" | "said"; note: string | null; decidedAt: string } | null;
  answerBy: string | null;
  question: string | null;
  direction: "incoming" | "outgoing" | "other";
  canAnswer: boolean;
  sale: { kind: string; occurredAt: string; netMills: number; fan: Fan } | null;
}

type GameAction = "give" | "not_mine" | "pot" | "dispute" | "take" | "withdraw" | "mine" | "appeal";

export interface WbReportRow {
  key: string;
  transactionId: number | null;
  pageLabel: string;
  platform: Platform;
  platformRef: string | null;
  refLabel: string | null;
  kind: string;
  siteWords: string;
  fan: Fan;
  occurredAt: string;
  netMills: number;
  grossMills: number | null;
  rule: { owner: Owner; reason: string; words: string; waitsUntil?: string | undefined };
  owner: Owner;
  statement: "mine" | "not_mine" | "share" | "give" | "pot" | null;
  reasonWords: string;
  ticked: boolean;
  amountMills: number;
  before: { user: Person | null } | null;
  late: boolean;
  ask: {
    claimId: number;
    to: "colleague" | "owner";
    toUser: Person | null;
    want: Owner;
    note: string;
    state: "asked" | "agreed" | "disputed" | "silence" | "decided" | "withdrawn";
    answerNote: string | null;
    answerBy: string | null;
    decision: string | null;
    oldWay?: boolean | undefined;
    taken?: boolean | undefined;
  } | null;
  incoming: {
    claimId: number;
    from: Person;
    statement: "mine" | "share";
    note: string | null;
    state: "asked" | "disputed" | "settled";
    canAnswer: boolean;
    answer: "agree" | "disagree" | null;
    answerBy: string | null;
    taken?: boolean | undefined;
  } | null;
  proposal: {
    id: number;
    kind: "owner_change" | "note";
    from: Owner | null;
    to: Owner | null;
    note: string | null;
    deltaMills: number;
    why: string;
    state: "proposed" | "declined" | "accepted" | "late";
    superseded?: boolean | undefined;
    afterCounted: boolean;
    by: string;
  } | null;
  note: { text: string; by: "person" | "agent" | "other"; byName: string } | null;
  sighting: { id: number; seenAt: string; added: boolean } | null;
  editable: boolean;
  canNote: boolean;
  attention: boolean;
  choices?: {
    owner: Owner;
    asks: { to: "colleague" | "decider"; user: Person | null; words: string } | null;
    hint: string;
    via: "line" | "ask";
    current?: boolean | undefined;
  }[] | undefined;
  foundByHub?: boolean | undefined;
  decider?: Decider | undefined;
  game?: {
    decisionId: number | null;
    line: number | null;
    shares: (Person & { percent: number; mills: number; mine: boolean })[];
    recipients: Person[];
    actions: GameAction[];
    why: string | null;
    disputed: boolean;
    dayPaid: boolean;
  } | undefined;
  dispute?: { at: "gengar" | "decider"; until: string | null; appeal: boolean } | null | undefined;
  reversal?: {
    reversalId: number;
    kind: "chargeback" | "refund";
    status: "pending" | "deducted" | "agency";
    fanName: string | null;
    deductedBaseMills: number;
  } | null | undefined;
}

export interface WbReportColumn {
  pageLabel: string;
  platform: Platform;
  pageHandle: string | null;
  modelName: string | null;
  rows: WbReportRow[];
  before: { count: number; until: string; people: Person[]; rows: WbReportRow[] };
  marked: number;
  of: number;
  sumMills: number;
  attention: boolean;
}

export interface WbReportBoard {
  phase: WbReportPhase;
  chip: string;
  offShift: { pageLabel: string; platform: Platform }[];
  columns: WbReportColumn[];
  candidate: {
    id: number;
    number: number;
    madeAt: string;
    by: string;
    door: Door;
    cutoffAt: string;
    count: number;
    totalMills: number;
    hub: {
      state: HubCheck;
      pages: { pageLabel: string; state: HubCheck; foundCount: number; foundMills: number; at: string | null }[];
      foundCount: number;
      foundMills: number;
    };
    gengar: { state: "idle" | "reading" | "found" | "clean" | "silent"; since: string; answeredAt: string | null; proposals: number; notes: number };
    superseded: boolean;
    signed?: boolean | undefined;
    signatureDeclined?: boolean | undefined;
  } | null;
  totals: { count: number; nowMills: number; wasMills: number | null };
  waiting: {
    key: string;
    transactionId: number | null;
    pageLabel: string;
    fanName: string | null;
    netMills: number;
    why: "ask" | "incoming" | "sighting" | "late";
  }[];
  colleagues: Person[];
  decider: Decider;
  canConfirm: boolean;
  needsMe: boolean;
  handedInAt: string | null;
  countedAt: string | null;
  preview?: boolean | undefined;
  otherShifts?: { shiftId: number; startedAt: string; endedAt: string; ongoing: boolean; phase: WbReportPhase; count: number; mills: number }[] | undefined;
  previous?: { user: Person; comment: string; at: string } | null | undefined;
  movedShares?: { transactionId: number; fan: string; model: string; mills: number; landedShiftId: number | null }[] | undefined;
  arriving?: { count: number; mills: number } | null | undefined;
  openShiftId?: number | null | undefined;
  collectionStops?: { pageLabel: string; since: string; reason: "login" | "fansly" | "other" }[] | undefined;
  dayPaid?: boolean | undefined;
  post?: {
    copiedAt: string | null;
    seen: boolean | null;
    changedSinceCopy: boolean;
    late: boolean;
    models: { modelSlug: string; modelName: string; copiedAt: string | null; changedSinceCopy: boolean }[];
  } | null | undefined;
}

export interface WbShiftReport {
  shift: {
    id: number;
    userId: number;
    personName: string;
    ongoing: boolean;
    startedAt: string;
    endedAt: string;
    workedMinutes: number;
    reportDate: string;
    pages: string[];
  };
  access: "own" | "read";
  enabled: boolean;
  canEdit: boolean;
  state: "open" | "submitted";
  latest: WbReportVersion | null;
  versions: WbReportVersion[];
  view: WbReportView | null;
  afterSubmission: { count: number; mills: number } | null;
  posts: { modelSlug: string; modelName: string; text: string }[];
  colleagues: PersonRef[];
  claims: WbReportClaim[];
  board: WbReportBoard | null;
  boardShift?: boolean | undefined;
  gone?: {
    state: "dropped" | "merged";
    version: number;
    counts: boolean;
    kept: boolean;
    canDecide: boolean;
    overlapSales: number;
    dayPaid: boolean | null;
    moving?: boolean | undefined;
  } | null | undefined;
  provisional?: { leftMinutes: number; leftMessages: number } | null | undefined;
  /** Own, and of the rows: what a press on the report, and on one sale of it, signs. */
  contentHash?: string | undefined;
  lineHashes?: Record<string, string> | undefined;
  serverNow: string;
}

/** `GET /api/v1/shift-reports`: a person's shifts of a window with their reports' state. */
export interface WbShiftReports {
  enabled: boolean;
  enabledSince: string | null;
  shifts: WbShiftReportItem[];
  serverNow: string;
}

export interface WbShiftReportItem {
  shiftId: number;
  userId?: number | undefined;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  reportDate: string;
  pages: string[];
  phase?: WbReportPhase | null | undefined;
  state: "open" | "submitted";
  version: number | null;
  submittedAt: string | null;
  totalMills: number | null;
  draftTotalMills: number | null;
  postCopied?: boolean | null | undefined;
  posts?: { copied: number; total: number } | null | undefined;
}

/** `GET /api/v1/shift-reports/current`. */
export interface WbShiftReportCurrent {
  report: WbShiftReport | null;
  phase: WbReportPhase | null;
  serverNow: string;
}

/**
 * A report short of what only the moment and the person's other shifts say: it changes with the data alone. `reportAt`
 * (../report.ts) makes the answer of it. Until then `serverNow` and a draft's `computedAt` are empty, Gengar «читает» for
 * as long as he has not answered, the post is not late, and the board names no other shift of the person.
 */
export interface WbReportStill {
  report: WbShiftReport;
  /** Gengar has not answered the hand-in: from this moment he is silent, and the check holds nobody. Null — nobody waits for him. */
  silentAt: string | null;
  /** The day the post of the report goes by. */
  postDay: string;
  /** The rows whose sale the person may take into their open shift, once they have one. */
  takeable: string[];
  /** The person's own sales among the ones before the shift, and the shift of theirs that holds each. */
  ownBefore: { key: string; shiftId: number | null }[];
}

/** A shift of the person as their other boards name it. */
export interface WbOwnShift {
  shiftId: number;
  startedAt: string;
  endedAt: string;
  /** «11 нояб., 18:14–02:36». */
  words: string;
  ongoing: boolean;
  phase: WbReportPhase;
  /** What the rule gives them in it. */
  count: number;
  mills: number;
}

/**
 * A shift in the lists of the team's reports, cut to the pages of the reader's teams — more of them, maybe, than the ones
 * they were given, by which a report is opened. `teamReportsOf` (../team-reports.ts) makes the answer of it.
 */
export interface WbReportCard {
  shiftId: number;
  userId: number;
  /** Every login of the shift's person. */
  userIds: readonly number[];
  personName: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  pauses: { from: string; to: string }[];
  /** In the shift's order. */
  pages: string[];
  reportDate: string;
  own: boolean;
  /** Handed in on the board; else the old way, a post. */
  board: boolean;
  /** Null — the old way, and nothing is in Hub. */
  phase: WbReportPhase | null;
  /** The newest version or, before there is one, the hand-in on the check. */
  handed: {
    source: "version" | "candidate";
    number: number;
    at: string;
    door: Door;
    totalMills: number;
    pages: { pageLabel: string; amountMills: number }[];
    /** It has pages the reader does not see. */
    cut: boolean;
    /** What counts something in it. */
    sales: { at: string; netMills: number; kind: "ppv" | "tip" | "subscription" | "post"; pageLabel: string; fanName: string | null }[];
  } | null;
  counted: { version: number; at: string } | null;
  /** The newest hand-in's. `silentAt` — from this moment Gengar, who has not answered, is silent. */
  check: {
    hub: { pageLabel: string; state: HubCheck; foundCount: number; foundMills: number }[];
    gengar: "idle" | "reading" | "found" | "clean";
    silentAt: string | null;
    proposals: number;
  } | null;
  /** To the next shift of each page's model. */
  comments: { pageLabel: string; modelSlug: string; modelName: string; comment: string }[];
  /** The person's own draft's sum. */
  draftTotalMills: number | null;
  postCopied: boolean | null;
}

/**
 * A shift and its report as this reader has them. The key is the shift's id, the place its person and the report's day.
 *
 * Whose shift it is reads their own (`access: "own"`); the owner, whoever leads a team on its pages and a colleague of
 * those pages read theirs, cut to the pages they were given.
 *
 * It is up to a hundred kilobytes, so it is read by its key alone: every list of shifts is made of their cards.
 */
export type WbReportDoc =
  /** The shift was merged into `to`, whose report is its report. */
  | { is: "joined"; to: number }
  /** On none of the pages this reader was given: a report they may not open. */
  | { is: "closed" }
  | WbReportOpenDoc;

export interface WbReportOpenDoc extends WbReportStill, WbReportPerson {
  is: "report";
  /** The person's own reading alone: what «Сдать смену» or «Подтверждаю» signs now (`reportContentHash`), whole and by the sale. */
  own: { contentHash: string; lineHashes: Record<string, string> } | null;
}

export interface WbReportPerson {
  /** Every login of the shift's person: whose rows are «their other shifts». */
  userIds: readonly number[];
  /** Since when the person hands their shifts in themselves; null — they do not. */
  enabledSince: string | null;
}

/**
 * What the lists say of a shift and its report: a row beside the report's own, under the same key and in the same place.
 * A shift merged into another has none: no list tells of it. One that is gone tells of its person's right alone, and so
 * does one on none of the reader's pages.
 */
export interface WbReportCardDoc extends WbReportPerson {
  /** The line of a list of the person's shifts. `draftTotalMills` is the draft's, whatever the list shows. */
  item: (WbShiftReportItem & { userId: number }) | null;
  /** The shift among the reports of the reader's teams. */
  card: WbReportCard | null;
  /** Its comments as whoever works the pages of the shift after them reads them; no field — it has none. Empty — it says nothing of their pages' models. */
  handover?: { name: string; pages: string[]; text: string };
  /** The person's own reading alone. */
  own: {
    shift: WbOwnShift;
    /** Shares that wait for a next shift of theirs; right in the row of their newest shift only. */
    arriving: { count: number; mills: number } | null;
  } | null;
}
