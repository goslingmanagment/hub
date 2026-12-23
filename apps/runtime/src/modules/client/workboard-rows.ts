import { routeSchemas } from "@agency_hub_core/contracts";

import { NotFoundError } from "../../services/errors.ts";
import type { ApiServer } from "../context.ts";

/** Workboard's rows and their stream (contracts, routes-workboard-rows.ts). */
export function registerWorkboardRowRoutes(server: ApiServer) {
  // Nobody is served from the rows yet.
  const refused = async (): Promise<never> => { throw new NotFoundError("Not found"); };
  server.get("/api/v1/workboard/rows", { schema: routeSchemas.workboardRows }, refused);
  server.get("/api/v1/workboard/stream", { schema: routeSchemas.workboardStream, logLevel: "warn" }, refused);
}
