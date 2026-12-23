import { leanRoutes } from "../../sdk/src/routes.lean.ts";

// The AI streams' frames keep their real check. No screen of Workboard streams, so the bundler drops both.
export { aiFeatureStreamFrameSchema, aiGatewayStreamFrameSchema } from "../../contracts/src/routes.ts";

/**
 * What stands in for `packages/contracts/src/routes.ts` inside the SDK's runtime (`sdk-runtime.ts`) of Workboard's
 * production build (stripWorkboardZod.ts): the same registry shape without Zod. An answer of a declared status passes
 * as it came (Hub has parsed it with the same schema before sending, defaults filled in: `serializerCompiler`); an
 * undeclared status is still refused by the runtime.
 */
const passes = { safeParse: (data: unknown) => ({ success: true as const, data }) };

export const routeSchemas: Record<string, { body?: typeof passes; response: Record<number, typeof passes> }> = Object.fromEntries(
  Object.entries(leanRoutes).map(([key, { hasInput, statuses }]) => [
    key,
    { ...(hasInput ? { body: passes } : {}), response: Object.fromEntries(statuses.map((status) => [status, passes])) },
  ]),
);
