/**
 * The shift reports of a day as the agency ledger keeps them: the posts of «Отчётность», the agent's drafts and what the pay
 * is counted from. Sales, no pay. The keys:
 *
 *   `2026-11-28`              everybody's, the owner's alone
 *   `2026-11-28:<person id>`  a person's own, theirs alone
 *
 * A day of `mirrored` (kinds/ledgerPay.ts) without a row had no report. A row without its field: Hub cannot read what the
 * ledger answered, so the ledger is asked.
 */
export interface WbLedgerReportDoc {
  everyone?: WbLedgerReportsDay;
  own?: WbOwnLedgerReport[];
  /** Beside `own`: what the person's day pays by (`reportSumOf`), a report handed in in Hub too; null — neither it nor a post. */
  payBaseMills?: number | null;
}

export interface WbLedgerReportsDay {
  reports: WbLedgerDayReport[];
  posts: WbLedgerReportPost[];
  /** The login the first draft of a person names that day; `hubUser` null — Hub has no such login now. */
  logins: { slug: string; hubUser: WbLedgerHubUser | null }[];
}

export interface WbLedgerHubUser {
  userId: number;
  username: string;
}

export interface WbLedgerReportPerson {
  slug: string | null;
  hubUser: WbLedgerHubUser | null;
  name: string;
}

export interface WbLedgerReportPage {
  pageLabel: string;
  model: string;
  postedMills: number | null;
  draftMills: number | null;
  diffMills: number | null;
  state: string;
  postedAt: string | null;
  hubMills: number | null;
  hubState: string | null;
  basis: string | null;
}

export interface WbLedgerDraftLine {
  n: number | null;
  pageLabel: string;
  fanRef: string;
  fanName: string;
  kind: string;
  occurredAt: string | null;
  netMills: number;
  counted: boolean;
  added: boolean;
  what: string;
  flags: string[];
  notes: string[];
  ppvAuthor: string;
  ppvSentAt: string;
}

export interface WbLedgerDraft {
  id: number;
  reportDate: string;
  windowFrom: string;
  windowTo: string;
  cutAt: string;
  version: number;
  versions: number;
  status: string;
  totalMills: number;
  savedAt: string;
  pages: { pageLabel: string; amountMills: number }[];
  lines: WbLedgerDraftLine[];
}

/** One person's report of the day, for the owner. */
export interface WbLedgerDayReport {
  key: string;
  /** As this day alone tells it. */
  person: WbLedgerReportPerson;
  /** Its own draft names the login: no other day is asked who it is. */
  named: boolean;
  reportDate: string;
  pages: WbLedgerReportPage[];
  postedMills: number | null;
  draftMills: number | null;
  hubMills: number | null;
  postedAt: string | null;
  draft: WbLedgerDraft | null;
  postIds: number[];
}

/** A post the ledger could not use in full. */
export interface WbLedgerReportPost {
  id: number;
  postedAt: string;
  sender: string;
  tag: string;
  person: WbLedgerReportPerson;
  model: string;
  reportDate: string | null;
  totalMills: number;
  pagesMills: number;
  flags: string[];
  blocking: boolean;
  accrues?: boolean | undefined;
  pages: { name: string; pageLabel: string | null; inShift: boolean; amountMills: number }[];
  link: string | null;
}

/** One's own report of the day: the draft, the post, or both. */
export interface WbOwnLedgerReport {
  source: "draft" | "post" | "both";
  id: number | null;
  reportDate: string;
  windowFrom: string | null;
  windowTo: string | null;
  cutAt: string | null;
  version: number | null;
  versions: number | null;
  status: string;
  totalMills: number;
  draftTotalMills: number | null;
  savedAt: string | null;
  postedAt: string | null;
  pages: { pageLabel: string; amountMills: number; draftMills: number | null; postedMills: number | null; postState: string }[];
  lines: WbLedgerDraftLine[];
}
