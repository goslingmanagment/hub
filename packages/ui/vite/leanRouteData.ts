import { kernelOperations } from "../../sdk/src/operations.ts";
import { leanRoutes } from "../../sdk/src/routes.lean.ts";

// Joined at build time by operation name. The browser needs each name and each set of statuses only once.
const sets = new Map<string, number>();
const responses: (readonly number[])[] = [];
const operations = (Object.keys(kernelOperations) as (keyof typeof kernelOperations)[]).map((key) => {
  const { statuses, hasInput } = leanRoutes[key];
  const signature = statuses.join(",");
  let group = sets.get(signature);
  if (group === undefined) {
    group = responses.length;
    sets.set(signature, group);
    responses.push(statuses);
  }
  return [key, kernelOperations[key], group, hasInput] as const;
});

export const leanRouteData = { responses, operations };
