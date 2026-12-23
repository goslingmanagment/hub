import { routeSchemas } from "@agency_hub_core/contracts";
import { teamQuestionsBuilder, teamSwapsBuilder } from "@agency_hub_core/shared";

import { requireHumanPrincipal } from "../../services/auth.ts";
import {
  answerQuestion, askTeamQuestion, closeQuestion, questionNotFound, readTeamQuestions, readTeamSwaps, revokeSwap,
} from "../../services/team-questions.ts";
import { requireTeamReader } from "../../services/teams.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Вопросы тому, кто решает (products plan §4.6): a person asks, reads and closes; the decider answers. The rules are
 * services/team-questions.ts over services/teams.ts. Database only.
 */
export function registerTeamQuestionRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/team/questions", { schema: routeSchemas.teamQuestions }, async (request) => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const answer = await fromRows(appContext, principal, teamQuestionsBuilder, request.query, () => readTeamQuestions(appContext, principal, request.query));
    if (answer === null) throw questionNotFound();
    return answer;
  });

  server.post("/api/v1/team/questions", { schema: routeSchemas.teamQuestionAsk }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return askTeamQuestion(appContext, principal, request.body);
  });

  server.post("/api/v1/team/questions/:id/answer", { schema: routeSchemas.teamQuestionAnswer }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return answerQuestion(appContext, principal, request.params.id, request.body);
  });

  server.post("/api/v1/team/questions/:id/close", { schema: routeSchemas.teamQuestionClose }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return closeQuestion(appContext, principal, request.params.id, request.body);
  });

  // «Подмена» (products package W): the approved swaps on «График», and the decider's take-back before the day.
  server.get("/api/v1/team/swaps", { schema: routeSchemas.teamSwaps }, async (request) => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    return fromRows(appContext, principal, teamSwapsBuilder, {}, () => readTeamSwaps(appContext, principal));
  });

  server.post("/api/v1/team/questions/:id/swap/revoke", { schema: routeSchemas.teamSwapRevoke }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return revokeSwap(appContext, principal, request.params.id);
  });
}
