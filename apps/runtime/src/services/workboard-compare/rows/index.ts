import { accountStartCheck } from "./accountStart.ts";
import type { AnyRowsCheck } from "./check.ts";
import { clientSendCustodyListCheck } from "./clientSendCustodyList.ts";
import { mattersListCheck } from "./mattersList.ts";
import { mattersWaitingCheck } from "./mattersWaiting.ts";
import { pagesCheck } from "./pages.ts";
import { teamPeopleCheck } from "./teamPeople.ts";
import { teamQuestionsCheck } from "./teamQuestions.ts";
import { teamRolesCheck } from "./teamRoles.ts";
import { teamSwapsCheck } from "./teamSwaps.ts";

/** One for every builder: a read of Workboard answered from the rows with no check here is not served. */
export const ROWS_CHECKS: readonly AnyRowsCheck[] = [
  accountStartCheck,
  clientSendCustodyListCheck,
  mattersListCheck,
  mattersWaitingCheck,
  pagesCheck,
  teamPeopleCheck,
  teamQuestionsCheck,
  teamRolesCheck,
  teamSwapsCheck,
];
