import type { KernelOperationDef } from "@agency_hub_core/contracts";
import { leanRouteData } from "./leanRouteData.ts";

// The AI streams' frames keep their real check. No screen of Workboard streams, so the bundler drops both.
export { aiFeatureStreamFrameSchema, aiGatewayStreamFrameSchema } from "../../contracts/src/routes.ts";

/**
 * What stands in for `packages/contracts/src/routes.ts` inside the SDK's runtime (`sdk-runtime.ts`) of Workboard's
 * production build (stripWorkboardZod.ts): the same registry shape without Zod. An answer of a declared status passes
 * as it came (Hub has parsed it with the same schema before sending, defaults filled in: `serializerCompiler`); an
 * undeclared status is still refused by the runtime.
 */
const passes = { safeParse: (data: unknown) => ({ success: true as const, data }) };

type LeanSchema = { body?: typeof passes; response: Record<number, typeof passes> };

const responses = leanRouteData.responses.map((statuses) => {
  const response: LeanSchema["response"] = {};
  for (const status of statuses) response[status] = passes;
  return response;
});

export const kernelOperations: Record<string, KernelOperationDef> = {};
export const routeSchemas: Record<string, LeanSchema> = {};
for (const [key, operation, group, hasInput] of leanRouteData.operations) {
  const response = responses[group]!;
  kernelOperations[key] = operation;
  routeSchemas[key] = hasInput ? { body: passes, response } : { response };
}
