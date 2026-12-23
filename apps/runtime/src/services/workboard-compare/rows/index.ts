import { accountStartCheck } from "./accountStart.ts";
import type { AnyRowsCheck } from "./check.ts";
import { pagesCheck } from "./pages.ts";
import { teamPeopleCheck } from "./teamPeople.ts";
import { teamRolesCheck } from "./teamRoles.ts";

/** One for every builder: a read of Workboard answered from the rows with no check here is not served. */
export const ROWS_CHECKS: readonly AnyRowsCheck[] = [
  accountStartCheck,
  pagesCheck,
  teamPeopleCheck,
  teamRolesCheck,
];
