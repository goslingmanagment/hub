import { describe, expect, it } from "vitest";
import { parseAst } from "../apps/workboard/node_modules/vite/dist/node/index.js";

import { routeSchemas } from "../packages/contracts/src/routes.ts";
import { leanRoutes } from "../packages/sdk/src/routes.lean.ts";
import { routeSchemas as leanRouteSchemas } from "../packages/ui/vite/leanRouteSchemas.ts";
import { markSchemasPure, zodLeftovers } from "../packages/ui/vite/stripWorkboardZod.ts";

// Workboard's production build runs the SDK on `routes.lean.ts` in place of the Zod registry
// (packages/ui/vite/stripWorkboardZod.ts): the two must say the same of every operation.

describe("the registry without schemas", () => {
  const full = routeSchemas as Record<string, { params?: unknown; querystring?: unknown; body?: unknown; response: Record<number, unknown> }>;

  it("names every operation of the full one, with the same input and the same statuses", () => {
    const told = Object.fromEntries(Object.entries(full).map(([key, schema]) => [key, {
      hasInput: schema.params !== undefined || schema.querystring !== undefined || schema.body !== undefined,
      statuses: Object.keys(schema.response).map(Number).sort((a, b) => a - b),
    }]));
    expect(leanRoutes).toEqual(told);
  });

  it("stands in for it in the SDK's runtime: a declared status passes as it came, an undeclared one has no schema", () => {
    expect(Object.keys(leanRouteSchemas).sort()).toEqual(Object.keys(full).sort());
    const answer = { anything: [1, 2] };
    const read = leanRouteSchemas.shiftReport!;
    expect(read.response[200]!.safeParse(answer)).toEqual({ success: true, data: answer });
    expect(read.response[418]).toBeUndefined();
  });
});

describe("the schemas marked for the bundler", () => {
  const mark = (code: string) => markSchemasPure(code, parseAst(code));

  it("marks a const built by a call, its arguments included, and leaves plain values and statements", () => {
    expect(mark("export const a = z.object({ ...b.shape, at: iso() });"))
      .toBe("export const a = /* @__PURE__ */ (() => (z.object({ ...b.shape, at: iso() })))();");
    // The routes' own object: with no call in it, it kept every schema it names in the bundle.
    expect(mark("const routes = { rows: { response: { 200: rows, ...errors } } };"))
      .toBe("const routes = /* @__PURE__ */ (() => ({ rows: { response: { 200: rows, ...errors } } }))();");
    expect(mark("export const LIST = [\"a\", \"b\"]; export const f = () => g(); let n = g(); register(n);")).toBeNull();
  });

  it("names a file that still carries Zod or the registry, and only it", () => {
    expect(zodLeftovers({
      "clean.js": { type: "chunk", code: "const horizod=1;" },
      "font.woff2": { type: "asset", source: "zod" },
      "a.js": { type: "chunk", code: "throw new ZodError()" },
      "b.js": { type: "chunk", code: "routeSchemas[key]" },
      "c.js": { type: "chunk", code: "", modules: { "/x/node_modules/zod/v4/core.js": { renderedLength: 9 } } },
      "d.js": { type: "chunk", code: "", imports: ["c.js"], modules: { "/x/node_modules/zod/v4/core.js": { renderedLength: 0 } } },
    })).toEqual(["a.js: \"ZodError\"", "b.js: \"routeSchemas\"", "c.js: 1 modules of zod, used by d.js"]);
  });
});
