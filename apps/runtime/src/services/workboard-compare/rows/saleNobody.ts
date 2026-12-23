import { saleNobodyBuilder } from "@agency_hub_core/shared";

import { readSaleNobody } from "../../sale-claims.ts";
import { rowsCheck } from "./check.ts";

export const saleNobodyCheck = rowsCheck({
  builder: saleNobodyBuilder,
  questions: ({ viewer }) => (viewer.owner ? [{}] : []),
  old: readSaleNobody,
});
