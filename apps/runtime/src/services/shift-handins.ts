import type {
  AgentShiftReportsFeedResponse,
  ShiftReportLineFacts,
  ShiftReportBody,
  ShiftReportClaimableResponse,
  ShiftReportDoor,
  ShiftReportLine,
  ShiftReportLineBody,
  ShiftReportOffPlatformBody,
  ShiftReportResponse,
  ShiftReportsListResponse,
  ShiftThresholdLeft,
} from "@agency_hub_core/contracts";
import { shiftThresholdLeft } from "@agency_hub_core/contracts";
import {
  closeMatter,
  findHandinByShift,
  findHandinPersonBy,
  findHandinPersonOfUser,
  findHandinShift,
  findShiftState,
  findLatestHandinShift,
  findPersonRowByCode,
  findOwnSalesForReportClaim,
  findSalesForReportClaim,
  insertHandinEvent,
  insertOffPlatform,
  insertSaleClaim,
  listCurrentHandinVersions,
  listHandinAgentKeyNames,
  listHandinColleagues,
  listHandinMarks,
  listHandinPostCopies,
  listHandinsCopiedModels,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSaleFans,
  listHandinSalesByIds,
  listHandinSalesOnPages,
  listHandinAccessiblePageIds,
  listHandinShifts,
  listHandinsOfShifts,
  listHandinVersions,
  holdHandinFeedVersions,
  listHandinFeedHeld,
  listHandinVersionsAfter,
  placeHandinVersionsInFeed,
  releaseHandinFeedHeld,
  listOffPlatform,
  listOpenPotOffers,
  listOwnSalesForClaimable,
  listReportedSales,
  listActiveSaleDecisions,
  listSaleClaims,
  listSaleDeliveries,
  listSaleFacts,
  lockSaleSettlements,
  reopenReportDeliveries,
  updateReportDeliveries,
  updateSaleClaim,
  reopenSaleClaim,
  openMatter,
  setHandinComment,
  setHandinMark,
  withdrawOffPlatform,
  type Database,
  type HandinPerson,
  type HandinRow,
  type HandinSaleFan,
  type HandinSaleRow,
  type HandinShift,
  type HandinVersionLine,
  type HandinVersionMadeFor,
  type HandinVersionOffPlatform,
  type HandinVersionRow,
  type UpdatedDeliveryRow,
} from "@agency_hub_core/db";
import { formatUsdFromMills, moscowDayOfMs } from "@agency_hub_core/shared";
import { userIsTest } from "./sandbox/realm.ts";

import type { AgentAuthPrincipal } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { ledgerGet } from "./ledger-payouts.ts";
import { parseLedgerReportDays } from "./ledger-reports.ts";
import { saleArbiterMinutesNow } from "./sale-arbiter.ts";
import { pagesWithLines, reportSums } from "./sale-claim-rules.ts";
import { afterTakeSettled, countsOrDisputes, paidDaysOfSale, refuseUnaskedReports, wordTakenBackWithin, type MadeVersion, claimsOfReport, personSettleBy, runSaleClaims, SALE_DELIVERY_DECLINED_KIND, saleDeliveryDeclinedKey, settleAskedTakes, type SettleBy } from "./sale-claims.ts";
import { receivedMoveOf, saleFinalized, undoMove } from "./sale-moves.ts";
import { readPeopleWork } from "./chatter-shifts.ts";
import { checkReportNow, goneReportView, moveWhenDue, syncCheckMatters } from "./shift-handin-check.ts";
import { arrivingShares, boardOn, nobodysNearLine, phaseOf, readBoard } from "./shift-report-board-view.ts";
import { holdsSale, mayAct, PhaseConflictError, type BoardAction } from "./shift-report-phases.ts";
import type { SaleHomeKind, SaleHomeReason } from "./sale-rule.ts";
import {
  commentText,
  dayWords,
  postTexts,
  reasonWords,
  statementAllowed,
  type Statement,
} from "./shift-handin-rules.ts";
import {
  accessOf,
  commentsOf,
  draftFacts,
  draftLines,
  handinAgentActorOf,
  handinFor,
  ledgerStatementOf,
  lineDetails,
  modelsOfPages,
  notFound,
  offPlatformOfRows,
  pageCatalog,
  pageModelOf,
  postPagesOf,
  reportDateOf,
  ruleWordsOfLine,
  shiftPageLabels,
  subjectOf,
  versionReportDate,
  writableSubject,
  writer,
  SHIFT_REPORT_AFTER_PAID_KIND,
  SHIFT_REPORT_MISSING_KIND,
  type HandinActor,
  type HandinApp,
  type HandinPersonActor,
  type PageCatalog,
  type Subject,
} from "./shift-report-draft.ts";
import { together } from "./together.ts";

// The draft core's names the other services import from here (they live in shift-report-draft.ts).
export {
  draftLines,
  handinActorOf,
  handinAgentActorOf,
  modelsOfPages,
  pageCatalog,
  SHIFT_REPORT_MISSING_KIND,
  SHIFT_REPORTS_MISSING_KIND,
  type HandinPersonActor,
} from "./shift-report-draft.ts";

/**
 * Отчёт смены (ecosystem plan 2026-11-12, package F): the one service behind
 * the three doors — Workboard and the extension by the person's own session or
 * device token, an agent key «со слов». Reads the shift row (0379), computes
 * its draft from the one rule (sale-rule.ts: live for the shift's window, the
 * hourly `sale_homes` for the days before it), applies the person's words, and
 * writes the report's draft edits and its immutable versions (0400). Database,
 * and the ledger's GET /v1/payouts at a hand-in (was the day paid?), nothing
 * else: nothing is sent to anyone.
 *
 * The switch is the person's (people registry right `submits_shift`): off, no
 * door writes, and the list the screens read is empty.
 */

const DAY_MS = 86_400_000;

// ── Views ────────────────────────────────────────────────────────────────────

interface ViewContext {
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

function offPlatformWire(row: HandinVersionOffPlatform) {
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

function bodyOf(input: {
  source: "draft" | "version";
  version: HandinVersionRow | null;
  subject: Pick<Subject, "shift">;
  lines: readonly HandinVersionLine[];
  offPlatform: readonly HandinVersionOffPlatform[];
  comment: string;
  modelComments: Readonly<Record<string, string>>;
  shiftPages: readonly string[];
  cutTo: Set<string> | null;
  computedAt: Date;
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
    computedAt: input.computedAt.toISOString(),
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
function versionSummary(version: HandinVersionRow, names: Map<number, string>, keyNames: Map<number, string>, cutTo: Set<string> | null) {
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

/** The newest version as today's posts in «Отчётность». */
function postsOf(version: HandinVersionRow, subject: Subject, handin: HandinRow, context: ViewContext): ShiftReportResponse["posts"] {
  return modelPostsOf(version, subject, handin, context).map((post) => ({ modelSlug: post.modelSlug, modelName: post.modelName, text: post.text }));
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

/**
 * The posts of a handed-in version as «Скопировать пост» gives them, one per model with its slug: the text the
 * server's copy to «Отчётность» sends (people-messages, package S). Null — the shift or the version is gone.
 */
export async function readHandinVersionPosts(
  app: Pick<HandinApp, "db">,
  input: { shiftId: number; version: number },
): Promise<{ reportDate: string; startedAt: Date; endedAt: Date; posts: Array<{ modelSlug: string; modelName: string; text: string }> } | null> {
  const { db } = app;
  // A gone shift's own report is never read as the shift it joined: a merged one's copy would be the other shift's post.
  const shift = await findHandinShift(db, input.shiftId, { keepOwnReport: true });
  if (shift === null || shift.state === "dropped" || shift.state === "merged") return null;
  const handin = await findHandinByShift(db, shift.id);
  const version = handin === null ? undefined : (await listHandinVersions(db, handin.id)).find((one) => one.version === input.version);
  if (handin === null || version === undefined) return null;
  const person = await findHandinPersonOfUser(db, shift.userId);
  const catalog = await pageCatalog(db);
  const names = await listHandinNames(db, [shift.userId]);
  const fans = await listHandinSaleFans(db, version.lines.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])));
  return {
    reportDate: versionReportDate(version, handin), startedAt: shift.startedAt, endedAt: shift.endedAt,
    posts: modelPostsOf(version, { shift, person }, handin, { catalog, names, fans }),
  };
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** What is due on a report by now, done before it is read; a failure is logged and the pass does it later. */
async function dueNow(app: HandinApp, input: { handin: HandinRow; subject: Subject; catalog: PageCatalog }, now: Date): Promise<void> {
  const { handin, subject, catalog } = input;
  const logged = (what: string) => (error: unknown) => {
    app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, `shift report: ${what} on read failed; the pass will`);
    return false;
  };
  if (phaseOf(handin) === "checking") {
    await checkReportNow(app, { handinId: handin.id, shiftId: subject.shift.id, catalog }, now).catch(logged("Hub's check"));
    await moveWhenDue(app.db, { shiftId: subject.shift.id }, now).catch(logged("the move to «Подтвердите»"));
  }
  await settleAskedTakes(app, { handinId: handin.id, userIds: subject.userIds }, now).catch(logged("a take still asked"));
}

/**
 * A shift and its report as the reader may see it. Who may read, what is due (`dueNow` writes) and the report's row come
 * first, one after another; then the reads that do not need one another go in waves of at most four (`together`: in turn
 * inside a transaction), each asked under its own condition, and the claims only once the view says which lines are seen.
 */
export async function readSubject(app: HandinApp, actor: HandinActor, subject: Subject, now: Date, options: { withPost?: boolean } = {}): Promise<ShiftReportResponse> {
  const { db } = app;
  const catalog = await pageCatalog(db);
  const access = accessOf(actor, subject, catalog);
  // A gone shift's report (`subjectOf`, `allowGoneWithReport`) is read as it is stored: nothing is due on it, no draft
  // is computed, nothing on the board is the reader's to press; it waits for the owner (`gone`).
  const goneShift = subject.shift.state === "dropped" || subject.shift.state === "merged";
  // What is due by now happens before the board is drawn (the pass is only the backstop): Hub's check of a report in
  // «Проверка», its move to «Подтвердите» when Gengar's 10 minutes are up, a take on its sales still asked.
  const found = await findHandinByShift(db, subject.shift.id);
  const advance = found !== null && !goneShift && !(actor.kind === "person" && actor.preview);
  if (advance) await dueNow(app, { handin: found, subject, catalog }, now);
  const handin = advance ? await findHandinByShift(db, subject.shift.id) : found;
  const own = access.access === "own";
  const shiftPages = subject.shift.pages.filter((page) => page.salesFrom !== null).map((page) => page.pageLabel);

  // The first wave: the report's own rows. The marks are of a draft: the person's own is always wanted, another reader's
  // only once the versions say nothing is handed in.
  const [versions, ownMarks, offPlatformRows, [postCopies, arbiterMinutes]] = await together(db, [
    async () => (handin === null ? [] : listHandinVersions(db, handin.id)),
    async () => (handin === null || goneShift || !own ? [] : listHandinMarks(db, handin.id)),
    async () => (handin === null ? [] : listOffPlatform(db, handin.id)),
    async () => [handin === null ? [] : await listHandinPostCopies(db, handin.id), await saleArbiterMinutesNow(app)] as const,
  ]);
  const latest = versions.at(-1) ?? null;

  // The person's draft: their own reading, a team lead's and the owner's before anything is handed in.
  const wantsDraft = !goneShift && (own || (latest === null && access.draftPreview));
  const marks = handin === null || !wantsDraft || own ? ownMarks : await listHandinMarks(db, handin.id);
  const agentGrant = actor.kind === "agent" ? { allowedPageIds: new Set(actor.pageIds) } : undefined;
  const facts = wantsDraft ? await draftFacts(db, subject, handin, catalog, now, marks, [], agentGrant) : null;
  const draft = facts === null ? null : draftLines(facts, marks);
  const offPlatform = offPlatformOfRows(offPlatformRows, catalog.labelOf);

  const lineIds = [...(draft ?? []), ...(latest?.lines ?? [])].flatMap((line) => (line.transactionId === null ? [] : [line.transactionId]));
  const nameIds = [
    subject.shift.userId,
    ...[...(draft ?? []), ...(latest?.lines ?? [])].flatMap((line) => [line.rule.toUserId, line.rule.senderUserId, line.shareWithUserId]),
    ...versions.map((version) => version.actorUserId),
  ].filter((id): id is number => id !== null);
  // The second wave: what the lines and versions name. The colleagues are the person's own reading, the reader's logins
  // another person's: never both.
  const [[names, keyNames], fans, details, colleagues, readerPerson] = await together(db, [
    async () => [
      await listHandinNames(db, nameIds),
      await listHandinAgentKeyNames(db, versions.flatMap((version) => (version.agentKeyId === null ? [] : [version.agentKeyId]))),
    ] as const,
    () => listHandinSaleFans(db, lineIds),
    async () => (facts === null ? new Map<number, ShiftReportLineFacts>() : lineDetails(db, subject, facts, catalog)),
    async () => (own && subject.enabled && !goneShift
      ? listHandinColleagues(db, {
        pageIds: shiftPages.map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined),
        exceptUserIds: subject.userIds,
      })
      : []),
    async () => (own || actor.kind !== "person" ? null : findHandinPersonOfUser(db, actor.userId)),
  ]);
  const context: ViewContext = { details, catalog, names, fans };
  const posts = own && !goneShift && latest !== null && handin !== null ? postsOf(latest, subject, handin, context) : [];

  let view: ShiftReportBody | null = null;
  if (wantsDraft) {
    view = bodyOf({
      source: "draft", version: null, subject, lines: draft ?? [], offPlatform, comment: handin?.comment ?? "", modelComments: handin?.modelComments ?? {},
      shiftPages, cutTo: access.cutTo, computedAt: now, context,
    });
  } else if (latest !== null) {
    view = bodyOf({
      source: "version", version: latest, subject, lines: latest.lines, offPlatform: latest.offPlatform.map((line) => ({ ...line })),
      comment: latest.comment, modelComments: latest.modelComments, shiftPages: latest.pages.map((page) => page.pageLabel), cutTo: access.cutTo,
      computedAt: latest.submittedAt, context, storedSums: goneShift,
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
  const seenIds = own ? lineIds : (view?.lines ?? []).flatMap((line) => (line.transactionId === null ? [] : [line.transactionId]));
  const reader = own || actor.kind !== "person" ? null
    : { userIds: readerPerson?.userIds ?? [actor.userId], decides: actor.role === "owner" || actor.role === "team_lead" };
  // The third wave: the claims of the lines seen, and what is asked beside the board (the ledger's answers are waited for
  // with no lock held, as before).
  const [reportClaims, postSeen, gone, provisional] = await together(db, [
    () => claimsOfReport(db, {
      shiftId: subject.shift.id,
      handinId: handin?.id ?? null,
      userIds: subject.userIds,
      lineIds: [...new Set(seenIds)],
      own,
      readerUserId: actor.kind === "person" ? actor.userId : subject.shift.userId,
      cutToPageIds: access.cutTo === null ? null : new Set([...access.cutTo].map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined)),
      reader,
    }),
    // Asked only once the post was copied: before that there is nothing for the ledger to have seen.
    async () => (options.withPost === true && own && !goneShift && latest !== null && handin?.postCopiedAt != null
      ? postSeenOf(app, subject, versionReportDate(latest, handin)) : null),
    () => goneReportView(app, { actor, subject, handin, latest }),
    // Told, never a hold: a computation that fails leaves it out (logged), the board reads on.
    async () => (own && subject.shift.state === "going"
      ? provisionalOf(app, subject, now).catch((error: unknown) => {
        app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, "shift report: what a going shift lacks was not computed");
        return null;
      })
      : null),
  ]);
  // A gone shift's report waits for the owner: no claim on it is the reader's to answer.
  const claims = goneShift ? reportClaims.map((claim) => ({ ...claim, canAnswer: false })) : reportClaims;
  // A reader cut to their pages reads a gone shift's own pages only (its board and sums are cut the same).
  const shiftWire = shiftWireOf(subject, handin, names);
  const cutTo = access.cutTo;
  const shift = goneShift && cutTo !== null ? { ...shiftWire, pages: shiftWire.pages.filter((label) => cutTo.has(label)) } : shiftWire;

  return {
    shift,
    access: access.access,
    enabled: subject.enabled,
    canEdit: own && subject.enabled && !goneShift,
    state: handin?.state ?? "open",
    latest: latest === null ? null : versionSummary(latest, names, keyNames, access.cutTo),
    versions: [...versions].reverse().map((version) => versionSummary(version, names, keyNames, access.cutTo)),
    view,
    afterSubmission,
    posts,
    colleagues,
    claims,
    boardShift: boardOn(subject),
    board: await readBoard({
      db, subject, catalog, cutTo: access.cutTo, draftPreview: access.draftPreview, handin, versions, draft, now,
      posts: posts.map((post) => ({ modelSlug: post.modelSlug, modelName: post.modelName })),
      postCopies,
      postSeen,
      actor: { access: access.access, kind: actor.kind, enabled: subject.enabled && !goneShift },
      arbiterMinutes,
    }),
    gone,
    provisional,
    serverNow: now.toISOString(),
  };
}

/**
 * The person's own shift still going, as it would stand were it closed now (chatter-shifts.ts `ifClosedNow`): what it
 * lacks to be counted as a shift. Told on the board, never a hold on «Сдать смену». Null — nothing lacks, or the work
 * going on now is not this row's.
 */
async function provisionalOf(app: HandinApp, subject: Subject, now: Date): Promise<ShiftThresholdLeft | null> {
  const people = await readPeopleWork(app.db, {
    from: new Date(subject.shift.startedAt.getTime() - DAY_MS), to: now, now, pages: "all", userId: subject.shift.userId,
  });
  // The going work is this row's only when they overlap: a row not yet closed by the sync is not the work begun after it.
  const from = subject.shift.startedAt.getTime();
  const to = Math.max(subject.shift.endedAt.getTime(), from);
  const going = people.get(subject.shift.userId)?.work
    .find((work) => work.kind === "shift" && work.ongoing && work.startedAt <= to && work.endedAt >= from) ?? null;
  return going === null ? null : shiftThresholdLeft(going.ifClosedNow);
}

/** The shift as a report's answer names it. Pure. */
function shiftWireOf(subject: Subject, handin: HandinRow | null, names: ReadonlyMap<number, string>): ShiftReportResponse["shift"] {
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

/** `shiftReport`: a shift and its report as the reader may see it (the board's own read asks whether the ledger has seen the post). */
export async function readShiftReport(app: HandinApp, actor: HandinActor, shiftId: number, now: Date = new Date()): Promise<ShiftReportResponse> {
  // A gone shift's own report is read here (read-only, `gone`); every write refuses it.
  const subject = await subjectOf(app.db, shiftId, { allowGoneWithReport: true });
  const response = await readSubject(app, actor, subject, now, { withPost: true });
  // If the worker moved a merged shift's report to its target between `subjectOf` and `findHandinByShift`, resolve the
  // original shift id once more so the caller reads the target's report instead of an empty gone shell.
  if (subject.shift.state === "merged" && response.latest === null) {
    const moved = await subjectOf(app.db, shiftId, { allowGoneWithReport: true });
    if (moved.shift.id !== subject.shift.id) return readSubject(app, actor, moved, now, { withPost: true });
  }
  return response;
}

/**
 * Whether the ledger has seen the post of the person's report day: its report days (`/v1/report-days`, the read «Мои
 * смены» makes) list a post of that day. Null — not known (the ledger away, not connected, or another person's rows).
 */
async function postSeenOf(app: HandinApp, subject: Subject, reportDate: string): Promise<boolean | null> {
  // The test team is never asked of the ledger (sandbox/realm.ts): «не известно».
  if (await userIsTest(app, subject.shift.userId)) return null;
  try {
    const body = await ledgerGet(app, "/v1/report-days", { from: reportDate, to: reportDate, hub_user_id: String(subject.shift.userId) }, { client: "shift-report-board" });
    const days = parseLedgerReportDays(app, body).filter((day) => day.report_date === reportDate && (subject.person === null || day.person === subject.person.code));
    return days.some((day) => day.posted_at !== null || day.post_id !== null);
  } catch {
    return null;
  }
}

/** The shift an agent means: by id, else the person's latest; the person by Telegram id or code. */
export async function agentSubject(
  app: HandinApp,
  query: { telegramUserId?: number | undefined; person?: string | undefined; shiftId?: number | undefined },
  now: Date = new Date(),
): Promise<Subject> {
  const named = query.telegramUserId !== undefined || query.person !== undefined
    ? await findHandinPersonBy(app.db, { ...(query.person !== undefined ? { code: query.person } : {}), ...(query.telegramUserId !== undefined ? { telegramUserId: query.telegramUserId } : {}) })
    : null;
  if ((query.telegramUserId !== undefined || query.person !== undefined) && named === null) throw notFound();
  let shiftId = query.shiftId ?? null;
  if (shiftId === null) {
    const latest = await findLatestHandinShift(app.db, { userIds: named?.userIds ?? [], before: now });
    if (latest === null) throw notFound();
    shiftId = latest.id;
  }
  const subject = await subjectOf(app.db, shiftId).catch(() => {
    throw notFound();
  });
  if (named !== null && !subject.userIds.some((id) => named.userIds.includes(id))) throw notFound();
  return subject;
}

/** `agentShiftReport`: the person's report as the person sees it, for an agent writing their words. */
export async function readAgentShiftReport(app: HandinApp, principal: AgentAuthPrincipal, pageIds: readonly number[], query: Parameters<typeof agentSubject>[1], now: Date = new Date()) {
  const subject = await agentSubject(app, query, now);
  // Reading needs no sender: the words are written later, each checked.
  const actor = handinAgentActorOf(principal, pageIds, { telegramUserId: subject.person?.telegramUserId ?? 0 });
  return readSubject(app, actor, subject, now);
}

/** How many open drafts `shiftReportsList` computes for their total. */
const LIST_DRAFTS_MAX = 7;

/**
 * The person's OWN shifts not handed in yet, begun since their switch: each one's draft total now, the one number «Мои
 * смены» shows until the hand-in («предварительно») — the newest few; an older one shows none rather than slow the
 * screen. Only ever for the reader's own shifts (`shiftReportsList`, «Смены → Отчёты»): a draft is its person's.
 */
export async function ownDraftTotals(
  db: Database,
  input: { person: HandinPerson; userIds: number[]; shifts: readonly HandinShift[]; handins: ReadonlyMap<number, HandinRow>; catalog: PageCatalog; now: Date },
): Promise<Map<number, number>> {
  const drafts = new Map<number, number>();
  const { person, userIds, handins, catalog, now } = input;
  if (person.submitsShiftSince === null) return drafts;
  const since = person.submitsShiftSince.getTime();
  const open = input.shifts
    .filter((shift) => shift.startedAt.getTime() >= since && handins.get(shift.id)?.state !== "submitted")
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
    .slice(0, LIST_DRAFTS_MAX);
  for (const shift of open) {
    const subject: Subject = { shift, person, userIds, enabled: true };
    const handin = handins.get(shift.id) ?? null;
    const marks = handin === null ? [] : await listHandinMarks(db, handin.id);
    const facts = await draftFacts(db, subject, handin, catalog, now, marks);
    const offPlatform = handin === null ? [] : offPlatformOfRows(await listOffPlatform(db, handin.id), catalog.labelOf);
    drafts.set(shift.id, reportSums(draftLines(facts, marks), facts.pages, offPlatform).totalMills);
  }
  return drafts;
}

/** `shiftReportsList`: a person's shifts of a window with their report's state. */
export async function listShiftReports(
  app: HandinApp,
  actor: HandinPersonActor,
  query: { from: string; to: string; userId?: number | undefined },
  now: Date = new Date(),
): Promise<ShiftReportsListResponse> {
  const { db } = app;
  const fromAt = new Date(`${query.from}T00:00:00+03:00`);
  const toAt = new Date(Date.parse(`${query.to}T00:00:00+03:00`) + DAY_MS);
  if (!(toAt > fromAt) || toAt.getTime() - fromAt.getTime() > 62 * DAY_MS) throw new BadRequestError("from..to must be 1 to 62 Moscow days");
  const userId = query.userId ?? actor.userId;
  const person = (await listHandinPeopleOfUsers(db, [userId])).get(userId) ?? null;
  const userIds = [...new Set([userId, ...(person?.userIds ?? [])])];
  const own = userIds.includes(actor.userId);
  const enabled = person?.submitsShiftSince != null;
  if (own && !enabled) return { enabled: false, enabledSince: null, shifts: [], serverNow: now.toISOString() };

  const catalog = await pageCatalog(db);
  let cutTo: Set<string> | null = null;
  if (!own && actor.role !== "owner") {
    cutTo = new Set(actor.pageIds.map((id) => catalog.labelOf.get(id)).filter((label): label is string => label !== undefined));
  }
  const shifts = (await listHandinShifts(db, { userIds, from: fromAt, to: toAt }))
    .filter((shift) => cutTo === null || shift.pages.some((page) => cutTo!.has(page.pageLabel)));
  const handins = await listHandinsOfShifts(db, shifts.map((shift) => shift.id));
  const versions = await listCurrentHandinVersions(db, [...handins.values()].map((handin) => handin.id));
  const drafts = own && enabled ? await ownDraftTotals(db, { person: person!, userIds, shifts, handins, catalog, now }) : new Map<number, number>();
  const copiedModels = own ? await listHandinsCopiedModels(db, [...versions.keys()]) : new Map<number, string[]>();
  return {
    enabled,
    enabledSince: person?.submitsShiftSince?.toISOString() ?? null,
    shifts: shifts.map((shift) => {
      const handin = handins.get(shift.id) ?? null;
      const version = handin === null ? null : versions.get(handin.id) ?? null;
      const item = shiftListItemOf(shift, handin, version, person, cutTo);
      // Own counted board report: each model's post copied or not; a shift of two models is copied when both are.
      const posts = own && item.phase === "counted" && handin !== null && version !== null
        ? postsCopiedOf(version, shift, catalog, copiedModels.get(handin.id) ?? [], handin.postCopiedAt !== null)
        : null;
      return {
        ...item,
        postCopied: posts === null ? null : posts.copied >= posts.total,
        posts,
        draftTotalMills: drafts.get(shift.id) ?? null,
      };
    }),
    serverNow: now.toISOString(),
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

/** A shift of a list with its stored report: the newest version's number and total (cut to the reader's pages). Pure. */
function shiftListItemOf(shift: HandinShift, handin: HandinRow | null, version: HandinVersionRow | null, person: HandinPerson | null, cutTo: Set<string> | null) {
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

// ── What is stored, read as it is: the owner's agent door ───────────────────
//
// The owner's agent door (payouts plan 2026-11-24, §1.8; owner-agent-door.ts) reads a report as STORED: the shift row,
// its hand-in and its versions, projected whole, as the owner sees them. Nothing is due here — no check, no phase moved,
// no take settled (`dueNow` never runs), no draft computed — and nothing is written. The live realm only: a shift of a
// test person answers as one that does not exist.

const MAX_LIST_DAYS = 62;

function windowOf(from: string, to: string): { fromAt: Date; toAt: Date } {
  const fromAt = new Date(`${from}T00:00:00+03:00`);
  const toAt = new Date(Date.parse(`${to}T00:00:00+03:00`) + DAY_MS);
  if (!(toAt > fromAt) || toAt.getTime() - fromAt.getTime() > MAX_LIST_DAYS * DAY_MS) throw new BadRequestError(`from..to must be 1 to ${MAX_LIST_DAYS} Moscow days`);
  return { fromAt, toAt };
}

async function storedSubject(app: HandinApp, shiftId: number): Promise<Subject> {
  // Reads of what is stored, nothing due: a gone shift's own report is read where it is.
  const subject = await subjectOf(app.db, shiftId, { allowGoneWithReport: true });
  if (await userIsTest(app, subject.shift.userId)) throw notFound();
  return subject;
}

/** A person's shifts of a window with their stored reports (every login of theirs). */
export async function readStoredShiftReports(app: HandinApp, input: { person: string; from: string; to: string }) {
  const { db } = app;
  const { fromAt, toAt } = windowOf(input.from, input.to);
  const row = await findPersonRowByCode(db, input.person);
  if (row === null || row.isTest) throw notFound();
  const userIds = (await findHandinPersonBy(db, { code: row.code }))?.userIds ?? [];
  const person = userIds.length === 0 ? null : (await listHandinPeopleOfUsers(db, [userIds[0]!])).get(userIds[0]!) ?? null;
  const shifts = userIds.length === 0 ? [] : await listHandinShifts(db, { userIds, from: fromAt, to: toAt });
  const handins = await listHandinsOfShifts(db, shifts.map((shift) => shift.id));
  const versions = await listCurrentHandinVersions(db, [...handins.values()].map((handin) => handin.id));
  return {
    person: { code: row.code, displayName: row.displayName },
    shifts: shifts.map((shift) => {
      const handin = handins.get(shift.id) ?? null;
      return shiftListItemOf(shift, handin, handin === null ? null : versions.get(handin.id) ?? null, person, null);
    }),
  };
}

/** A shift's stored report: the version asked for (the newest when none is), whole; null — nothing handed in. */
export async function readStoredShiftReport(app: HandinApp, input: { shiftId: number; version?: number | undefined }) {
  const { db } = app;
  const subject = await storedSubject(app, input.shiftId);
  const handin = await findHandinByShift(db, subject.shift.id);
  const versions = handin === null ? [] : await listHandinVersions(db, handin.id);
  const latest = versions.at(-1) ?? null;
  const shown = input.version === undefined ? latest : versions.find((one) => one.version === input.version) ?? null;
  if (input.version !== undefined && shown === null) throw new NotFoundError(`The shift has no version ${input.version}`);
  const catalog = await pageCatalog(db);
  const names = await listHandinNames(db, [
    subject.shift.userId,
    ...(shown?.lines ?? []).flatMap((line) => [line.rule.toUserId, line.rule.senderUserId, line.shareWithUserId]),
    ...versions.map((version) => version.actorUserId),
  ].filter((id): id is number => id !== null));
  const fans = await listHandinSaleFans(db, (shown?.lines ?? []).flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])));
  const keyNames = await listHandinAgentKeyNames(db, versions.flatMap((version) => (version.agentKeyId === null ? [] : [version.agentKeyId])));
  const context: ViewContext = { details: new Map(), catalog, names, fans };
  return {
    shift: shiftWireOf(subject, handin, names),
    state: handin?.state ?? ("open" as const),
    phase: handin === null || !boardOn(subject) ? null : phaseOf(handin),
    view: shown === null ? null : bodyOf({
      source: "version", version: shown, subject, lines: shown.lines, offPlatform: shown.offPlatform.map((line) => ({ ...line })),
      comment: shown.comment, modelComments: shown.modelComments, shiftPages: shown.pages.map((page) => page.pageLabel), cutTo: null,
      computedAt: shown.submittedAt, context, storedSums: true,
    }),
    latest: latest === null ? null : versionSummary(latest, names, keyNames, null),
  };
}

/** A shift's stored versions, newest first. */
export async function readStoredShiftReportVersions(app: HandinApp, input: { shiftId: number }) {
  const { db } = app;
  const subject = await storedSubject(app, input.shiftId);
  const handin = await findHandinByShift(db, subject.shift.id);
  const versions = handin === null ? [] : await listHandinVersions(db, handin.id);
  const names = await listHandinNames(db, versions.map((version) => version.actorUserId).filter((id): id is number => id !== null));
  const keyNames = await listHandinAgentKeyNames(db, versions.flatMap((version) => (version.agentKeyId === null ? [] : [version.agentKeyId])));
  return {
    shiftId: subject.shift.id,
    state: handin?.state ?? ("open" as const),
    versions: [...versions].reverse().map((version) => versionSummary(version, names, keyNames, null)),
  };
}

// ── Writes ───────────────────────────────────────────────────────────────────

/**
 * A write of the board in the report's turn (review 2026-12, P1-11): the settlements' lock every writer of whose a sale is
 * takes first, then the report's row, and its phase read under them — the action must be the writer's in that phase
 * (`mayAct`), else 409 `phase`. Every write of the board takes it (a line, «Спросить», «нет в Hub», the comment, «мимо
 * площадки», «Найти продажу», a move undone), so none lands in a report «Сдать смену» closed meanwhile. A shift handed in
 * the old way (no board) has no phases: the lock alone; so does a null action (a sale's comment, «мимо площадки»: any
 * time). The report, or null — none written yet (a draft).
 */
export async function lockedBoard(db: Database, subject: Subject, actor: HandinActor, action: BoardAction | null): Promise<HandinRow | null> {
  await lockSaleSettlements(db);
  await requireShiftStays(db, subject.shift.id);
  const handin = await findHandinByShift(db, subject.shift.id, { lock: true });
  if (action !== null && boardOn(subject)) {
    const phase = phaseOf(handin);
    // The writer passed `writableSubject`: the shift is their own, switched on.
    if (!mayAct({ access: "own", kind: actor.kind, enabled: subject.enabled }, action, phase)) throw new PhaseConflictError(subject.shift.id, phase);
  }
  return handin;
}

/**
 * The shift a person's write lands on, read again in the settlements' turn (FOR SHARE, before the report's row): gone
 * since the subject was read — dropped: 404; merged: 409 `shift_gone` — nothing is written to it (its report waits for
 * the owner, or moves to the shift it joined).
 */
export async function requireShiftStays(db: Database, shiftId: number): Promise<void> {
  const state = await findShiftState(db, shiftId, { lock: true });
  if (state === null || state.state === "dropped") throw new NotFoundError("No such shift");
  if (state.state === "merged") throw new ConflictError("This shift was merged into another: its report waits for the owner", { reason: "shift_gone" });
}

/** The word a mark says (its kind and its colleague), to tell whether two marks say the same. */
const wordOf = (mark: { statement: string | null; shareWithUserId: number | null; toUserId?: number | null } | undefined) =>
  `${mark?.statement ?? ""}:${mark?.shareWithUserId ?? ""}:${mark?.toUserId ?? ""}`;

/** `shiftReportLineSet`: what the person says of a sale of the draft, and its note. */
export async function setShiftReportLine(
  app: HandinApp,
  actor: HandinActor,
  input: { shiftId: number; transactionId: number; body: ShiftReportLineBody },
  now: Date = new Date(),
): Promise<{ savedAt: string }> {
  const { subject, catalog } = await writableSubject(app, actor, input.shiftId);
  const agentGrant = actor.kind === "agent" ? { allowedPageIds: new Set(actor.pageIds) } : undefined;
  if (agentGrant !== undefined) {
    const [targetSale] = await listHandinSalesByIds(app.db, [input.transactionId]);
    if (!targetSale || !agentGrant.allowedPageIds.has(targetSale.pageId)) {
      throw new NotFoundError("This sale is not in the shift's draft");
    }
  }
  const existing = await findHandinByShift(app.db, subject.shift.id);
  const marks = existing === null ? [] : await listHandinMarks(app.db, existing.id);
  const before = marks.find((mark) => mark.transactionId === input.transactionId);
  // No word in the body: the comment alone, the word as it stands (written as stored: an old-way gift stays «не моё»
  // with its question). No comment in the body: the comment as it stands. A write never carries back what it did not say.
  const keepWord = input.body.statement === undefined;
  const statement: Statement | null = keepWord ? before?.statement ?? null : input.body.statement ?? null;
  // «Олега» on one's own sale (the board, package R): given to a colleague of the sale's page, settled at once in theirs.
  const giveTo = statement === "give" ? (keepWord ? before?.toUserId : input.body.toUserId) ?? null : null;
  if (statement === "give" && giveTo === null) throw new BadRequestError("«Отдать» names the colleague", { reason: "give_to_missing" });
  const note = input.body.note === undefined ? before?.note ?? null
    : input.body.note === null || input.body.note.trim() === "" ? null : input.body.note.trim();
  const shareWith = statement === "share" ? (keepWord ? before?.shareWithUserId : input.body.shareWithUserId) ?? null : null;
  if (statement === "share" && shareWith === null) throw new BadRequestError("«делим с…» names the colleague", { reason: "share_with_missing" });

  // The word changes when its kind or its colleague does («пополам с Олегом» → «пополам с Тимуром» is a new word).
  const wordChanged = (before?.statement ?? null) !== statement || (before?.shareWithUserId ?? null) !== shareWith || (before?.toUserId ?? null) !== giveTo;
  // The person's own word on this sale already settled between the two (a take that stands, an agreement): its terms
  // made the reports' versions and the sale's home, so the line is their own now and «моя» is no word of it (the draft
  // sets it aside; the board sends none). No word here keeps theirs and writes the comment, in any phase; another word
  // would say one thing while the settlement counts another — «Отменить» first, else only the decider.
  if (wordChanged && existing !== null && before?.statement != null
    && (await listSaleClaims(app.db, { transactionIds: [input.transactionId], states: ["agreed"], kinds: ["claim"] })).some((claim) => claim.claimantHandinId === existing.id)) {
    if (statement !== null) throw new ConflictError("This sale is already settled: only the decider changes it now", { reason: "claim_settled" });
    const who = writer(actor);
    await app.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      // The comment alone, in the report's turn: the word as it stands now, the comment only when the body sent one.
      await lockedBoard(db, subject, actor, null);
      const stored = (await listHandinMarks(db, existing.id)).find((mark) => mark.transactionId === input.transactionId) ?? before;
      await setHandinMark(db, {
        handinId: existing.id, transactionId: input.transactionId, statement: stored.statement, shareWithUserId: stored.shareWithUserId, toUserId: stored.toUserId ?? null,
        note: input.body.note === undefined ? stored.note : note, byUserId: who.byUserId, byAgentKeyId: who.byAgentKeyId, at: now,
      });
    });
    return { savedAt: now.toISOString() };
  }
  // On the board, ticks and «чья» change only while it is edited (the draft, or a «Правка» left from before the sale game
  // until the pass closes it); a sale's comment any time.
  const phase = phaseOf(existing);
  if (boardOn(subject) && wordChanged && phase !== "draft" && phase !== "fixing") throw new PhaseConflictError(subject.shift.id, phase);
  // «Не моя» on a share a colleague's move gave the person (line 1, the sale game): the move goes back as it came — what
  // it replaced, or the rule — never «declined» nor the owner's matter (those are for the owner's own decisions). Never
  // on a paid day of anyone holding the sale (the ledger asked first).
  // The same by the person's own word through an agent («со слов»): never the owner's matter for a chatters' move.
  // Said even when the line already had «не моё» before the share came (the word unchanged): it sends the share back.
  if (boardOn(subject) && !keepWord && statement === "not_mine") {
    const received = await receivedMoveOf(app.db, { transactionId: input.transactionId, userIds: subject.userIds });
    const waiting = received === null ? [] : (await listSaleDeliveries(app.db, { decisionIds: [received.id], userIds: subject.userIds, pendingOnly: true }));
    if (received !== null && waiting.length > 0) {
      // A draft's word, only while the draft is edited: the phase before any undo (again in its turn, `lockedBoard`).
      if (phase !== "draft" && phase !== "fixing") throw new PhaseConflictError(subject.shift.id, phase);
      // The move the board showed, never one made since (the newer move stays): the person's door names it always (null —
      // the board showed none, so not this one); an agent «со слов», when it knows it.
      const expected = input.body.expectedDecisionId;
      if (actor.kind === "person" ? expected !== received.id : expected !== undefined && expected !== received.id) {
        throw new ConflictError("Пока вы смотрели, доли изменились", { reason: "stale" });
      }
      const by: SettleBy = actor.kind === "person" ? personSettleBy({ door: actor.door, userId: actor.userId })
        : { door: writer(actor).door, actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: null, telegramSenderId: null };
      await undoMove(app, {
        decisionId: received.id, userIds: subject.userIds, as: "recipient", by, note: "Не моя: передачу отклонил тот, кому отдали",
        // In the report's turn: a draft's word, only while the draft is edited (never once «Сдать смену» closed it).
        also: async (txDb) => { await lockedBoard(txDb, subject, actor, "edit"); },
      }, now);
      await runSaleClaims(app, now).catch(() => undefined);
      return { savedAt: now.toISOString() };
    }
  }
  // «Пополам» or «отдать» with a colleague who hands shifts in the old way (no board): the decider decides — a Telegram
  // post knows decisions, not agreements (arena round 3) — and no day of silence runs.
  let claiming = false;
  let oldWayTo: { userId: number; pageId: number | null } | null = null;
  if (statement !== null && wordChanged) {
    // A new word: the sale must be a line of the draft that takes it — or, «моё», a sale the person may add by hand.
    const facts = await draftFacts(app.db, subject, existing, catalog, now, marks, [], agentGrant);
    const line = facts.classified.find((one) => one.sale.transactionId === input.transactionId);
    if (line?.sale.home.reason === "authors_pending") throw new BadRequestError("Проверяем: автор уточняется", { reason: "authors_pending" });
    claiming = statement === "mine" || (statement === "share" && line?.group !== "mine");
    if (line === undefined) {
      if (statement !== "mine") throw new NotFoundError("This sale is not in the shift's draft");
      const claimable = await claimableSales(app.db, subject, actor, existing, now);
      const matched = claimable.find((row) => row.transactionId === input.transactionId);
      if (matched === undefined) {
        throw new NotFoundError("This sale cannot be added to this report", { reason: "not_claimable" });
      }
      // A nobody's sale added so is the person's by their word (owner, 2026-11-26): no question to anyone, the line
      // counts it whole unless another person's report holds it (then the hand-in's claim is with that colleague).
    } else if (line.claimed === true ? statement !== "mine" : !statementAllowed(line.group, statement)) {
      throw new BadRequestError("This line does not take that word", { reason: "statement_not_allowed" });
    } else if (statement === "share" && line.group !== "mine" && line.sale.home.kind === "nobody") {
      // «Пополам с» a near sale is a question to its holder; a nobody sale has none, so only «моё» (the person's word).
      throw new BadRequestError("A sale of nobody takes only «моё»", { reason: "statement_not_allowed" });
    }
    if (statement === "mine" && note === null) throw new BadRequestError("«Это моё» needs one line of why", { reason: "note_required" });
    // Given to the pot by its holder: the owner decides it; nobody takes it meanwhile.
    if (statement === "mine" && (await listOpenPotOffers(app.db)).some((one) => one.transactionId === input.transactionId && !subject.userIds.includes(one.userId))) {
      throw new ConflictError("This sale waits for the owner's word on the pot", { reason: "pot_offer_open" });
    }
    if ((shareWith !== null || giveTo !== null) && line !== undefined) {
      const colleagues = await listHandinColleagues(app.db, {
        pageIds: [line.sale.pageLabel].map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined),
        exceptUserIds: subject.userIds,
      });
      if (shareWith !== null && !colleagues.some((one) => one.userId === shareWith)) throw new BadRequestError("Share with a colleague of the page", { reason: "share_with_unknown" });
      if (giveTo !== null && !colleagues.some((one) => one.userId === giveTo)) throw new BadRequestError("Give to a colleague of the page", { reason: "give_to_unknown" });
      const colleague = shareWith ?? giveTo!;
      const theirs = await findHandinPersonOfUser(app.db, colleague);
      if (boardOn(subject) && line.group === "mine" && theirs?.submitsShiftSince == null) oldWayTo = { userId: colleague, pageId: catalog.idOf.get(line.sale.pageLabel) ?? null };
    }
  } else if (statement === "mine" && note === null) {
    throw new BadRequestError("«Это моё» needs one line of why", { reason: "note_required" });
  }

  const who = writer(actor);
  const by: SettleBy = actor.kind === "person" ? personSettleBy(actor)
    : { door: who.door, actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: null, telegramSenderId: null };
  const withdrawing = wordChanged && existing && (await listSaleClaims(app.db, { transactionIds: [input.transactionId], states: ["asked", "owner"] }))
    .some((claim) => claim.claimantHandinId === existing.id && claim.origin === "draft");
  const paid = withdrawing ? await paidDaysOfSale(app, input.transactionId) : new Map<number, boolean | null>();
  let released: MadeVersion[] | undefined;
  const isTest = await userIsTest(app, subject.shift.userId);
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The report's turn (P1-11): a new word only in a phase that takes it, read under the lock; a comment alone any time.
    const turn = await lockedBoard(db, subject, actor, wordChanged ? "edit" : null);
    // The line as the turn reads it: a field the body did not send is the one stored now, never the one read before the
    // turn (a write since keeps its comment, or its word). A word said over a line whose word changed since is 409
    // `stale`: it was checked against the other one.
    const stored = turn === null ? undefined : (await listHandinMarks(db, turn.id)).find((mark) => mark.transactionId === input.transactionId);
    if (!keepWord && wordOf(stored) !== wordOf(before)) throw new ConflictError("Пока вы смотрели, строка изменилась", { reason: "stale" });
    // A word over a decision that stands (the sale game), read in the settlements' turn and after the line was seen: the
    // draft's words never say one thing while the decision counts another. Only the recipient's «Не моя» of a chatters'
    // move (above) and the decline of the owner's delivery to this person («не моё» of line 3, and taking it back) remain;
    // anything else is 409 `decided` (the card: «Отдать…», «Отменить передачу», «Спор»).
    if ((claiming || oldWayTo !== null) && await saleFinalized(db, input.transactionId)) {
      throw new ConflictError("Владелец уже решил, кому записана продажа", { reason: "owner_decision" });
    }
    if (boardOn(subject) && wordChanged) {
      const decided = (await listActiveSaleDecisions(db, [input.transactionId])).get(input.transactionId);
      if (decided !== undefined) {
        const declineOrBack = statement === "not_mine" || (statement === null && before?.statement === "not_mine");
        const ownersDelivery = declineOrBack && (decided.line === 3 || decided.line === null)
          && (await listSaleDeliveries(db, { decisionIds: [decided.id], userIds: subject.userIds })).length > 0;
        if (!ownersDelivery) throw new ConflictError("Эта продажа решена: «Отдать…», «Отменить передачу» или «Спор»", { reason: "decided" });
      }
    }
    const handin = await handinFor(db, subject);
    // Given to a colleague without the board: the person's share goes now (their «не моё»), the colleague's waits for the
    // decider; «пополам» keeps the person's half and the other half waits. No word in the body: the one stored now.
    const written = keepWord ? stored?.statement ?? null : oldWayTo !== null && statement === "give" ? "not_mine" as const : statement;
    await setHandinMark(db, {
      handinId: handin.id, transactionId: input.transactionId, statement: written,
      shareWithUserId: keepWord ? stored?.shareWithUserId ?? null : shareWith,
      toUserId: keepWord ? stored?.toUserId ?? null : written === "give" ? giveTo : null,
      note: input.body.note === undefined ? stored?.note ?? null : note,
      byUserId: who.byUserId, byAgentKeyId: who.byAgentKeyId, at: now,
    });
    let declinedDeliveries: UpdatedDeliveryRow[] = [];
    let reopenedDeliveries: UpdatedDeliveryRow[] = [];
    if (wordChanged && written === "not_mine") {
      declinedDeliveries = await updateReportDeliveries(db, {
        transactionIds: [input.transactionId], userId: subject.shift.userId,
        shiftId: subject.shift.id, state: "declined", reportDate: handin.reportDate,
      });
    } else if (wordChanged && before?.statement === "not_mine" && written !== "not_mine") {
      reopenedDeliveries = await reopenReportDeliveries(db, {
        transactionIds: [input.transactionId], userId: subject.shift.userId, shiftId: subject.shift.id,
      });
    }
    // Open/close declined-delivery owner matters INSIDE the settlements lock transaction so a concurrent revert
    // or owner cancel/supersede can never race with matter creation and leave a zombie matter behind.
    if (declinedDeliveries.length > 0 && !isTest) {
      const [sale] = await listHandinSalesByIds(db, [input.transactionId]);
      const names = await listHandinNames(db, [subject.shift.userId]);
      const personName = names.get(subject.shift.userId) ?? `#${subject.shift.userId}`;
      const details = sale
        ? `${sale.pageLabel}, ${formatUsdFromMills(sale.netMills)}, ${dayWords(moscowDayOfMs(sale.occurredAt.getTime()))}`
        : `#${input.transactionId}`;
      for (const delivery of declinedDeliveries) {
        await openMatter(db, {
          key: saleDeliveryDeclinedKey(delivery.decisionId, delivery.recipientUserId),
          kind: SALE_DELIVERY_DECLINED_KIND,
          source: "server",
          title: `${personName} отклонил(а) отданную продажу («не моё»): ${details}`,
          object: { type: "transaction", id: String(delivery.transactionId) },
          pageIds: sale ? [sale.pageId] : [],
          owner: { role: "owner" },
          money: true,
          evidence: {
            decisionId: delivery.decisionId,
            recipientUserId: delivery.recipientUserId,
            transactionId: delivery.transactionId,
            shiftId: subject.shift.id,
          },
          link: "/workboard/waiting",
        }, { door: "system" }, now);
      }
    }
    if (reopenedDeliveries.length > 0) {
      for (const delivery of reopenedDeliveries) {
        await closeMatter(db, {
          key: saleDeliveryDeclinedKey(delivery.decisionId, delivery.recipientUserId),
          how: "resolved",
          writer: "server",
        }, { door: "system" }, now);
      }
    }
    if (wordChanged) {
      // A new word takes back a question asked from the draft about this sale.
      for (const claim of (await listSaleClaims(db, { transactionIds: [input.transactionId], states: ["asked", "owner"] }))) {
        // Not a disagreement with Gengar's card: that one is the decider's, whatever the word (review round 2).
        if (claim.claimantHandinId === handin.id && claim.origin === "draft" && !(claim.escalatedWhy === "disagree" && claim.answer === null)) {
          await refuseUnaskedReports(db, input.transactionId, paid, (line) => line.settled === "agreed" || countsOrDisputes(line));
          await updateSaleClaim(db, claim.id, { state: "withdrawn", closedAt: now }, now, { ifState: claim.state });
          released ??= await wordTakenBackWithin(db, { claimId: claim.id, transactionId: input.transactionId, by, paid, now });
        }
      }
    }
    if (oldWayTo !== null) {
      const fields = {
        pageId: oldWayTo.pageId, kind: "claim" as const, claimantVersion: null, statement: statement === "share" ? "share" as const : null,
        shareWithUserId: statement === "share" ? oldWayTo.userId : null, claimantNote: note, claimedAt: now, sideShiftId: null,
        state: "owner" as const, escalatedAt: now, escalatedWhy: "no_side" as const,
      };
      const known = (await listSaleClaims(db, { transactionIds: [input.transactionId] }))
        .find((claim) => claim.claimantHandinId === handin.id && claim.sideUserId === oldWayTo!.userId);
      if (known === undefined) {
        await insertSaleClaim(db, { ...fields, transactionId: input.transactionId, claimantUserId: subject.shift.userId, claimantHandinId: handin.id, sideUserId: oldWayTo.userId, origin: "draft" }, now);
      } else if (known.state === "withdrawn") {
        await reopenSaleClaim(db, known.id, fields, now);
      }
    }
  });
  if (released) await afterTakeSettled(app, released, input.transactionId, now);
  if (released || oldWayTo !== null) await runSaleClaims(app, now).catch(() => undefined);
  // «Общак» said or taken back: the owner's matter opens or closes now, not at the next pass.
  if (statement === "pot" || before?.statement === "pot") {
    await syncCheckMatters(app, now).catch((error: unknown) => {
      app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, "shift report: the pot's matter did not follow the word; the next pass will");
    });
  }
  return { savedAt: now.toISOString() };
}

/**
 * «Найти продажу» of a sale that is the person's own already (H8: only their own rows are told): `already_in_report` — a
 * counted line of theirs (its shift and day), `arriving` — a share given to them that waits for their next shift.
 */
export class SaleAlreadyYoursError extends ConflictError {
  readonly shiftId: number | null;
  readonly reportDate: string | null;
  constructor(message: string, input: { reason: "already_in_report" | "arriving"; shiftId: number | null; reportDate: string | null }) {
    super(message, { reason: input.reason });
    this.shiftId = input.shiftId;
    this.reportDate = input.reportDate;
  }
}

/** How far back a sale may be added by hand. */
export const CLAIMABLE_DAYS = 7;
const CLAIMABLE_LIMIT = 1000;

async function claimablePageIds(db: Database, subject: Subject, actor: HandinActor): Promise<number[]> {
  const pageIds = await listHandinAccessiblePageIds(db, subject.userIds);
  if (actor.kind !== "agent") return pageIds;
  const granted = new Set(actor.pageIds);
  return pageIds.filter((id) => granted.has(id));
}

/**
 * The sales the person may add to this report by hand: of the last 7 days, on the pages they may open (an agent: of
 * its grant too), in no report of theirs (the newest version of each).
 */
async function claimableSales(db: Database, subject: Subject, actor: HandinActor, handin: HandinRow | null, now: Date): Promise<HandinSaleRow[]> {
  const pageIds = await claimablePageIds(db, subject, actor);
  const rows = await listHandinSalesOnPages(db, {
    pageIds,
    from: new Date(now.getTime() - CLAIMABLE_DAYS * DAY_MS),
    to: now,
    limit: CLAIMABLE_LIMIT,
    hideNobody: true,
    includeNobodyForUserIds: subject.userIds,
  });
  const reported = await listReportedSales(db, { userIds: subject.userIds, since: new Date(now.getTime() - (CLAIMABLE_DAYS + 3) * DAY_MS).toISOString().slice(0, 10) });
  return rows.filter((row) => {
    if (row.home?.reason === "authors_pending") return false;
    const held = reported.get(row.transactionId);
    return held === undefined || held.handinId === handin?.id;
  });
}

/**
 * «Добавить продажу» (H8): one service operation behind both the Workboard add-sale dialog and
 * `hub shift-report line --report-sale`. The report's phase first, in its turn (`lockedBoard`): a report that takes no
 * new line is 409 `phase` before anything is looked for. Then a nobody's sale of the last `CLAIMABLE_DAYS`, strictly
 * within the caller's granted pages and realm, by the platform's exact `transactionRef` (never Hub's own id of the sale)
 * OR (`fan` + `amountMills`). The person's own rows are asked every time and speak first: exactly one counted line of
 * theirs that holds a sale the words name — any report — is 409 `already_in_report` with its shift and day, one share
 * given to them that waits for their next shift is 409 `arriving`. Anything else that is not exactly one nobody's sale
 * (more than one of theirs, 0 or >1 nobody's, someone else's line, another page or realm, an older sale) is the
 * identical 404 with NO candidate list, so hidden sales' existence/count is never leaked. A sale any handed-in report
 * counts already, or one its holder gave to the pot, is nobody's no more and never matched. Exact 1 match writes the
 * person's «моё» on it in the same turn: the person's word (owner, 2026-11-26), so the line counts the whole net like
 * any other, no question to the owner.
 */
export async function reportSaleToOwner(
  app: HandinApp,
  actor: HandinActor,
  input: {
    shiftId: number;
    transactionRef?: string | undefined;
    fan?: string | undefined;
    amountMills?: number | undefined;
    note: string;
  },
  now: Date = new Date(),
): Promise<{ transactionId: number; savedAt: string }> {
  const { subject } = await writableSubject(app, actor, input.shiftId);
  const note = input.note.trim();
  if (note === "") throw new BadRequestError("Укажите короткое пояснение, почему продажа ваша", { reason: "note_required" });
  const ref = input.transactionRef?.trim() ?? "";
  const fan = input.fan?.trim() ?? "";
  if (ref === "" && (fan === "" || input.amountMills === undefined || input.amountMills <= 0)) {
    throw new BadRequestError("Укажите номер транзакции или фана и сумму", { reason: "sale_query_required" });
  }
  let pageIds = await listHandinAccessiblePageIds(app.db, subject.userIds);
  if (actor.kind === "agent") {
    const granted = new Set(actor.pageIds);
    pageIds = pageIds.filter((id) => granted.has(id));
  }
  const realm = (await userIsTest(app, subject.shift.userId)) ? "test" : "live";
  const who = writer(actor);
  const words = ref !== "" ? { transactionRef: ref } : { fan, amountMills: input.amountMills };
  const sale = await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The phase in the report's turn before anything is looked for (H8): a report that takes no new line answers 409
    // whatever the words name, so a closed board never tells a hidden sale from none.
    const existing = await lockedBoard(db, subject, actor, "edit");
    // Both searches, always (H8): nobody's sales of the last `CLAIMABLE_DAYS` (what «Добавить продажу» lists), and the
    // person's own rows — a counted line of theirs (any report, this one too) or a share that waits for their next shift.
    const matches = await findSalesForReportClaim(db, { pageIds, realm, ...words, since: new Date(now.getTime() - CLAIMABLE_DAYS * DAY_MS), limit: 2 });
    const own = await findOwnSalesForReportClaim(db, { pageIds, realm, userIds: subject.userIds, ...words, limit: 2 });
    // The person's own rows speak first, and alone: one of theirs is told where it is (that leaks nothing), whatever
    // hidden sales the words name too — never a nobody's sale taken past their own, and never an answer that tells how
    // many hidden ones there are.
    if (own.length === 1) {
      const found = own[0]!;
      if (found.where === "report") {
        throw new SaleAlreadyYoursError(`Эта продажа уже в вашем отчёте смены ${dayWords(found.reportDate)}`, { reason: "already_in_report", shiftId: found.shiftId, reportDate: found.reportDate });
      }
      throw new SaleAlreadyYoursError("Эта продажа уже ждёт вашей смены", { reason: "arriving", shiftId: null, reportDate: null });
    }
    // Security invariant (H8): more than one of their own, 0 or >1 nobody's matches, out-of-grant, out of the window and
    // cross-realm all return the exact same error.
    if (own.length > 1 || matches.length !== 1) {
      throw new NotFoundError("Не удалось точно найти продажу. Укажите номер транзакции или точные данные фана и сумму.", { reason: "sale_not_matched" });
    }
    const sale = matches[0]!;
    const handin = existing ?? await handinFor(db, subject);
    await setHandinMark(db, {
      handinId: handin.id,
      transactionId: sale.transactionId,
      statement: "mine",
      shareWithUserId: null,
      toUserId: null,
      note,
      byUserId: who.byUserId,
      byAgentKeyId: who.byAgentKeyId,
      at: now,
    });
    await insertHandinEvent(db, {
      handinId: handin.id,
      event: "shift_report.sale_reported",
      door: who.door,
      actorUserId: who.byUserId,
      agentKeyId: who.byAgentKeyId,
      onBehalfOfUserId: actor.kind === "agent" ? subject.shift.userId : null,
      changes: {
        transactionId: sale.transactionId,
        ...(actor.kind === "agent" && actor.sourceRef !== null ? { sourceRef: actor.sourceRef } : {}),
      },
      at: now,
    });
    return sale;
  });
  return { transactionId: sale.transactionId, savedAt: now.toISOString() };
}

/**
 * `shiftReportClaimable`: what «Добавить → продажу» offers — the person's own writer only — nobody's sales hidden
 * (H8), the newest first, each with whose it is by the rule in plain words.
 */
export async function readShiftReportClaimable(app: HandinApp, actor: HandinActor, shiftId: number, now: Date = new Date()): Promise<ShiftReportClaimableResponse> {
  const { subject } = await writableSubject(app, actor, shiftId);
  const handin = await findHandinByShift(app.db, subject.shift.id);
  const rows = await claimableSales(app.db, subject, actor, handin, now);
  const waitingIds = rows.filter((row) => row.home?.home === "waiting").map((row) => row.transactionId);
  const waitingFacts = waitingIds.length === 0
    ? new Map()
    : new Map((await listSaleFacts(app.db, { transactionIds: waitingIds })).map((fact) => [fact.transactionId, fact]));
  const names = await listHandinNames(app.db, [
    ...rows.flatMap((row) => row.home?.shares.map((share) => share.userId) ?? []),
    ...[...waitingFacts.values()].flatMap((fact) => (fact.ppvSender === null ? [] : [fact.ppvSender.userId])),
  ]);
  // A sale someone gave to the pot waits for the owner: never «ничья → Это моё» meanwhile.
  const potOffers = new Set((await listOpenPotOffers(app.db)).map((one) => one.transactionId));
  const sales = rows.map((row) => {
    if (potOffers.has(row.transactionId)) {
      return {
        transactionId: row.transactionId, pageLabel: row.pageLabel, platform: row.platform, kind: row.kind, occurredAt: row.occurredAt.toISOString(),
        netMills: row.netMills, fan: row.fan, home: "pot", words: "общак, решает владелец", waitsUntil: null,
      };
    }
    const to = row.home?.shares.find((share) => !subject.userIds.includes(share.userId)) ?? null;
    const own = row.home?.shares.some((share) => subject.userIds.includes(share.userId)) ?? false;
    const homeKind = (row.home?.home ?? "unknown") as SaleHomeKind;
    const waitingSenderId = homeKind === "waiting" ? waitingFacts.get(row.transactionId)?.ppvSender?.userId ?? null : null;
    const isOwnWaiting = waitingSenderId !== null && subject.userIds.includes(waitingSenderId);
    const waitingSenderName = waitingSenderId === null ? null : names.get(waitingSenderId) ?? null;
    const waitsUntil = homeKind === "waiting" ? row.home?.waitsUntil ?? null : null;
    const words = row.home === null ? "правило ещё не посчитало её"
      : own ? "по правилу ваша, в отчёт другой вашей смены"
        : reasonWords({
          group: "near",
          added: false,
          reason: row.home.reason as SaleHomeReason,
          homeKind,
          toName: to === null ? null : names.get(to.userId) ?? null,
          senderName: waitingSenderName,
          isOwnWaiting,
          waitsUntil,
          alreadyIn: null,
        });
    return {
      transactionId: row.transactionId,
      pageLabel: row.pageLabel,
      platform: row.platform,
      kind: row.kind,
      occurredAt: row.occurredAt.toISOString(),
      netMills: row.netMills,
      fan: row.fan,
      home: homeKind,
      words,
      waitsUntil: waitsUntil?.toISOString() ?? null,
    };
  });
  sales.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const pageIds = await claimablePageIds(app.db, subject, actor);
  const realm = (await userIsTest(app, subject.shift.userId)) ? "test" : "live";
  const claimableIds = new Set(sales.map((sale) => sale.transactionId));
  const ownRows = await listOwnSalesForClaimable(app.db, {
    pageIds,
    realm,
    userIds: subject.userIds,
    exceptHandinId: handin?.id ?? null,
    since: new Date(now.getTime() - (CLAIMABLE_DAYS + 3) * DAY_MS).toISOString().slice(0, 10),
    limit: 500,
  });
  // «уже ждёт вашей смены» by the board's own rule (`arrivingShares`): never a share this report holds already or one
  // handed to the owner. Each row says the person's part: what the report counts, the share waiting, never the whole
  // sale's net (review 2026-12, B-9).
  const arriving = await arrivingShares(app.db, subject.userIds, subject.shift.id);
  const own = ownRows
    .filter((row) => !claimableIds.has(row.transactionId) && (row.where === "report" || arriving.has(row.transactionId)))
    .map((row) => ({
      transactionId: row.transactionId,
      pageLabel: row.pageLabel,
      platform: row.platform,
      kind: row.kind,
      occurredAt: row.occurredAt.toISOString(),
      netMills: (row.where === "arriving" ? arriving.get(row.transactionId) : row.countedMills) ?? row.netMills,
      fan: row.fan,
      where: row.where,
      shiftId: row.shiftId,
      reportDate: row.reportDate,
    }));
  return { sales, own, serverNow: now.toISOString() };
}

/**
 * `shiftReportCommentSet`: the draft's comment. With a model: that model's own (0432), for its post and the next shift
 * on its pages; the model must be one of the report's. Without: the one comment of every post.
 */
export async function setShiftReportComment(
  app: HandinApp,
  actor: HandinActor,
  input: { shiftId: number; comment: string; modelSlug?: string | undefined },
  now: Date = new Date(),
) {
  const { subject, catalog } = await writableSubject(app, actor, input.shiftId);
  const agentGrant = actor.kind === "agent" ? { allowedPageIds: new Set(actor.pageIds) } : undefined;
  const modelSlug = input.modelSlug ?? null;
  if (modelSlug !== null && !(await isReportModel(app.db, { subject, catalog, modelSlug, allowedPageIds: agentGrant?.allowedPageIds }, now))) {
    throw new BadRequestError("This model is not one of the report's pages", { reason: "model_not_in_report" });
  }
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // In the report's turn: while the report takes the person's comments (the hand-in takes the comment with it).
    await lockedBoard(db, subject, actor, "note");
    const handin = await handinFor(db, subject);
    await setHandinComment(db, { handinId: handin.id, comment: input.comment, modelSlug, at: now });
  });
  return { savedAt: now.toISOString() };
}

/**
 * Whether a model is one of the report's: of the shift's pages or its counted version's, else of the posts the draft
 * would make now (the models its `comments` offer: a page of a «долёт» too).
 */
async function isReportModel(
  db: Database,
  input: { subject: Subject; catalog: PageCatalog; modelSlug: string; allowedPageIds?: ReadonlySet<number> | undefined },
  now: Date,
): Promise<boolean> {
  const { subject, catalog, modelSlug, allowedPageIds } = input;
  const allowedLabel = (label: string) => {
    if (allowedPageIds === undefined) return true;
    const id = catalog.idOf.get(label);
    return id !== undefined && allowedPageIds.has(id);
  };
  const ofPages = (labels: readonly string[]) => labels.some((label) => allowedLabel(label) && pageModelOf(catalog, label).modelSlug === modelSlug);
  if (ofPages(shiftPageLabels(subject.shift))) return true;
  const handin = await findHandinByShift(db, subject.shift.id);
  if (handin === null) return false;
  const latest = (await listCurrentHandinVersions(db, [handin.id])).get(handin.id);
  if (latest !== undefined && ofPages(latest.pages.map((page) => page.pageLabel))) return true;
  const marks = await listHandinMarks(db, handin.id);
  const facts = await draftFacts(db, subject, handin, catalog, now, marks, [], allowedPageIds ? { allowedPageIds } : undefined);
  const lines = draftLines(facts, marks);
  const offPlatform = offPlatformOfRows(await listOffPlatform(db, handin.id), catalog.labelOf);
  const draft = { pages: reportSums(lines, facts.pages, offPlatform).pages, lines, comment: handin.comment, modelComments: handin.modelComments };
  return commentsOf(draft, subject, catalog, null).some((one) => one.modelSlug === modelSlug);
}

/** `shiftReportOffPlatformAdd`: «мимо площадки», waiting for the owner. */
export async function addShiftReportOffPlatform(app: HandinApp, actor: HandinActor, input: { shiftId: number; body: ShiftReportOffPlatformBody }, now: Date = new Date()) {
  const { subject } = await writableSubject(app, actor, input.shiftId);
  const who = writer(actor);
  const row = await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // In the report's turn, any phase: before the hand-in it goes with the candidate; after it, it waits for the owner,
    // whose «Подтвердить» makes the report's version (`decideOffPlatformLine`).
    await lockedBoard(db, subject, actor, null);
    const handin = await handinFor(db, subject);
    const added = await insertOffPlatform(db, {
      handinId: handin.id, userId: subject.shift.userId, amountMills: input.body.amountMills, fromWhom: input.body.fromWhom.trim(),
      whatFor: input.body.whatFor.trim(), byUserId: who.byUserId, byAgentKeyId: who.byAgentKeyId, at: now,
    });
    await insertHandinEvent(db, {
      handinId: handin.id, event: "shift_report.off_platform_added", door: who.door, actorUserId: who.byUserId, agentKeyId: who.byAgentKeyId,
      onBehalfOfUserId: actor.kind === "agent" ? subject.shift.userId : null,
      changes: { offPlatformId: added.id, ...(actor.kind === "agent" && actor.sourceRef !== null ? { sourceRef: actor.sourceRef } : {}) }, at: now,
    });
    return added;
  });
  return { line: offPlatformWire(row), savedAt: now.toISOString() };
}

/** `shiftReportOffPlatformWithdraw`: the person takes back a line the owner has not decided. */
export async function withdrawShiftReportOffPlatform(app: HandinApp, actor: HandinActor, input: { shiftId: number; offPlatformId: number }, now: Date = new Date()) {
  const { subject } = await writableSubject(app, actor, input.shiftId);
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // In the report's turn, as it was added (a line still waiting for the owner).
    const handin = await lockedBoard(db, subject, actor, null);
    if (handin === null || !(await withdrawOffPlatform(db, { handinId: handin.id, id: input.offPlatformId, at: now }))) {
      throw new NotFoundError("No such «мимо площадки» line waiting in this report");
    }
  });
  return { savedAt: now.toISOString() };
}

/**
 * After a version the person made («Подтверждаю»): «Сдайте смену» closes, a version after the ledger paid the
 * day raises the owner's matter, and a statement that touches another person reaches them now.
 */
export async function afterPersonVersion(
  app: HandinApp,
  input: { subject: Subject; catalog: PageCatalog; version: { id: number; version: number; totalMills: number }; pages: readonly string[]; paidDay: string; dayPaid: boolean | null },
  now: Date,
): Promise<void> {
  const { subject, catalog, version } = input;
  const system = { door: "system" as const };
  await closeMatter(app.db, { key: `${SHIFT_REPORT_MISSING_KIND}:${subject.shift.id}`, how: "resolved", writer: "server" }, system, now).catch((error: unknown) => {
    app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, "shift report: the matter «Сдайте смену» did not close");
  });
  if (input.dayPaid === true) {
    const pageIds = input.pages.map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined);
    await openMatter(app.db, {
      key: `${SHIFT_REPORT_AFTER_PAID_KIND}:${version.id}`,
      kind: SHIFT_REPORT_AFTER_PAID_KIND,
      source: "server",
      title: `Отчёт смены после выплаты: ${subject.person?.displayName ?? "чаттер"}, ${input.paidDay}, версия ${version.version}`,
      object: { type: "shift", id: String(subject.shift.id) },
      pageIds,
      owner: { role: "owner" },
      money: true,
      evidence: { shiftId: subject.shift.id, reportDate: input.paidDay, version: version.version, totalMills: version.totalMills },
      link: `/workboard/report/${subject.shift.id}`,
    }, system, now).catch((error: unknown) => {
      app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, "shift report: the owner's matter «после выплаты» did not open");
    });
  }
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ shiftId: subject.shift.id, err: error instanceof Error ? error.message : String(error) }, "shift report: the claims pass after a version failed; the next one will");
  });
}

/**
 * A version's line as the ledger's feed serves it: the format never changes (R-board §8) — the board's «отдал» and «в
 * общак» read as «не моё» (`ledgerStatementOf`), an off-platform line is not a line here. Pure.
 */
export function feedLineOf(line: HandinVersionLine): AgentShiftReportsFeedResponse["reports"][number]["lines"] {
  if (line.transactionId === null || line.pageLabel === null) return [];
  return [{
    transactionId: line.transactionId,
    pageLabel: line.pageLabel,
    group: line.group,
    netMills: line.netMills,
    ruleShareMills: line.rule.shareMills,
    ruleHome: line.rule.home,
    ruleReason: line.rule.reason,
    statement: ledgerStatementOf(line.statement),
    shareWithUserId: line.shareWithUserId,
    note: line.note,
    amountMills: line.amountMills,
    claimedMills: line.claimedMills ?? null,
    added: line.added,
    disputed: line.disputed,
    settled: line.settled ?? null,
  }];
}

// ── The ledger's feed ────────────────────────────────────────────────────────

/**
 * `agentShiftReportsFeed`: every version after the cursor, in the feed's order. The versions committed since the last
 * read are placed first (0405, `placeHandinVersionsInFeed`): a version is placed only once committed, after every place
 * given before, so a version whose transaction commits after a later one's is served after it — the cursor (`next`, a
 * place) never passes a version not served yet, however the hand-ins interleave (review R2-b). A place moves only to
 * the end (a held version released for its key): a reader keeps versions by id, and a report's newest is its highest
 * `version`.
 */
export async function readShiftReportsFeed(
  app: HandinApp,
  input: { pageIds: readonly number[]; since?: string | undefined; limit: number; agentKeyId?: number | undefined; realm?: "live" | "test" },
  now: Date = new Date(),
): Promise<AgentShiftReportsFeedResponse> {
  const afterSeq = input.since === undefined ? 0 : Number(input.since);
  // Held back for the key's pages (review R2b-4): kept per key and listed on its every read until it may read them.
  // Then the version gets a new place at the end of the feed and leaves the list, before this read: the cursor serves
  // it like any other, so an answer that is lost is asked again and brings it again.
  if (input.agentKeyId !== undefined) await releaseHandinFeedHeld(app.db, { agentKeyId: input.agentKeyId, pageIds: input.pageIds });
  await placeHandinVersionsInFeed(app.db);
  const read = await listHandinVersionsAfter(app.db, { afterSeq, limit: input.limit, pageIds: input.pageIds, realm: input.realm ?? "live" });
  let held = read.held;
  if (input.agentKeyId !== undefined) {
    await holdHandinFeedVersions(app.db, { agentKeyId: input.agentKeyId, versionIds: read.held.map((one) => one.id) });
    held = await listHandinFeedHeld(app.db, { agentKeyId: input.agentKeyId, pageIds: input.pageIds });
  }
  // The feed keeps one comment (0432): the models' own as one text, by the models of the version's pages.
  const catalog = read.served.some((row) => Object.keys(row.modelComments).length > 0) ? await pageCatalog(app.db) : null;
  const feedComment = (row: (typeof read.served)[number]) => (catalog === null ? row.comment
    : commentText(row, modelsOfPages(catalog, row.pages.map((page) => page.pageLabel)), { line: (name, text) => `«${name}»: ${text}`, separator: "\n" }));
  return {
    reports: read.served.map((row) => ({
      id: row.id,
      seq: row.seq,
      person: row.personCode,
      hubUserId: row.userId,
      shiftId: row.shiftId,
      reportDate: row.reportDate,
      version: row.version,
      submittedAt: row.submittedAt.toISOString(),
      door: row.door as ShiftReportDoor,
      telegramMessageRef: row.telegramMessageRef,
      totalMills: row.totalMills,
      // Every line's page is a page of the version: one stored before `reportSums` named them all gets them here, at 0.
      pages: pagesWithLines(row.pages.map((page) => page.pageLabel), row.lines)
        .map((pageLabel) => row.pages.find((page) => page.pageLabel === pageLabel) ?? { pageLabel, amountMills: 0 }),
      lines: row.lines.flatMap(feedLineOf),
      offPlatform: row.offPlatform.filter((line) => line.state !== "withdrawn").map((line) => offPlatformWire(line)),
      comment: feedComment(row),
      dayPaid: row.dayPaid,
      ruleVersion: row.ruleVersion,
      madeFor: row.madeFor === null ? null : {
        kind: row.madeFor.kind,
        claimId: row.madeFor.kind === "claim" ? row.madeFor.claimId : null,
        decisionId: row.madeFor.kind === "decision" ? row.madeFor.decisionId : null,
        offPlatformId: row.madeFor.kind === "off_platform" ? row.madeFor.offPlatformId : null,
        transactionId: row.madeFor.kind === "claim" || row.madeFor.kind === "decision" ? row.madeFor.transactionId : null,
        outcome: row.madeFor.kind === "off_platform" ? row.madeFor.decision : row.madeFor.outcome,
        byUserId: row.actorUserId,
      },
    })),
    held: held.map((one) => ({ ...one, reason: "page_outside_key" as const })),
    next: String(read.last ?? afterSeq),
    // `limit` counts places, held ones too: a page may carry fewer reports than asked, none even, while places follow.
    more: read.more,
    serverNow: now.toISOString(),
  };
}

