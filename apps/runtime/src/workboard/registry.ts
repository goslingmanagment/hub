import { WB_KIND_LANES } from "@agency_hub_core/shared";

import { readsByTimer, type WbComputed, type WbKind } from "./kind.ts";
import { burstKind } from "./kinds/burst.ts";
import { heldSendKind } from "./kinds/heldSend.ts";
import { ledgerPayKind } from "./kinds/ledgerPay.ts";
import { guideKind } from "./kinds/guide.ts";
import { ledgerQuestionKind } from "./kinds/ledgerQuestion.ts";
import { ledgerReportKind } from "./kinds/ledgerReport.ts";
import { matterKind } from "./kinds/matter.ts";
import { matterCheckKind } from "./kinds/matterCheck.ts";
import { moneyTaskKind } from "./kinds/moneyTask.ts";
import { customKind } from "./kinds/custom.ts";
import { customBoardKind } from "./kinds/customBoard.ts";
import { customDetailKind } from "./kinds/customDetail.ts";
import { dayPageKind } from "./kinds/dayPage.ts";
import { findingKind } from "./kinds/finding.ts";
import { pageKind } from "./kinds/page.ts";
import { personKind } from "./kinds/person.ts";
import { potKind } from "./kinds/pot.ts";
import { presenceKind } from "./kinds/presence.ts";
import { pulseKind } from "./kinds/pulse.ts";
import { pulsePageKind } from "./kinds/pulsePage.ts";
import { questionKind } from "./kinds/question.ts";
import { reportKind } from "./kinds/report.ts";
import { reportCardKind } from "./kinds/reportCard.ts";
import { saleKind } from "./kinds/sale.ts";
import { shiftKind } from "./kinds/shift.ts";
import { shiftLiveKind } from "./kinds/shiftLive.ts";
import { shiftQualityKind } from "./kinds/shiftQuality.ts";
import { waitingOrdersKind } from "./kinds/waitingOrders.ts";
import { sourceKind } from "./kinds/source.ts";
import { sourceFanKind } from "./kinds/sourceFan.ts";
import { sourceHealthKind } from "./kinds/sourceHealth.ts";
import { sourceSyncKind } from "./kinds/sourceSync.ts";
import { sourceTextsKind } from "./kinds/sourceTexts.ts";
import { sourceViewKind } from "./kinds/sourceView.ts";
import { teamKind } from "./kinds/team.ts";
import { workKind } from "./kinds/work.ts";

/** The kinds as they are, or an error that names every one that cannot be: checked once, when the process loads them. */
export function wbRegistry(kinds: readonly WbKind[]): readonly WbKind[] {
  const known = new Map(kinds.map((kind) => [kind.kind, kind]));
  const wrong: string[] = [];
  if (known.size !== kinds.length) wrong.push("two kinds of one name");
  for (const { kind, lane, stage, inputs } of kinds) {
    if (WB_KIND_LANES[kind] !== lane) wrong.push(`${kind}: not of the lane ${lane}`);
    const names = inputs.map((input) => (input.table ?? input.timed ?? (input.rows !== undefined ? `rows of ${input.rows}` : input.view)));
    if (new Set(names).size !== names.length) wrong.push(`${kind}: one input twice`);
    for (const input of inputs) {
      if ((input.table ?? input.timed)?.startsWith("wb_v_")) wrong.push(`${kind}: ${input.table ?? input.timed} is a view, no mark comes from it`);
      if (input.rows === undefined) continue;
      const source = known.get(input.rows);
      if (source === undefined || source.lane !== lane || source.stage >= stage) wrong.push(`${kind}: the rows of ${input.rows} are not of a lower stage of its lane`);
    }
  }
  if (wrong.length > 0) throw new Error(`Workboard's kinds: ${wrong.join("; ")}`);
  return kinds;
}

/**
 * What a kind answered, before it is written: only the keys it was asked for, each once, and a moment for every row of a
 * kind that reads anything by timer. A row without one there would stay as it is for ever, and nobody would know.
 */
export function assertComputed(kind: WbKind, keys: readonly string[], rows: readonly WbComputed[]): void {
  const asked = new Set(keys);
  for (const row of rows) {
    if (!asked.delete(row.key)) throw new Error(`Workboard's kind ${kind.kind} answered for a key it was not asked for, or twice: ${row.key}`);
  }
  if (!kind.inputs.some(readsByTimer)) return;
  const still = rows.find((row) => row.dueAt === null);
  if (still !== undefined) throw new Error(`Workboard's kind ${kind.kind} reads by timer, and its row ${still.key} has no dueAt`);
}

/** The kinds the projector computes. */
export const WB_KINDS = wbRegistry([
  moneyTaskKind,
  customKind,
  customBoardKind,
  customDetailKind,
  findingKind,
  pageKind,
  personKind,
  matterCheckKind,
  waitingOrdersKind,
  potKind,
  questionKind,
  heldSendKind,
  matterKind,
  reportKind,
  reportCardKind,
  saleKind,
  sourceKind,
  sourceFanKind,
  sourceHealthKind,
  sourceSyncKind,
  sourceTextsKind,
  sourceViewKind,
  ledgerPayKind,
  ledgerReportKind,
  ledgerQuestionKind,
  burstKind,
  presenceKind,
  pulseKind,
  pulsePageKind,
  workKind,
  shiftKind,
  shiftQualityKind,
  dayPageKind,
  shiftLiveKind,
  teamKind,
  guideKind,
]);
