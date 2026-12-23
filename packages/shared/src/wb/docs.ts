import type { WbHeldSendDoc } from "./kinds/heldSend.ts";
import type { WbMatterDoc } from "./kinds/matter.ts";
import type { WbMatterCheckDoc } from "./kinds/matterCheck.ts";
import type { WbMoneyTaskDoc } from "./kinds/moneyTask.ts";
import type { WbCustomBoardDoc, WbCustomDetailDoc, WbCustomDoc } from "./kinds/custom.ts";
import type { WbFindingDoc } from "./kinds/finding.ts";
import type { WbPageDoc } from "./kinds/page.ts";
import type { WbPersonDoc } from "./kinds/person.ts";
import type { WbPotDoc } from "./kinds/pot.ts";
import type { WbQuestionDoc } from "./kinds/question.ts";
import type { WbSaleDoc } from "./kinds/sale.ts";
import type { WbWaitingOrdersDoc } from "./kinds/waitingOrders.ts";
import type { WbKindName } from "./types.ts";

/** What each kind puts on the wire: the type `forViewer` returns, the only one a builder or a screen reads. A new kind adds its line. */
export interface WbWireDocs {
  moneyTask: WbMoneyTaskDoc;
  custom: WbCustomDoc;
  customBoard: WbCustomBoardDoc;
  customDetail: WbCustomDetailDoc;
  finding: WbFindingDoc;
  page: WbPageDoc;
  person: WbPersonDoc;
  matter: WbMatterDoc;
  matterCheck: WbMatterCheckDoc;
  waitingOrders: WbWaitingOrdersDoc;
  question: WbQuestionDoc;
  heldSend: WbHeldSendDoc;
  sale: WbSaleDoc;
  pot: WbPotDoc;
}

export type WbWireDoc<K extends WbKindName> = K extends keyof WbWireDocs ? WbWireDocs[K] : unknown;
