import type { WbHeldSendDoc } from "./kinds/heldSend.ts";
import type { WbLedgerPayDoc } from "./kinds/ledgerPay.ts";
import type { WbLedgerQuestionDoc } from "./kinds/ledgerQuestion.ts";
import type { WbLedgerReportDoc } from "./kinds/ledgerReport.ts";
import type { WbMatterDoc } from "./kinds/matter.ts";
import type { WbMatterCheckDoc } from "./kinds/matterCheck.ts";
import type { WbMoneyTaskDoc } from "./kinds/moneyTask.ts";
import type { WbCustomBoardDoc, WbCustomDetailDoc, WbCustomDoc } from "./kinds/custom.ts";
import type { WbFindingDoc } from "./kinds/finding.ts";
import type { WbPageDoc } from "./kinds/page.ts";
import type { WbPersonDoc } from "./kinds/person.ts";
import type { WbPotDoc } from "./kinds/pot.ts";
import type { WbPresenceDoc } from "./kinds/presence.ts";
import type { WbPulseDoc } from "./kinds/pulse.ts";
import type { WbPulsePageDoc } from "./kinds/pulsePage.ts";
import type { WbQuestionDoc } from "./kinds/question.ts";
import type { WbSaleDoc } from "./kinds/sale.ts";
import type { WbShiftQualityDoc } from "./kinds/shiftQuality.ts";
import type { WbWaitingOrdersDoc } from "./kinds/waitingOrders.ts";
import type { WbSourceDoc } from "./kinds/source.ts";
import type { WbSourceFanDoc } from "./kinds/sourceFan.ts";
import type { WbSourceHealthDoc } from "./kinds/sourceHealth.ts";
import type { WbSourceSyncDoc } from "./kinds/sourceSync.ts";
import type { WbSourceViewDoc } from "./kinds/sourceView.ts";
import type { WbWorkDoc } from "./kinds/work.ts";
import type { WbKindName } from "./types.ts";

/** What each kind puts on the wire: the type `forViewer` returns, the only one a builder or a screen reads. A new kind adds its line. */
export interface WbWireDocs {
  moneyTask: WbMoneyTaskDoc;
  custom: WbCustomDoc;
  customBoard: WbCustomBoardDoc;
  customDetail: WbCustomDetailDoc;
  finding: WbFindingDoc;
  ledgerPay: WbLedgerPayDoc;
  ledgerQuestion: WbLedgerQuestionDoc;
  ledgerReport: WbLedgerReportDoc;
  page: WbPageDoc;
  person: WbPersonDoc;
  matter: WbMatterDoc;
  matterCheck: WbMatterCheckDoc;
  waitingOrders: WbWaitingOrdersDoc;
  question: WbQuestionDoc;
  heldSend: WbHeldSendDoc;
  sale: WbSaleDoc;
  pot: WbPotDoc;
  source: WbSourceDoc;
  sourceFan: WbSourceFanDoc;
  sourceHealth: WbSourceHealthDoc;
  sourceSync: WbSourceSyncDoc;
  sourceView: WbSourceViewDoc;
  presence: WbPresenceDoc;
  pulse: WbPulseDoc;
  pulsePage: WbPulsePageDoc;
  shiftQuality: WbShiftQualityDoc;
  work: WbWorkDoc;
}

export type WbWireDoc<K extends WbKindName> = K extends keyof WbWireDocs ? WbWireDocs[K] : unknown;
