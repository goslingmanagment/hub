import { routeSchemas } from "@agency_hub_core/contracts";

import { auditCtx } from "../../api/request-auth.ts";
import { addForbiddenWord, listForbiddenWordsWire, removeForbiddenWord } from "../../services/forbidden-words.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/** A model's forbidden words (0461): the owner's dictionary in «Настройки → Модели и страницы» (services/forbidden-words.ts). */
export function registerForbiddenWordRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/admin/forbidden-words", { schema: routeSchemas.adminModelForbiddenWords }, async () => {
    return listForbiddenWordsWire(appContext);
  });

  server.post("/api/v1/admin/models/:modelSlug/forbidden-words", { schema: routeSchemas.adminModelForbiddenWordAdd }, async (request) => {
    const principal = await requirePrincipal(request);
    return addForbiddenWord(appContext, auditCtx(principal), request.params.modelSlug, request.body);
  });

  server.delete("/api/v1/admin/models/:modelSlug/forbidden-words/:id", { schema: routeSchemas.adminModelForbiddenWordRemove }, async (request) => {
    const principal = await requirePrincipal(request);
    return removeForbiddenWord(appContext, auditCtx(principal), request.params.modelSlug, request.params.id);
  });
}
