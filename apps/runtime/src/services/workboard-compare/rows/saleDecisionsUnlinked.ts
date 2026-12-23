import { saleDecisionsUnlinkedBuilder } from "@agency_hub_core/shared";

import { readUnlinkedDecisions } from "../../sale-claims.ts";
import { rowsCheck } from "./check.ts";

export const saleDecisionsUnlinkedCheck = rowsCheck({
  builder: saleDecisionsUnlinkedBuilder,
  questions: ({ viewer }) => (viewer.owner ? [{}] : []),
  old: (app, principal, _query, now) => readUnlinkedDecisions(app, principal, now),
});
