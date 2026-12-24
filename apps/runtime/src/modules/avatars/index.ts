import { routeSchemas } from "@agency_hub_core/contracts";

import { readAvatar } from "../../services/avatars/read.ts";
import { NotFoundError } from "../../services/errors.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * The faces of fans and pages (0551), by their random key. A key's picture never changes, so a browser that has it asks no
 * more; whether the reader may have it is asked on every request that comes.
 */
export function registerAvatarRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext, auth } = ctx;

  server.get("/api/v1/avatars/:key", { schema: routeSchemas.avatar, logLevel: "warn" }, async (request, reply) => {
    const image = await readAvatar(appContext, await auth.requirePrincipal(request), request.params.key);
    if (image === null) {
      reply.header("cache-control", "no-store");
      throw new NotFoundError();
    }
    return reply
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .type("image/webp")
      // The contract's body is a string: OpenAPI's binary (api/server.ts, `normalizeOpenApiDocument`).
      .send(image as never);
  });
}
