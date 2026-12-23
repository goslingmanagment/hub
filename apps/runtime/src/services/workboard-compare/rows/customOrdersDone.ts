import { customOrdersDoneBuilder } from "@agency_hub_core/shared";

import { readCustomOrdersDone } from "../../custom-orders/board.ts";
import { rowsCheck } from "./check.ts";

export const customOrdersDoneCheck = rowsCheck({
  builder: customOrdersDoneBuilder,
  questions: () => [{ days: 1 }, { days: 30 }, { days: 90 }],
  old: readCustomOrdersDone,
});
