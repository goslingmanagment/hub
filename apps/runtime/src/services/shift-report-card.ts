import { CHATTER_SALE_KINDS, type ChatterSaleKind } from "@agency_hub_core/contracts";
import type { HandinSaleFan, HandinShift } from "@agency_hub_core/db";
import type { WbReportCard } from "@agency_hub_core/shared";

import { saleKindOf } from "./sale-kinds.ts";
import { modelComment } from "./shift-handin-rules.ts";
import { boardOn, phaseOf } from "./shift-report-board-view.ts";
import { pageModelOf, reportDateOf, shiftPageLabels, type PageCatalog } from "./shift-report-draft.ts";
import { checkEndsAt, gengarState } from "./shift-report-phases.ts";
import { reportSeenBy, type ListedCandidate, type ListedHandin, type ListedLine, type ListedPerson, type ListedVersion } from "./shift-report-read.ts";

/** What a shift's card in the team's lists is made of, whoever reads it. */
export interface ReportCardFacts {
  shift: HandinShift;
  person: ListedPerson | null;
  personName: string;
  /** Every login of the person. */
  userIds: readonly number[];
  handin: ListedHandin | null;
  /** The newest version, the newest hand-in on the board. */
  version: ListedVersion | null;
  candidate: ListedCandidate | null;
  /** The edits Gengar proposed to that hand-in. */
  ownerChanges: number;
  fans: ReadonlyMap<number, Pick<HandinSaleFan, "name">>;
  catalog: Pick<PageCatalog, "info">;
}

/**
 * A shift in the lists of the team's reports for one reader: `cutTo` — the pages of their teams; null — the owner's and the
 * person's own, whole. A draft is its person's alone: nobody else's card has its sum. Pure.
 */
export function reportCardOf(facts: ReportCardFacts, { own, cutTo }: { own: boolean; cutTo: Set<string> | null }, draftTotalMills: number | null): WbReportCard {
  const { shift, person, handin, version, candidate, catalog } = facts;
  const visible = (label: string) => cutTo === null || cutTo.has(label);
  const board = boardOn({ person, shift });
  const phase = board || (handin !== null && (handin.state === "submitted" || handin.phase !== "draft")) ? phaseOf(handin) : null;
  // Before a version — the hand-in on the check; once counted, or reopened, — the version.
  const onCheck = (phase === "checking" || phase === "confirm") && candidate !== null && candidate.confirmedVersion === null;
  const report = onCheck ? candidate : version;
  const seen = report === null ? null : reportSeenBy(report, cutTo);
  const handed: WbReportCard["handed"] = report === null || seen === null ? null : {
    source: onCheck ? "candidate" : "version",
    number: onCheck ? candidate.number : version!.version,
    at: (onCheck ? candidate.madeAt : version!.submittedAt).toISOString(),
    door: report.door,
    totalMills: seen.totalMills,
    pages: seen.pages.filter((page) => visible(page.pageLabel)),
    cut: seen.cut,
    sales: seen.lines.flatMap((line) => saleOf(line, facts.fans)),
  };
  const pages = shiftPageLabels(shift).filter(visible);
  const said = handin === null ? [] : [...new Set([...handed?.pages.map((page) => page.pageLabel) ?? [], ...pages])];
  return {
    shiftId: shift.id, userId: shift.userId, userIds: facts.userIds, personName: facts.personName,
    startedAt: shift.startedAt.toISOString(), endedAt: shift.endedAt.toISOString(), ongoing: shift.state === "going", workedMinutes: shift.workedMinutes, pauses: shift.pauses,
    pages, reportDate: reportDateOf(shift, handin), own, board, phase, handed,
    counted: version === null ? null : { version: version.version, at: version.submittedAt.toISOString() },
    check: candidate === null ? null : checkOf(candidate, facts.ownerChanges, visible),
    comments: said.map((pageLabel) => {
      const model = pageModelOf(catalog, pageLabel);
      return { pageLabel, ...model, comment: modelComment(handin!, model.modelSlug) };
    }),
    draftTotalMills: own && handed === null ? draftTotalMills : null,
    postCopied: own && board && phase === "counted" ? handin?.postCopiedAt != null : null,
  };
}

/** A stored line's kind as the screens name it: the rule's word (`ppv`, `post`…) or Hub's canonical type. */
const kindOfLine = (kind: string): ChatterSaleKind => ((CHATTER_SALE_KINDS as readonly string[]).includes(kind) ? kind as ChatterSaleKind : saleKindOf(kind));

const saleOf = (line: ListedLine, fans: ReportCardFacts["fans"]) => (line.transactionId === null || line.pageLabel === null || line.occurredAt === null || line.amountMills <= 0 ? [] : [{
  at: line.occurredAt, netMills: line.amountMills, kind: kindOfLine(line.kind), pageLabel: line.pageLabel, fanName: fans.get(line.transactionId)?.name ?? null,
}]);

function checkOf(candidate: ListedCandidate, proposals: number, visible: (label: string) => boolean): NonNullable<WbReportCard["check"]> {
  // As at the hand-in, by the reviewer recorded there over every page of the shift: how long Gengar reads is the moment's.
  const gengar = gengarState({
    reviewed: candidate.expectedReviewerPersonId !== null, answeredAt: candidate.gengarAnsweredAt, clean: candidate.gengarClean, handedInAt: candidate.madeAt, now: candidate.madeAt,
  });
  return {
    hub: candidate.hubCheck.filter((page) => visible(page.pageLabel)).map(({ pageLabel, state, foundCount, foundMills }) => ({ pageLabel, state, foundCount, foundMills })),
    gengar: gengar === "silent" ? "reading" : gengar,
    silentAt: gengar === "reading" ? checkEndsAt(candidate.madeAt).toISOString() : null,
    proposals,
  };
}
