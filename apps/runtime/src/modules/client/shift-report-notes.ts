import { routeSchemas, type ShiftReportNotesQuery, type ShiftReportNotesResponse } from "@agency_hub_core/contracts";
import { shiftReportNotesBuilder } from "@agency_hub_core/shared";

import { pageScopeFor } from "../../api/request-auth.ts";
import { requireSessionUser } from "../../services/auth.ts";
import { screenKeep } from "../../services/read-memo.ts";
import { readShiftReportNotes } from "../../services/shift-report-notes.ts";
import { fromLedgerRows } from "../../workboard/ledger-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead } from "../analytics-read.ts";

/**
 * «Смены» and «Мои смены»: what stands between a person's shifts of a day and the report it is paid by
 * (services/shift-report-notes.ts). Any cookie session: the owner reads everyone's days, anyone else (a team lead, a
 * chatter) their own. The ledger is read by GET; nothing is written anywhere.
 */
export function registerShiftReportNotesRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/shift-report-notes", {
    schema: routeSchemas.shiftReportNotes,
  }, async (request, reply): Promise<ShiftReportNotesResponse> => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    // A day told by a breakdown of the ledger's, a page that is not this reader's, days before the rule: the old read answers.
    return fromLedgerRows<ShiftReportNotesQuery, ShiftReportNotesResponse>(appContext, principal, shiftReportNotesBuilder, request.query, () => {
      const pageScope = pageScopeFor(principal);
      return analyticsRead(appContext, reply, {
        op: "shiftReportNotes", lane: "fast", principal, pageScope: pageScope ?? "all", query: request.query,
        // The ledger's report days are read with it: a post changed there is seen when the answer is made anew.
        keep: screenKeep("sales", "shifts", "report", "people"),
      }, (app) => readShiftReportNotes(app, principal, { query: request.query, pageScope }));
    });
  });
}
