import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { accountPayBuilder } from "@agency_hub_core/shared";

import { demoError, queryString, type DemoReply, type DemoRequest } from "../core.ts";
import { builtOf } from "./workboard-rows.ts";

/** «Мои деньги» (`accountPay`) of the demo chatter, made of the rows (rows-money.ts `ownPay`). */

const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function accountPay(request: DemoRequest): KernelOperationResponse<"accountPay"> | DemoReply {
  const from = queryString(request, "from") ?? "";
  const to = queryString(request, "to") ?? "";
  if (!BUSINESS_DATE.test(from) || !BUSINESS_DATE.test(to) || to < from) return demoError(400, "Bad Request", "from и to — даты YYYY-MM-DD.");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > 62) return demoError(400, "Bad Request", "At most 62 days");
  return builtOf(accountPayBuilder, request, { from, to }) ?? demoError(503, "Service Unavailable", "The demo's ledger keeps no day so far back");
}
