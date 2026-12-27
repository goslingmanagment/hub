/**
 * Two build-only Vite plugins of Workboard's PRODUCTION bundle: Zod and the contracts' schemas stay out of it.
 *
 * Hub validates every answer with the route's schema before it sends it, so a second parse in the browser costs a
 * third of the bundle and proves nothing. Everywhere else the full Zod works as before: `vite dev`, the demo, vitest,
 * the console, the desktop, `packages/sdk` and the SDK vendored into the extension.
 *
 * 1. The SDK and its runtime read the same compact registry in `leanRouteSchemas.ts`. Build the data from the two
 *    generated SDK tables in Node so browsers never have to join them or read the operation names twice.
 * 2. In `packages/contracts/src` and `packages/shared/src`, a top-level `const` built by a call (`z.object(…)`,
 *    `count.optional()`) or with a spread (`{ 200: answer, ...errors }`) is marked pure, so Rolldown drops each schema
 *    nobody reads out of a module imported for its constants: to it a spread may run a getter, and one kept object of
 *    routes keeps all their schemas. Those initialisers only build values; the modules' statements are left as they are.
 * 3. A bundle that still carries Zod or `routeSchemas` fails the build, naming the chunk.
 *
 * A schema a Workboard screen reads at run time brings Zod back: check the fields by hand instead, as
 * `screens/today/legacyHome.ts` does.
 *
 * Outside `src` on purpose, as stripRouteProse.ts: a plain plugin object, compiled by no app's tsconfig.
 */
import { fileURLToPath } from "node:url";
import { leanRouteData } from "./leanRouteData.ts";

/** An ESTree node as the bundler's `this.parse` gives it (offsets into the code it was handed). */
interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface OutputFile {
  type: "chunk" | "asset";
  code?: string;
  source?: string | Uint8Array;
  imports?: string[];
  modules?: Record<string, { renderedLength: number }>;
}

const SDK_RUNTIME = /\/packages\/contracts\/src\/sdk-runtime\.ts$/;
const SDK_INDEX = /\/packages\/sdk\/src\/index\.ts$/;
const SCHEMA_MODULE = /\/packages\/(?:contracts|shared)\/src\/[^/]+\.ts$/;
const ZOD_MODULE = /\/node_modules\/zod\//;
const FORBIDDEN = /\bzod\b|_zod\b|\bZod[A-Z]\w*|routeSchemas/;
const TEXT_ASSET = /\.(?:css|html|js|json|map|svg|txt)$/;
const LEAN_ROUTE_DATA = fileURLToPath(new URL("./leanRouteData.ts", import.meta.url));
const LEAN_ROUTE_SCHEMAS = fileURLToPath(new URL("./leanRouteSchemas.ts", import.meta.url));

/** What the bundler takes for code that may do something, so it keeps the value even when nobody reads it. */
const MAY_RUN = new Set(["CallExpression", "NewExpression", "SpreadElement"]);

/** Whether evaluating this expression may run any code (a function's own body runs later, and is not looked into). */
function mayRun(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(mayRun);
  const node = value as AstNode;
  if (MAY_RUN.has(node.type)) return true;
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return false;
  return Object.entries(node).some(([key, child]) => key !== "type" && key !== "start" && key !== "end" && mayRun(child));
}

/** Each top-level `const` built by a call or with a spread, wrapped so the bundler may drop it whole when nobody reads it. */
export function markSchemasPure(code: string, root: unknown): string | null {
  const ranges: Array<[number, number]> = [];
  for (const statement of (root as AstNode & { body: AstNode[] }).body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration as AstNode | null : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const { init } of declaration.declarations as Array<{ init: AstNode | null }>) {
      if (init !== null && mayRun(init)) ranges.push([init.start, init.end]);
    }
  }
  if (ranges.length === 0) return null;
  let out = "";
  let at = 0;
  for (const [from, to] of ranges) {
    // A call of its own around the whole initialiser: the mark covers what stands inside the arguments too
    // (`z.object({ ...base.shape, at: isoTimestamp() })`), which a mark on the outer call alone would not.
    out += `${code.slice(at, from)}/* @__PURE__ */ (() => (${code.slice(from, to)}))()`;
    at = to;
  }
  return out + code.slice(at);
}

/** What of the emitted files still carries Zod or the registry, one line a file. */
export function zodLeftovers(bundle: Record<string, OutputFile>): string[] {
  const found: string[] = [];
  for (const [file, output] of Object.entries(bundle)) {
    const modules = Object.entries(output.modules ?? {})
      .filter(([id, { renderedLength }]) => ZOD_MODULE.test(id) && renderedLength > 0);
    const text = output.type === "chunk" ? output.code ?? ""
      : TEXT_ASSET.test(file) && output.source !== undefined ? Buffer.from(output.source).toString("utf8") : "";
    const word = FORBIDDEN.exec(text)?.[0];
    if (modules.length > 0) {
      const users = Object.entries(bundle).filter(([, other]) => other.imports?.includes(file)).map(([name]) => name);
      found.push(`${file}: ${modules.length} modules of zod${users.length > 0 ? `, used by ${users.join(", ")}` : ""}`);
    }
    else if (word !== undefined) found.push(`${file}: "${word}"`);
  }
  return found;
}

export function stripWorkboardZod() {
  return [
    {
      name: "hub:lean-route-schemas",
      apply: "build" as const,
      enforce: "pre" as const,
      resolveId(source: string, importer: string | undefined) {
        if (importer === undefined) return null;
        if (source === "./operations.ts" && SDK_INDEX.test(importer)) return LEAN_ROUTE_SCHEMAS;
        if (source === "./routes.ts" && SDK_RUNTIME.test(importer)) return LEAN_ROUTE_SCHEMAS;
        return null;
      },
      load(id: string) {
        return id === LEAN_ROUTE_DATA ? `export const leanRouteData = ${JSON.stringify(leanRouteData)};` : null;
      },
    },
    {
      name: "hub:pure-schemas",
      apply: "build" as const,
      transform(this: { parse(code: string): unknown }, code: string, id: string) {
        if (!SCHEMA_MODULE.test(id)) return null;
        const marked = markSchemasPure(code, this.parse(code));
        return marked === null ? null : { code: marked, map: null };
      },
      generateBundle(this: { error(message: string): never }, _options: unknown, bundle: unknown) {
        const left = zodLeftovers(bundle as Record<string, OutputFile>);
        if (left.length > 0) {
          this.error(`Workboard's production bundle must carry no Zod (packages/ui/vite/stripWorkboardZod.ts):\n  ${left.join("\n  ")}\n`
            + "A screen reads a schema of packages/contracts at run time: check its fields by hand instead.");
        }
      },
    },
  ];
}
