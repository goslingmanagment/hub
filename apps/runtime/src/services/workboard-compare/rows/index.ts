import { accountPotsCheck } from "./accountPots.ts";
import { accountStartCheck } from "./accountStart.ts";
import type { AnyRowsCheck } from "./check.ts";
import { clientSendCustodyListCheck } from "./clientSendCustodyList.ts";
import { mattersListCheck } from "./mattersList.ts";
import { mattersWaitingCheck } from "./mattersWaiting.ts";
import { offPlatformPendingCheck } from "./offPlatformPending.ts";
import { pagesCheck } from "./pages.ts";
import { potDetailCheck } from "./potDetail.ts";
import { potsListCheck } from "./potsList.ts";
import { reversalDeductionsQueueCheck } from "./reversalDeductionsQueue.ts";
import { saleDecisionsUnlinkedCheck } from "./saleDecisionsUnlinked.ts";
import { saleNobodyCheck } from "./saleNobody.ts";
import { teamPeopleCheck } from "./teamPeople.ts";
import { teamQuestionsCheck } from "./teamQuestions.ts";
import { teamRolesCheck } from "./teamRoles.ts";
import { teamSwapsCheck } from "./teamSwaps.ts";

/** One for every builder: a read of Workboard answered from the rows with no check here is not served. */
export const ROWS_CHECKS: readonly AnyRowsCheck[] = [
  accountPotsCheck,
  accountStartCheck,
  clientSendCustodyListCheck,
  mattersListCheck,
  mattersWaitingCheck,
  offPlatformPendingCheck,
  pagesCheck,
  potDetailCheck,
  potsListCheck,
  reversalDeductionsQueueCheck,
  saleDecisionsUnlinkedCheck,
  saleNobodyCheck,
  teamPeopleCheck,
  teamQuestionsCheck,
  teamRolesCheck,
  teamSwapsCheck,
];
