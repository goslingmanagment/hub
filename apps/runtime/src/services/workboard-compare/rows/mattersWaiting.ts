import { mattersWaitingBuilder } from "@agency_hub_core/shared";

import { readMattersWaiting } from "../../matters.ts";
import { rowsCheck } from "./check.ts";

export const mattersWaitingCheck = rowsCheck({
  builder: mattersWaitingBuilder,
  questions: () => [{}, { view: "inbox" as const }],
  old: readMattersWaiting,
});
