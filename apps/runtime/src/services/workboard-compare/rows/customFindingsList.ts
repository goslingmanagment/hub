import { customFindingsListBuilder } from "@agency_hub_core/shared";

import { readCustomFindings } from "../../custom-orders/board.ts";
import { rowsCheck } from "./check.ts";

export const customFindingsListCheck = rowsCheck({
  builder: customFindingsListBuilder,
  questions: () => [{}],
  old: (app, principal, _query, now) => readCustomFindings(app, principal, now),
});
