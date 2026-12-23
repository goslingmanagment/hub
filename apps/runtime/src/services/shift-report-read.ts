import type { ShiftReportBody, ShiftReportGone, ShiftReportLine, ShiftReportLineFacts, ShiftReportResponse, ShiftThresholdLeft } from "@agency_hub_core/contracts";
import { shiftThresholdLeft } from "@agency_hub_core/contracts";
import {
  colleaguesOf,
  findHandinByShift,
  listHandinAgentKeyNames,
  listHandinMarks,
  listHandinNames,
  listHandinPostCopies,
  listHandinSaleFans,
  listHandinVersions,
  listOffPlatform,
  type Database,
  type HandinPerson,
  type HandinRow,
  type HandinSaleFan,
  type HandinShift,
  type HandinVersionLine,
  type HandinVersionMadeFor,
  type HandinVersionOffPlatform,
  type HandinVersionRow,
} from "@agency_hub_core/db";
import { reportContentHash, reportLineHash, type ReportContentLine, type WbReportStill, type WbShiftReportItem } from "@agency_hub_core/shared";

import { readPeopleWork } from "./chatter-shifts.ts";
import { reportSums } from "./sale-claim-rules.ts";
import { claimsOfReport, readReportClaims, type ReportClaims } from "./sale-claims.ts";
import { SALE_RULE } from "./sale-rule.ts";
import { goneFor, readGoneReport } from "./shift-handin-check.ts";
import { postTexts } from "./shift-handin-rules.ts";
import { boardOf, boardOn, nobodysNearLine, phaseOf, readBoardFacts, type BoardFacts, type BoardReport } from "./shift-report-board-view.ts";
import {
  commentsOf,
  draftFacts,
  draftLines,
  ledgerStatementOf,
  lineDetails,
  modelsOfPages,
  offPlatformOfRows,
  pageModelOf,
  postPagesOf,
  reportDateOf,
  ruleWordsOfLine,
  shiftPageLabels,
  versionReportDate,
  type PageCatalog,
  type ReportAccess,
  type Subject,
} from "./shift-report-draft.ts";
import { holdsSale } from "./shift-report-phases.ts";
import { together } from "./together.ts";

/**
 * A shift's report as it is read, and as each reader has it. Two steps, so that Hub's own read (shift-handins.ts
 * `readSubject`) and Workboard's row of a report (workboard/kinds/report.ts) tell the same:
 *
 *   readReportFacts  what the tables say of the report, whole, whoever reads it;
 *   reportFor        the answer for one reader, pure: cut to their pages, the draft only for its own person (and a lead
 *                    or the owner before anything is handed in).
 *
 * What the moment and the person's other shifts add is packages/shared/src/wb/report.ts (`reportAt`); what the ledger and
 * the pages' browsers say is shift-report-live.ts. Nothing is written here, nothing remembered between two reads, and the
 * moment is the caller's.
 */

const DAY_MS = 86_400_000;

// ── What is read ─────────────────────────────────────────────────────────────

export interface ReportFacts extends BoardReport {
  postCopies: Awaited<ReturnType<typeof listHandinPostCopies>>;
  /** The draft now; null — nobody of those it is read for sees one. */
  draft: HandinVersionLine[] | null;
  details: Map<number, ShiftReportLineFacts>;
  names: Map<number, string>;
  keyNames: Map<number, string>;
  fans: Map<number, HandinSaleFan>;
  claims: ReportClaims;
  /** As the one who decides reads it, when it is read for them. */
  gone: ShiftReportGone | null;
  provisional: ShiftThresholdLeft | null;
  board: BoardFacts | null;
}

/** For whom the report is read: what only they see is not asked for anyone else. */
export interface ReportReads {
  /** The person themself: their draft, their marks, their colleagues, the shares they may play with. */
  own: boolean;
  /** The owner or a team lead: the draft while nothing is handed in. */
  preview: boolean;
  /** The one who decides on a gone shift's report. */
  decidesGone: boolean;
}

/**
 * Everything of a report, as it stands. The report's row comes first; then the reads that do not need one another go in
 * waves of at most four (`together`: in turn inside a transaction), each asked under its own condition, the board's last.
 */
export async function readReportFacts(
  db: Database,
  { subject, catalog, reads, now, ...input }: {
    subject: Subject;
    catalog: PageCatalog;
    reads: ReportReads;
    now: Date;
    /** The live `saleArbiterMinutes`. */
    arbiterMinutes: () => Promise<number>;
    provisional: () => Promise<ShiftThresholdLeft | null>;
    /** An agent's key: the pages it is granted. */
    allowedPageIds?: ReadonlySet<number>;
  },
): Promise<ReportFacts> {
  // A gone shift's report (`subjectOf`, `allowGoneWithReport`) is read as it was counted: nothing is due on it, no draft
  // is computed, nothing on the board is the reader's to press; it waits for the owner (`gone`).
  const goneShift = isGone(subject);
  const handin = await findHandinByShift(db, subject.shift.id);

  // The first wave: the report's own rows. The marks are of a draft: the person's own is always wanted, another reader's
  // only once the versions say nothing is handed in.
  const [versions, ownMarks, offPlatformRows, [postCopies, arbiterMinutes]] = await together(db, [
    async () => (handin === null ? [] : listHandinVersions(db, handin.id)),
    async () => (handin === null || goneShift || !reads.own ? [] : listHandinMarks(db, handin.id)),
    async () => (handin === null ? [] : listOffPlatform(db, handin.id)),
    async () => [handin === null ? [] : await listHandinPostCopies(db, handin.id), await input.arbiterMinutes()] as const,
  ]);
  const latest = versions.at(-1) ?? null;

  const wantsDraft = !goneShift && (reads.own || (latest === null && reads.preview));
  const marks = handin === null || !wantsDraft || reads.own ? ownMarks : await listHandinMarks(db, handin.id);
  const sales = !wantsDraft ? null : await draftFacts(db, subject, handin, catalog, now, marks, [],
    input.allowedPageIds === undefined ? undefined : { allowedPageIds: input.allowedPageIds });
  const draft = sales === null ? null : draftLines(sales, marks);

  const lines = [...(draft ?? []), ...(latest?.lines ?? [])];
  const lineIds = lines.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId]));
  const nameIds = [
    subject.shift.userId,
    ...lines.flatMap((line) => [line.rule.toUserId, line.rule.senderUserId, line.shareWithUserId]),
    ...versions.map((version) => version.actorUserId),
  ].filter((id): id is number => id !== null);
  // The second wave: what the lines and versions name.
  const [[names, keyNames], fans, details] = await together(db, [
    async () => [
      await listHandinNames(db, nameIds),
      await listHandinAgentKeyNames(db, versions.flatMap((version) => (version.agentKeyId === null ? [] : [version.agentKeyId]))),
    ] as const,
    () => listHandinSaleFans(db, lineIds),
    async () => (sales === null ? new Map<number, ShiftReportLineFacts>() : lineDetails(db, subject, sales, catalog)),
  ]);
  // The third wave: the claims, and what is asked beside the board.
  const [claims, gone, provisional] = await together(db, [
    () => readReportClaims(db, { shiftId: subject.shift.id, handinId: handin?.id ?? null, userIds: subject.userIds, lineIds: [...new Set(lineIds)] }),
    () => readGoneReport(db, { subject, handin, latest, decides: reads.decidesGone }),
    async () => (reads.own && subject.shift.state === "going" ? input.provisional() : null),
  ]);
  const report: BoardReport = { subject, catalog, handin, versions, offPlatform: offPlatformOfRows(offPlatformRows, catalog.labelOf) };
  return {
    ...report, postCopies, draft, details, names, keyNames, fans, claims, gone, provisional,
    board: await readBoardFacts(db, report, { own: reads.own, preview: reads.preview, draft, arbiterMinutes, now }),
  };
}

/** The shift is no more, its own report still waits. */
export const isGone = ({ shift }: Pick<Subject, "shift">) => shift.state === "dropped" || shift.state === "merged";

// ── As one reader has it ─────────────────────────────────────────────────────

export interface ReportReader extends ReportAccess {
  kind: "person" | "agent";
  /** Every login of the reader. */
  userIds: readonly number[];
  /** The owner or a team lead: a claim's people are told to them. */
  decides: boolean;
  /** The one who decides on a gone shift's report. */
  decidesGone: boolean;
}

export interface ReportForReader extends WbReportStill {
  report: ShiftReportResponse;
  /** The lines the board stands on, uncut; null — no board. */
  lines: readonly HandinVersionLine[] | null;
}

/** A shift and its report as the reader may see it, short of what the moment and their other shifts add. Pure. */
export function reportFor(facts: ReportFacts, reader: ReportReader): ReportForReader {
  const { subject, catalog, handin, versions, offPlatform, names, keyNames, fans } = facts;
  const { access, cutTo } = reader;
  const own = access === "own";
  const goneShift = isGone(subject);
  const latest = versions.at(-1) ?? null;
  const shiftPages = subject.shift.pages.filter((page) => page.salesFrom !== null).map((page) => page.pageLabel);
  // The person's draft: their own reading, a team lead's and the owner's before anything is handed in.
  const draft = own || (latest === null && reader.draftPreview) ? facts.draft : null;
  const context: ViewContext = { details: facts.details, catalog, names, fans };
  const posts = own && !goneShift && latest !== null && handin !== null
    ? modelPostsOf(latest, subject, handin, context).map(({ modelSlug, modelName, text }) => ({ modelSlug, modelName, text })) : [];

  let view: ShiftReportBody | null = null;
  if (draft !== null) {
    view = bodyOf({
      source: "draft", version: null, subject, lines: draft, offPlatform, comment: handin?.comment ?? "", modelComments: handin?.modelComments ?? {},
      shiftPages, cutTo, computedAt: null, context,
    });
  } else if (latest !== null) {
    view = bodyOf({
      source: "version", version: latest, subject, lines: latest.lines, offPlatform: latest.offPlatform.map((line) => ({ ...line })),
      comment: latest.comment, modelComments: latest.modelComments, shiftPages: latest.pages.map((page) => page.pageLabel), cutTo,
      computedAt: latest.submittedAt, context: { ...context, details: new Map() }, storedSums: goneShift,
    });
  }

  let afterSubmission: ShiftReportResponse["afterSubmission"] = null;
  if (own && latest !== null && draft !== null) {
    // Held as the board holds it (`holdsSale`): a $0 line with nothing on it holds nothing.
    const held = new Set(latest.lines.filter(holdsSale).flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])));
    const fresh = draft.filter((line) => line.group === "mine" && line.amountMills > 0 && line.transactionId !== null && !held.has(line.transactionId));
    if (fresh.length > 0) afterSubmission = { count: fresh.length, mills: fresh.reduce((sum, line) => sum + line.amountMills, 0) };
  }

  // The claims of the report's sales (package G): someone's claim of the person's sale, the person's own, answered here.
  // Another reader's are of the lines they see (review 2026-12, R11): never of a sale the view hides from them. A claim
  // they are no side of (by every login of theirs) says neither its people, nor its why, nor the decision — unless they
  // decide (the owner, a team lead): the sale's people's (S-5).
  const seen: ReadonlyArray<{ transactionId: number | null }> = own ? [...(draft ?? []), ...(latest?.lines ?? [])] : view?.lines ?? [];
  const pageIdsOf = (labels: Iterable<string>) => new Set([...labels].flatMap((label) => catalog.idOf.get(label) ?? []));
  const claims = claimsOfReport(facts.claims, {
    shiftId: subject.shift.id,
    handinId: handin?.id ?? null,
    userIds: subject.userIds,
    lineIds: seen.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])),
    own,
    cutToPageIds: cutTo === null ? null : pageIdsOf(cutTo),
    reader: own ? null : { userIds: reader.userIds, decides: reader.decides },
  });
  const board = boardOf(facts, facts.board, {
    actor: { access, kind: reader.kind, enabled: subject.enabled && !goneShift }, cutTo, draftPreview: reader.draftPreview, draft, posts, postCopies: facts.postCopies,
  });
  const ofShift = pageIdsOf(shiftPages);
  const shiftWire = shiftWireOf(subject, handin, names);
  return {
    report: {
      // A reader cut to their pages reads a gone shift's own pages only (its board and sums are cut the same).
      shift: goneShift && cutTo !== null ? { ...shiftWire, pages: shiftWire.pages.filter((label) => cutTo.has(label)) } : shiftWire,
      access,
      enabled: subject.enabled,
      canEdit: own && subject.enabled && !goneShift,
      state: handin?.state ?? "open",
      latest: latest === null ? null : versionSummary(latest, names, keyNames, cutTo),
      versions: [...versions].reverse().map((version) => versionSummary(version, names, keyNames, cutTo)),
      view,
      afterSubmission,
      posts,
      colleagues: own && subject.enabled && !goneShift ? colleaguesOf((facts.board?.colleagues ?? []).filter((one) => ofShift.has(one.pageId))) : [],
      // A gone shift's report waits for the owner: no claim on it is the reader's to answer.
      claims: goneShift ? claims.map((claim) => ({ ...claim, canAnswer: false })) : claims,
      boardShift: boardOn(subject),
      board: board?.board ?? null,
      gone: goneFor(facts.gone, reader.decidesGone),
      provisional: own ? facts.provisional : null,
      serverNow: "",
    },
    postDay: latest?.reportDate ?? handin?.reportDate ?? subject.shift.reportDate,
    silentAt: board?.silentAt ?? null,
    takeable: board?.takeable ?? [],
    ownBefore: board?.ownBefore ?? [],
    lines: board?.lines ?? null,
  };
}

/** The line of a person's list of shifts for the reader, with their draft's sum for the person themself; null — the shift is gone. */
export function listItemFor(facts: ReportFacts, reader: ReportReader, draftTotalMills: number | null): WbShiftReportItem | null {
  const { subject, catalog, handin } = facts;
  if (isGone(subject)) return null;
  const version = facts.versions.at(-1) ?? null;
  const own = reader.access === "own";
  return {
    ...shiftListItemOf(subject.shift, handin, version, subject.person, reader.cutTo),
    ...postsOfList(subject, handin, version, catalog, facts.postCopies.map((copy) => copy.modelSlug), own),
    draftTotalMills: own && handin?.state !== "submitted" ? draftTotalMills : null,
  };
}

/**
 * What a press on the report signs, by the lines its board stands on: the draft's, the candidate's to confirm, the
 * counted version's (packages/shared/src/wb/content-hash.ts).
 */
export function reportHashesOf({ subject, handin, offPlatform }: BoardReport, lines: readonly HandinVersionLine[], proposals: ReadonlyArray<{ id: number; state: string }>) {
  const content = lines.map((line): ReportContentLine => ({
    transactionId: line.transactionId, amountMills: line.amountMills, group: line.group, owner: `${line.rule.home}:${line.rule.toUserId ?? ""}`,
    shareWith: line.shareWithUserId ?? line.toUserId ?? null, statement: line.statement, settled: line.settled ?? null, disputed: line.disputed,
  }));
  return {
    contentHash: reportContentHash({
      shiftId: subject.shift.id, reportDate: reportDateOf(subject.shift, handin), ruleVersion: SALE_RULE.version, lines: content, offPlatform, proposals,
    }),
    lineHashes: Object.fromEntries(content.flatMap((line) => (line.transactionId === null ? [] : [[String(line.transactionId), reportLineHash(line)]]))),
  };
}

// ── Views ────────────────────────────────────────────────────────────────────

export interface ViewContext {
  /** The draft's facts of each line; empty for a version. */
  details: Map<number, ShiftReportLineFacts>;
  catalog: PageCatalog;
  names: Map<number, string>;
  fans: Map<number, HandinSaleFan>;
}

function wireLine(line: HandinVersionLine, context: ViewContext): ShiftReportLine | null {
  if (line.transactionId === null || line.pageLabel === null) return null;
  const toName = line.rule.toUserId === null ? null : context.names.get(line.rule.toUserId) ?? null;
  return {
    transactionId: line.transactionId,
    group: line.group,
    pageLabel: line.pageLabel,
    platform: context.catalog.info.get(line.pageLabel)?.platform ?? "fansly",
    kind: line.kind,
    occurredAt: line.occurredAt ?? new Date(0).toISOString(),
    netMills: line.netMills,
    fan: context.fans.get(line.transactionId) ?? { fanRef: null, name: null, username: null, alias: null },
    rule: {
      home: line.rule.home,
      reason: line.rule.reason,
      words: ruleWordsOfLine(line, context.names),
      toUserId: line.rule.toUserId,
      toName,
      shareMills: line.rule.shareMills,
    },
    statement: ledgerStatementOf(line.statement),
    shareWithUserId: line.shareWithUserId,
    shareWithName: line.shareWithUserId === null ? null : context.names.get(line.shareWithUserId) ?? null,
    note: line.note,
    amountMills: line.amountMills,
    claimedMills: line.claimedMills ?? null,
    added: line.added,
    disputed: line.disputed,
    alreadyIn: line.alreadyIn,
    facts: context.details.get(line.transactionId) ?? null,
  };
}

export function offPlatformWire(row: HandinVersionOffPlatform) {
  return {
    id: row.id, amountMills: row.amountMills, fromWhom: row.fromWhom, whatFor: row.whatFor,
    state: row.state === "withdrawn" ? "rejected" as const : row.state, pageLabel: row.pageLabel ?? null,
  };
}

/**
 * What a reader may see of a report (a draft or a version): the lines and pages of their pages, «мимо площадки» only
 * uncut, and the sums made of exactly that. The one projection of rights the body, its totals, the versions' history
 * and the list of shifts read (review R2-c). `cutTo` null — the whole report.
 */
function projectionOf(input: {
  lines: readonly HandinVersionLine[];
  offPlatform: readonly HandinVersionOffPlatform[];
  shiftPages: readonly string[];
  cutTo: Set<string> | null;
}) {
  const cut = input.cutTo;
  // A cut reader (a colleague, a team lead) never sees a nobody's sale the report only lies near (H8): it counts $0.
  const lines = cut === null ? input.lines : input.lines.filter((line) => line.pageLabel !== null && cut.has(line.pageLabel) && !nobodysNearLine(line));
  const pages = cut === null ? input.shiftPages : input.shiftPages.filter((page) => cut.has(page));
  // A colleague reads the report's sales, not what the person says came past the platform: nor its sums.
  const offPlatform = cut === null ? input.offPlatform : [];
  return { lines, pages, offPlatform, sums: reportSums(lines, pages, offPlatform), cut: cut !== null && pages.length < input.shiftPages.length };
}

/**
 * A handed-in report (a version, or a candidate the board checks) as the reader may see it: whole — its stored total and
 * pages; cut — its projection's (`projectionOf`). The total `shiftReportsList` and the version history show, and every
 * report of «Смены → Отчёты» (team-shift-reports.ts).
 */
export function reportSeenBy(report: Pick<HandinVersionRow, "totalMills" | "pages" | "lines" | "offPlatform">, cutTo: Set<string> | null) {
  if (cutTo === null) return { totalMills: report.totalMills, pages: report.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: page.amountMills })), lines: report.lines, cut: false };
  const seen = projectionOf({ lines: report.lines, offPlatform: report.offPlatform, shiftPages: report.pages.map((page) => page.pageLabel), cutTo });
  return { totalMills: seen.sums.totalMills, pages: seen.sums.pages, lines: seen.lines, cut: seen.cut };
}

/** A version's total as the reader may see it: the stored one whole, else its projection's. */
function versionTotalFor(version: HandinVersionRow, cutTo: Set<string> | null): number {
  return reportSeenBy(version, cutTo).totalMills;
}

export function bodyOf(input: {
  source: "draft" | "version";
  version: HandinVersionRow | null;
  subject: Pick<Subject, "shift">;
  lines: readonly HandinVersionLine[];
  offPlatform: readonly HandinVersionOffPlatform[];
  comment: string;
  modelComments: Readonly<Record<string, string>>;
  shiftPages: readonly string[];
  cutTo: Set<string> | null;
  /** Empty — a draft's: it is the moment it is read at (`reportAt`). */
  computedAt: Date | null;
  context: ViewContext;
  /** A gone shift's version: a reader of the whole report reads the sums it stored (`reportSeenBy`), never made again. */
  storedSums?: boolean;
}): ShiftReportBody {
  const seen = projectionOf(input);
  const sums = input.storedSums === true && input.version !== null && input.cutTo === null
    ? { pages: input.version.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: page.amountMills })), totalMills: input.version.totalMills }
    : seen.sums;
  // The models of the posts the report makes (a draft's as a hand-in now would make them), cut to the reader's pages.
  const whole = input.version ?? { pages: reportSums(input.lines, input.shiftPages, input.offPlatform).pages, lines: [...input.lines] };
  const comments = commentsOf({ ...whole, comment: input.comment, modelComments: input.modelComments }, input.subject, input.context.catalog, input.cutTo);
  return {
    source: input.source,
    version: input.version?.version ?? null,
    submittedAt: input.version?.submittedAt.toISOString() ?? null,
    door: input.version?.door ?? null,
    lines: seen.lines.map((line) => wireLine(line, input.context)).filter((line): line is ShiftReportLine => line !== null),
    offPlatform: seen.offPlatform.map(offPlatformWire),
    comment: input.comment,
    comments,
    pages: sums.pages.map((page) => ({ ...page, platform: input.context.catalog.info.get(page.pageLabel)?.platform ?? "fansly" })),
    totalMills: sums.totalMills,
    cut: seen.cut,
    computedAt: input.computedAt?.toISOString() ?? "",
  };
}

/** Why the system made a version, in plain words: «согласие: Алекс», «решение владельца: пополам». */
export function madeForWords(madeFor: HandinVersionMadeFor | null, actorName: string | null): string | null {
  if (madeFor === null) return null;
  if (madeFor.kind === "off_platform") return madeFor.decision === "confirmed" ? "владелец подтвердил «мимо площадки»" : "владелец отклонил «мимо площадки»";
  if (madeFor.kind === "decision" && madeFor.decisionId === null) {
    return madeFor.outcome === "merged" ? "смена слита с другой" : madeFor.outcome === "moved" ? "отчёт перенесён в объединённую смену" : "смена отменена";
  }
  if (madeFor.kind === "decision") return madeFor.outcome === "cancelled" ? "решение о продаже отменено" : madeFor.outcome === "said" ? "решение о продаже, записанное со слов" : "решение владельца о продаже";
  switch (madeFor.outcome) {
    case "agreed": return `согласие${actorName ? `: ${actorName}` : " второй стороны"}`;
    case "taken": return `записано по слову${actorName ? `: ${actorName}` : " коллеги"}`;
    case "first":
    case "second": return "решение владельца по спору о продаже";
    case "half": return "решение владельца: пополам";
    case "nobody": return "решение владельца: никому";
    case "pot": return "решение владельца: в общак";
    case "rule": return "решение: по правилу";
    case "withdrawn": return "запись продажи отменена: по правилу";
    case "disputed": return "спор о продаже: до решения по правилу";
    default: return null;
  }
}

/**
 * A version in the history, as the reader may see it (the body's projection, review R2-c): a cut reader gets the total
 * of their pages, and why the system made it only when it is a sale of theirs (never «мимо площадки»).
 */
export function versionSummary(version: HandinVersionRow, names: Map<number, string>, keyNames: Map<number, string>, cutTo: Set<string> | null) {
  const actor = version.agentKeyId !== null
    ? `${keyNames.get(version.agentKeyId) ?? "агент"}, со слов`
    : names.get(version.actorUserId ?? -1) ?? "";
  const why = version.madeFor;
  const madeFor = cutTo === null || why === null ? why
    : why.kind !== "off_platform" && version.lines.some((line) => line.transactionId === why.transactionId && line.pageLabel !== null && cutTo.has(line.pageLabel))
      ? why
      : null;
  return {
    version: version.version,
    submittedAt: version.submittedAt.toISOString(),
    door: version.door,
    by: actor,
    totalMills: versionTotalFor(version, cutTo),
    madeFor: madeForWords(madeFor, version.agentKeyId !== null ? null : names.get(version.actorUserId ?? -1) ?? null),
  };
}

/** The version's posts, one per model, with the model's slug (the copy to «Отчётность» goes by it). */
export function modelPostsOf(version: HandinVersionRow, subject: Pick<Subject, "shift" | "person">, handin: Pick<HandinRow, "reportDate">, context: Pick<ViewContext, "catalog" | "names" | "fans">) {
  const tag = subject.person?.reportTag ?? `#${subject.person?.code ?? context.names.get(subject.shift.userId) ?? "чаттер"}`;
  return postTexts({
    reportDate: versionReportDate(version, handin),
    tag,
    pages: postPagesOf(version, subject).map((page) => {
      const info = context.catalog.info.get(page.pageLabel);
      return { pageLabel: page.pageLabel, platform: info?.platform ?? "fansly", ...pageModelOf(context.catalog, page.pageLabel), amountMills: page.amountMills };
    }),
    lines: version.lines.flatMap((line) => (line.transactionId === null ? [] : [{
      pageLabel: line.pageLabel,
      platform: line.pageLabel === null ? "fansly" : context.catalog.info.get(line.pageLabel)?.platform ?? "fansly",
      kind: line.kind,
      amountMills: line.amountMills,
      claimedMills: line.claimedMills ?? null,
      fan: context.fans.get(line.transactionId) ?? { fanRef: null, name: null, username: null },
      note: line.note,
    }])),
    comment: version.comment,
    modelComments: version.modelComments,
    offPlatform: version.offPlatform.filter((line) => line.state === "pending" || line.state === "confirmed"),
    // «Отчёт № N» last, as the board's post has it. No «не в смене» lines: a page the shift did not hold is never among the
    // post's accounts (review 12.11 round 2, (8)).
    number: version.version,
  });
}

/** The shift as a report's answer names it. Pure. */
export function shiftWireOf(subject: Subject, handin: HandinRow | null, names: ReadonlyMap<number, string>): ShiftReportResponse["shift"] {
  return {
    id: subject.shift.id,
    userId: subject.shift.userId,
    personName: subject.person?.displayName ?? names.get(subject.shift.userId) ?? "",
    ongoing: subject.shift.state === "going",
    startedAt: subject.shift.startedAt.toISOString(),
    endedAt: subject.shift.endedAt.toISOString(),
    workedMinutes: subject.shift.workedMinutes,
    reportDate: reportDateOf(subject.shift, handin),
    pages: shiftPageLabels(subject.shift),
  };
}

/**
 * How many of a version's posts (one per model, `postPagesOf`) are copied, of how many. A report copied before the copy
 * of each model was kept (0427: none kept, the report's own mark set) counts every post copied. Pure.
 */
function postsCopiedOf(version: HandinVersionRow, shift: HandinShift, catalog: PageCatalog, copied: readonly string[], copiedBefore: boolean): { copied: number; total: number } {
  const models = modelsOfPages(catalog, postPagesOf(version, { shift }).map((page) => page.pageLabel)).map((model) => model.slug);
  return { copied: copied.length === 0 && copiedBefore ? models.length : models.filter((slug) => copied.includes(slug)).length, total: models.length };
}

/** An own counted report of the board in a list: each model's post copied or not; a shift of two models is copied when both are. Pure. */
export function postsOfList(
  { shift, person }: Pick<Subject, "shift" | "person">, handin: HandinRow | null, version: HandinVersionRow | null, catalog: PageCatalog, copied: readonly string[], own: boolean,
) {
  const posts = own && handin !== null && version !== null && boardOn({ person, shift }) && phaseOf(handin) === "counted"
    ? postsCopiedOf(version, shift, catalog, copied, handin.postCopiedAt !== null) : null;
  return { posts, postCopied: posts === null ? null : posts.copied >= posts.total };
}

/** A shift of a list with its stored report: the newest version's number and total (cut to the reader's pages). Pure. */
export function shiftListItemOf(shift: HandinShift, handin: HandinRow | null, version: HandinVersionRow | null, person: HandinPerson | null, cutTo: Set<string> | null) {
  return {
    // The board's phase, read as the board reads it (shift-report-board-view.ts): «Мои смены» names the next step by it.
    phase: boardOn({ person, shift }) ? phaseOf(handin) : null,
    shiftId: shift.id,
    userId: shift.userId,
    startedAt: shift.startedAt.toISOString(),
    endedAt: shift.endedAt.toISOString(),
    ongoing: shift.state === "going",
    reportDate: reportDateOf(shift, handin),
    pages: shiftPageLabels(shift),
    state: handin?.state ?? ("open" as const),
    version: version?.version ?? null,
    submittedAt: version?.submittedAt.toISOString() ?? null,
    totalMills: version === null ? null : versionTotalFor(version, cutTo),
  };
}

/**
 * The person's own shift still going, as it would stand were it closed now (chatter-shifts.ts `ifClosedNow`): what it
 * lacks to be counted as a shift. Told on the board, never a hold on «Сдать смену». Null — nothing lacks, or the work
 * going on now is not this row's.
 */
export async function provisionalOf(db: Database, subject: Subject, now: Date): Promise<ShiftThresholdLeft | null> {
  const people = await readPeopleWork(db, {
    from: new Date(subject.shift.startedAt.getTime() - DAY_MS), to: now, now, pages: "all", userId: subject.shift.userId,
  });
  // The going work is this row's only when they overlap: a row not yet closed by the sync is not the work begun after it.
  const from = subject.shift.startedAt.getTime();
  const to = Math.max(subject.shift.endedAt.getTime(), from);
  const going = people.get(subject.shift.userId)?.work
    .find((work) => work.kind === "shift" && work.ongoing && work.startedAt <= to && work.endedAt >= from) ?? null;
  return going === null ? null : shiftThresholdLeft(going.ifClosedNow);
}
