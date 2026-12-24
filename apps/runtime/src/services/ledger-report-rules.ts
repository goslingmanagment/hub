import { businessDate } from "@agency_hub_core/contracts";
import type {
  WbLedgerDayReport, WbLedgerDraft, WbLedgerReportPage, WbLedgerReportPerson, WbLedgerReportPost, WbLedgerReportsDay, WbOwnLedgerReport,
} from "@agency_hub_core/shared";
import { z } from "zod";

import { list, micros, millsOf, type HubUserOf } from "./ledger-answers.ts";

/**
 * The shift reports in the ledger's answers (its GET /v1/reports, /v1/report-days and /v1/report-posts): what a body must
 * look like, and what the screens make of it. The reads are ledger-reports.ts (one's own) and ledger-team-reports.ts (the
 * owner's), Workboard's rows kinds/ledgerReport.ts.
 */

/** A text the screen shows; the ledger may leave it out or null. */
const text = z.string().nullish().transform((value) => value ?? "");
/** A list of texts; Go writes an empty one as null. */
const texts = z.array(z.string()).nullish().transform((value): string[] => value ?? []);
const nullable = <T extends z.ZodTypeAny>(item: T) => item.nullish().transform((value): z.output<T> | null => value ?? null);

/**
 * One report as the ledger's GET /v1/reports serves it — the shape the chatter's screen and the owner's «Отчёты»
 * (ledger-team-reports.ts) both read. What only the owner's screen uses (whose, the posted side) may be absent.
 */
export const ledgerReportSchema = z.object({
  id: z.number().int().positive(),
  person: z.string().nullish().transform((value) => value ?? null),
  hub_username: text,
  hub_user_id: z.number().int().nullish().transform((value) => value ?? null),
  chatter: text,
  report_date: businessDate,
  window_from: z.string(),
  window_to: z.string(),
  cut_at: z.string(),
  version: z.number().int().positive(),
  versions: z.number().int().positive(),
  status: z.string(),
  total_micros: micros,
  created_at: z.string(),
  posted_at: z.string().nullish().transform((value) => value ?? null),
  pages: list(z.object({
    page: z.string(),
    model: text,
    amount_micros: micros,
    posted_micros: micros.nullish().transform((value) => value ?? null),
    post_state: text,
  })),
  lines: list(z.object({
    n: z.number().int().nullish().transform((value) => value ?? null),
    // The sale the line names: the platform's reference of its transaction, or Hub's own id of it (an added amount may
    // carry either, an older one none). The server's alone (shared wb/rules/report-line-pairs.ts): it is in no answer to a browser.
    transaction_ref: z.string().nullish().transform((value) => value ?? null),
    page: text,
    fan_ref: text,
    fan_name: text,
    kind: text,
    occurred_at: z.string().nullish().transform((value) => value ?? null),
    net_micros: micros,
    counted: z.boolean(),
    added: z.boolean(),
    what: text,
    flags: texts,
    notes: texts,
    ppv_author: text,
    ppv_sent_at: text,
  })),
});

export type LedgerReport = z.output<typeof ledgerReportSchema>;

export const ledgerReportsSchema = z.object({
  from: z.string(),
  to: z.string(),
  reports: list(ledgerReportSchema),
});

/**
 * The ledger's GET /v1/report-days: the pay base page by page — what each person posted in «Отчётность» and what the
 * agent drafted, and how they compare. The rows carry the ledger's code of the person, never a Hub user id.
 */
export const ledgerReportDaysSchema = z.object({
  from: z.string(),
  to: z.string(),
  days: list(z.object({
    person: z.string(),
    report_date: businessDate,
    page: z.string(),
    model: text,
    posted_micros: nullable(micros),
    draft_micros: nullable(micros),
    diff_micros: nullable(micros),
    state: z.string(),
    posted_at: nullable(z.string()),
    report_id: nullable(z.number().int().positive()),
    post_id: nullable(z.number().int().positive()),
    // The report handed in in Hub for the person and day (ledger#82; an older ledger sends none): its page, how the post
    // compares, what the day accrues from.
    hub_micros: nullable(micros).optional().default(null),
    hub_diff_micros: nullable(micros).optional().default(null),
    hub_state: nullable(z.string()).optional().default(null),
    basis: nullable(z.string()).optional().default(null),
    accrue_micros: nullable(micros).optional().default(null),
  })),
});

export type LedgerReportDay = z.output<typeof ledgerReportDaysSchema>["days"][number];

/**
 * A report as a chatter sees it (and the owner, opened): the pages and their amounts, the sales counted and held out,
 * in mills. Sales only — the ledger's people, models, the posted side, transactions, gross and decisions stay behind.
 */
export function accountReportOf(report: LedgerReport): WbLedgerDraft {
  return {
    id: report.id,
    reportDate: report.report_date,
    windowFrom: report.window_from,
    windowTo: report.window_to,
    cutAt: report.cut_at,
    version: report.version,
    versions: report.versions,
    status: report.status,
    totalMills: millsOf(report.total_micros),
    savedAt: report.created_at,
    pages: report.pages.map((page) => ({ pageLabel: page.page, amountMills: millsOf(page.amount_micros) })),
    lines: report.lines.map((line) => ({
      n: line.n,
      pageLabel: line.page,
      fanRef: line.fan_ref,
      fanName: line.fan_name,
      kind: line.kind,
      occurredAt: line.occurred_at,
      netMills: millsOf(line.net_micros),
      counted: line.counted,
      added: line.added,
      what: line.what,
      flags: line.flags,
      notes: line.notes,
      ppvAuthor: line.ppv_author,
      ppvSentAt: line.ppv_sent_at,
    })),
  };
}

/** One page of a report day in mills: posted, drafted, and the difference when the chatter changed it. */
export function reportPageOf(day: LedgerReportDay): WbLedgerReportPage {
  const posted = day.posted_micros === null ? null : millsOf(day.posted_micros);
  const draft = day.draft_micros === null ? null : millsOf(day.draft_micros);
  const diff = day.diff_micros !== null ? millsOf(day.diff_micros) : posted !== null && draft !== null ? posted - draft : null;
  return {
    pageLabel: day.page,
    model: day.model,
    postedMills: posted,
    draftMills: draft,
    diffMills: diff === 0 ? null : diff,
    state: day.state,
    postedAt: day.posted_at,
    hubMills: day.hub_micros === null ? null : millsOf(day.hub_micros),
    hubState: day.hub_state,
    basis: day.basis,
  };
}

/** A draft's own pages in the pay base's words, when the pay base has none of its day. */
export function draftPages(draft: LedgerReport): WbLedgerReportPage[] {
  return draft.pages.map((page) => {
    const amount = millsOf(page.amount_micros);
    const posted = page.posted_micros === null ? null : millsOf(page.posted_micros);
    const diff = posted === null ? null : posted - amount;
    return {
      pageLabel: page.page,
      model: page.model,
      postedMills: posted,
      draftMills: amount,
      diffMills: diff === 0 ? null : diff,
      state: page.post_state !== "" ? page.post_state : posted === null ? "draft_only" : diff === 0 ? "posted_equal" : "posted_changed",
      postedAt: posted === null ? null : draft.posted_at,
      hubMills: null,
      hubState: null,
      basis: null,
    };
  });
}

/**
 * A draft's pages with what the pay base says of them: a page of the day rows replaces the draft's own (the rows are
 * the posts as the ledger read them), a page only the rows have (posted, not drafted) joins; a draft's page the rows
 * do not name keeps the draft's own word (a page at zero too).
 */
function mergedPages(draft: LedgerReport | null, rows: readonly WbLedgerReportPage[]): WbLedgerReportPage[] {
  const pages = draft === null ? [] : draftPages(draft);
  for (const row of rows) {
    const at = pages.findIndex((page) => page.pageLabel === row.pageLabel);
    if (at >= 0) pages[at] = row;
    else pages.push(row);
  }
  return pages;
}

/** One report date's report: its draft, its pages, the one number. null — neither a draft nor a posted page. */
function shiftReportOf(reportDate: string, draft: LedgerReport | null, rows: readonly WbLedgerReportPage[]): WbOwnLedgerReport | null {
  const pages = mergedPages(draft, rows);
  const posted = pages.filter((page) => page.postedMills !== null);
  if (draft === null && posted.length === 0) return null;
  const base = draft === null ? null : accountReportOf(draft);
  const isPosted = posted.length > 0;
  const postedAt = isPosted
    ? posted.map((page) => page.postedAt).filter((at): at is string => at !== null).sort().at(-1) ?? draft?.posted_at ?? null
    : null;
  return {
    source: base === null ? "post" : isPosted ? "both" : "draft",
    id: base?.id ?? null,
    reportDate,
    windowFrom: base?.windowFrom ?? null,
    windowTo: base?.windowTo ?? null,
    cutAt: base?.cutAt ?? null,
    version: base?.version ?? null,
    versions: base?.versions ?? null,
    status: isPosted ? "posted" : base?.status ?? "posted",
    // What the chatter published: the posted pages; a page left out of the post adds nothing.
    totalMills: isPosted ? posted.reduce((total, page) => total + (page.postedMills ?? 0), 0) : base?.totalMills ?? 0,
    draftTotalMills: base?.totalMills ?? null,
    savedAt: base?.savedAt ?? null,
    postedAt,
    pages: pages.map((page) => ({
      pageLabel: page.pageLabel,
      amountMills: isPosted ? page.postedMills ?? 0 : page.draftMills ?? 0,
      draftMills: page.draftMills,
      postedMills: page.postedMills,
      postState: page.state,
    })),
    lines: base?.lines ?? [],
  };
}

/**
 * The caller's reports: the day rows of each report date with its draft — by the rows' report id, else by the date. A
 * date with posted rows and no draft is a post written by hand; a second draft of one date stays a report of its own.
 */
export function shiftReportsOf(drafts: readonly LedgerReport[], days: readonly LedgerReportDay[]): WbOwnLedgerReport[] {
  const draftById = new Map(drafts.map((draft) => [draft.id, draft]));
  const dates = new Map<string, { rows: WbLedgerReportPage[]; draftId: number | null }>();
  for (const day of days) {
    let date = dates.get(day.report_date);
    if (!date) {
      date = { rows: [], draftId: null };
      dates.set(day.report_date, date);
    }
    date.rows.push(reportPageOf(day));
    if (date.draftId === null && day.report_id !== null && draftById.has(day.report_id)) date.draftId = day.report_id;
  }
  const attached = new Set([...dates.values()].flatMap((date) => (date.draftId === null ? [] : [date.draftId])));
  const alone: LedgerReport[] = [];
  for (const draft of drafts) {
    if (attached.has(draft.id)) continue;
    const date = dates.get(draft.report_date);
    if (date && date.draftId === null) {
      date.draftId = draft.id;
      attached.add(draft.id);
    } else {
      alone.push(draft);
    }
  }
  const reports = [
    ...[...dates.entries()].map(([reportDate, date]) => shiftReportOf(reportDate, date.draftId === null ? null : draftById.get(date.draftId) ?? null, date.rows)),
    ...alone.map((draft) => shiftReportOf(draft.report_date, draft, [])),
  ];
  return reports.filter((report): report is WbOwnLedgerReport => report !== null);
}

/** The ledger's GET /v1/report-posts: the posts in «Отчётность». */
export const ledgerPostsSchema = z.object({
  from: z.string(),
  to: z.string(),
  posts: list(z.object({
    id: z.number().int().positive(),
    // A chat id; the collector's config may write it as a number.
    peer: z.union([z.string(), z.number()]).transform((value) => String(value)),
    topic: z.number().int(),
    msg_id: z.number().int(),
    posted_at: z.string(),
    sender: text,
    tag: text,
    person: nullable(z.string()),
    model: text,
    report_date: nullable(businessDate),
    total_micros: micros,
    pages_micros: micros,
    flags: z.array(z.string()).nullish().transform((value): string[] => value ?? []),
    current: z.boolean().optional(),
    // false — the post's day accrues from the sheets or from Hub's report, not from the post (an older ledger: absent).
    accrues: z.boolean().optional(),
    pages: list(z.object({
      name: text,
      page_label: nullable(z.string()),
      page: nullable(z.string()),
      in_shift: z.boolean(),
      amount_micros: micros,
    })),
  })),
});

/** The flags that keep a whole post out of the pay base (the ledger's `Blocking`). */
export const BLOCKING_POST_FLAGS: ReadonlySet<string> = new Set(["unknown_author", "no_date", "sum_mismatch", "date_mismatch"]);

/**
 * A post's place in Telegram: `https://t.me/c/<chat>/<message>`, the chat's id without its «-100»; a message in a
 * forum topic is `…/c/<chat>/<topic>/<message>` (core.telegram.org/api/links — the General topic, 1, has no thread in
 * its links). null — the id is not a supergroup's, so it makes no link.
 */
export function telegramPostLink(peer: string, topic: number, msgId: number): string | null {
  const match = /^-100(\d+)$/.exec(peer.trim());
  if (!match || msgId <= 0) return null;
  return topic > 1 ? `https://t.me/c/${match[1]}/${topic}/${msgId}` : `https://t.me/c/${match[1]}/${msgId}`;
}

const sum = (values: ReadonlyArray<number | null>): number | null => {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
};

interface Group {
  key: string;
  slug: string | null;
  reportDate: string;
  pages: WbLedgerReportPage[];
  draftId: number | null;
  postIds: number[];
}

/** What the ledger answers of the reports of some days, read. */
export interface LedgerReportsRead {
  drafts: readonly LedgerReport[];
  days: readonly LedgerReportDay[];
  posts: z.output<typeof ledgerPostsSchema>["posts"];
}

/** The bodies of one day of the mirror (workboard/ledger-doors.ts); null — Hub does not know the shape of one. */
export function reportBodiesOf(bodies: { reports?: unknown; report_days?: unknown; report_posts?: unknown }): LedgerReportsRead | null {
  const drafts = ledgerReportsSchema.pick({ reports: true }).safeParse(bodies.reports ?? { reports: [] });
  const days = ledgerReportDaysSchema.pick({ days: true }).safeParse(bodies.report_days ?? { days: [] });
  const posts = ledgerPostsSchema.pick({ posts: true }).safeParse(bodies.report_posts ?? { posts: [] });
  if (!drafts.success || !days.success || !posts.success) return null;
  return { drafts: drafts.data.reports, days: days.data.days, posts: posts.data.posts };
}

/**
 * Everybody's reports of these days: the pay base page by page, each draft on its day, and the posts the ledger could not
 * use. Who a person is stands as these days alone tell it (`ledgerReportsOf` puts several together). `breakdowns` — each
 * day's draft as the ledger serves it, by the report's `key`: its lines name their sales, which goes to no browser.
 */
export function teamReportsOf(
  { drafts, days, posts: read }: LedgerReportsRead, hubUserOf: HubUserOf,
): WbLedgerReportsDay & { breakdowns: Map<string, LedgerReport> } {
  const posts = read.filter((post) => post.current !== false);
  const logins = new Map<string, WbLedgerReportPerson["hubUser"]>();
  for (const { person, hub_user_id: login } of drafts) if (person !== null && login !== null && !logins.has(person)) logins.set(person, hubUserOf(login, []));
  /** `names` are matched against Hub's users; `shown` only names someone nobody knows (a post's Telegram sender). */
  const personOf = (slug: string | null, hubUserId: number | null, names: readonly string[], shown = ""): WbLedgerReportPerson => {
    const known = names.map((name) => name.trim()).filter((name) => name !== "");
    const hubUser = hubUserOf(hubUserId, [...(slug === null ? [] : [slug]), ...known]);
    return { slug, hubUser, name: hubUser?.username ?? known[0] ?? slug ?? (shown.trim() || "—") };
  };

  const draftById = new Map(drafts.map((draft) => [draft.id, draft]));
  const groups = new Map<string, Group>();
  const groupOf = (key: string, slug: string | null, reportDate: string): Group => {
    let group = groups.get(key);
    if (!group) {
      group = { key, slug, reportDate, pages: [], draftId: null, postIds: [] };
      groups.set(key, group);
    }
    return group;
  };
  const dayKey = (slug: string, reportDate: string) => `person:${slug}:${reportDate}`;

  // The pay base, page by page.
  for (const day of days) {
    const group = groupOf(dayKey(day.person, day.report_date), day.person, day.report_date);
    group.pages.push(reportPageOf(day));
    if (group.draftId === null && day.report_id !== null && draftById.has(day.report_id)) group.draftId = day.report_id;
  }
  // Each draft on its day: by the pay base's report id, else by its person and day; a draft of nobody the ledger
  // knows is a day of its own, its pages its own.
  const attached = new Set([...groups.values()].flatMap((group) => (group.draftId === null ? [] : [group.draftId])));
  for (const draft of drafts) {
    if (attached.has(draft.id)) continue;
    const key = draft.person === null ? `report:${draft.id}` : dayKey(draft.person, draft.report_date);
    const known = groups.has(key);
    const group = groupOf(key, draft.person, draft.report_date);
    if (group.draftId !== null) continue;
    group.draftId = draft.id;
    if (!known || group.pages.length === 0) group.pages = draftPages(draft);
  }
  // The posts the ledger could not use, on their day when the person and the day are known.
  for (const post of posts) {
    if (post.person === null || post.report_date === null) continue;
    groupOf(dayKey(post.person, post.report_date), post.person, post.report_date).postIds.push(post.id);
  }

  const breakdowns = new Map<string, LedgerReport>();
  const reports = [...groups.values()].map((group): WbLedgerDayReport => {
    const draft = group.draftId === null ? null : draftById.get(group.draftId) ?? null;
    if (draft !== null) breakdowns.set(group.key, draft);
    const postedAt = group.pages.map((page) => page.postedAt).filter((at): at is string => at !== null).sort().at(-1) ?? draft?.posted_at ?? null;
    return {
      key: group.key,
      person: personOf(group.slug, draft?.hub_user_id ?? null, draft === null ? [] : [draft.hub_username, draft.chatter]),
      named: draft !== null && draft.hub_user_id !== null,
      reportDate: group.reportDate,
      pages: group.pages,
      postedMills: sum(group.pages.map((page) => page.postedMills)),
      draftMills: sum(group.pages.map((page) => page.draftMills)),
      hubMills: sum(group.pages.map((page) => page.hubMills)),
      postedAt,
      draft: draft === null ? null : accountReportOf(draft),
      postIds: group.postIds,
    };
  });

  const flagged: WbLedgerReportPost[] = posts.map((post) => ({
    id: post.id,
    postedAt: post.posted_at,
    sender: post.sender,
    tag: post.tag,
    // An author the ledger did not recognise stays unknown: the sender's name is shown, never matched to a login.
    person: personOf(post.person, null, [], post.sender),
    model: post.model,
    reportDate: post.report_date,
    totalMills: millsOf(post.total_micros),
    pagesMills: millsOf(post.pages_micros),
    flags: post.flags,
    blocking: post.flags.some((flag) => BLOCKING_POST_FLAGS.has(flag)),
    accrues: post.accrues,
    pages: post.pages.map((page) => ({ name: page.name, pageLabel: page.page_label ?? page.page, inShift: page.in_shift, amountMills: millsOf(page.amount_micros) })),
    link: telegramPostLink(post.peer, post.topic, post.msg_id),
  }));

  return { reports, posts: flagged, logins: [...logins].map(([slug, hubUser]) => ({ slug, hubUser })), breakdowns };
}
