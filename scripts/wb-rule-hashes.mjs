import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import ts from "typescript";

// What each kind of row is computed by: a hash of kinds/<kind>.ts with everything it calls. The scheduler compares it
// with the one the rows were computed by (`wb_kinds.rule_hash`) and computes the kind anew when they differ. `day` is the
// sales of a day (workboard/days.ts), `review` the ready reviews of closed shifts (services/shift-review-ready.ts): they have
// tables of their own, and one function each that computes them. `wire` is how a stored row is cut for its reader
// (workboard/wire.ts: whether they see it, and every kind's `forViewer`): the row stays as it was, and its revision with it, so
// no change tells of it whoever keeps rows cut the old way (`cut` of an answer).
//
// Unused exports are left out (`sideEffects: false`): otherwise one import from @agency_hub_core/db would bring the whole
// package, and any edit in it would recompute every row. Comments, paths and the names of local variables do not count.
// A package from npm counts by its version.

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kindsDir = path.join(workspaceRoot, "apps/runtime/src/workboard/kinds");

const ourCode = {
  name: "our-code",
  setup({ onResolve }) {
    onResolve({ filter: /^@agency_hub_core\// }, ({ path: name }) => {
      const entry = path.join(workspaceRoot, "packages", name.split("/")[1], "src/index.ts");
      return existsSync(entry) ? { path: entry, sideEffects: false } : null;
    });
    onResolve({ filter: /^\./ }, ({ path: name, resolveDir, kind }) => {
      if (kind === "entry-point") return null;
      const file = path.resolve(resolveDir, name);
      // packages/look names its sources by what they are compiled to.
      return { path: existsSync(file) ? file : file.replace(/\.js$/, ".ts"), sideEffects: false };
    });
    onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => (kind === "entry-point" ? null : { path: name, external: true }));
  },
};

/** The kinds no tab keeps the rows of: how these are cut is nothing to a kept copy (`WB_ASKED_KINDS`). */
async function askedKinds() {
  const [, list] = /WB_ASKED_KINDS = \[([^\]]*)\]/.exec(await readFile(path.join(workspaceRoot, "packages/shared/src/wb/types.ts"), "utf8")) ?? [];
  const kinds = [...(list ?? "").matchAll(/"(\w+)"/g)].map(([, kind]) => kind);
  if (kinds.length === 0) throw new Error("WB_ASKED_KINDS was looked for in packages/shared/src/wb/types.ts");
  return new Set(kinds);
}

/** Of a kind's file its `forViewer` alone, with whatever that calls: what computes the row does not count. */
const cutAlone = {
  name: "cut-alone",
  async setup({ onLoad }) {
    const asked = await askedKinds();
    onLoad({ filter: /\/workboard\/kinds\/\w+\.ts$/ }, async ({ path: file }) => {
      let text = await readFile(file, "utf8");
      const isCut = (member) => member.name?.getText() === "forViewer";
      const cuts = [];
      const look = (node) => (ts.isObjectLiteralExpression(node) && node.properties.some(isCut) ? cuts.push(node) : ts.forEachChild(node, look));
      look(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
      if (cuts.length !== 1) throw new Error(`${file}: one kind with its forViewer was looked for`);
      const [kind] = cuts;
      const cut = asked.has(path.basename(file, ".ts")) ? "" : kind.properties.find(isCut).getText();
      text = `${text.slice(0, kind.getStart())}{ ${cut} }${text.slice(kind.getEnd())}`;
      return { contents: text, loader: "ts" };
    });
    // Of the contracts their constants alone: a schema says what an answer may be, and cuts nothing.
    onLoad({ filter: /\/packages\/contracts\/src\/[\w-]+\.ts$/ }, async ({ path: file }) => {
      let text = await readFile(file, "utf8");
      const calls = (node) => ts.isCallExpression(node) || ts.forEachChild(node, calls) === true;
      const made = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true).statements.filter(ts.isVariableStatement)
        .flatMap((statement) => [...statement.declarationList.declarations]).filter(({ initializer }) => initializer !== undefined && calls(initializer));
      for (const { initializer } of made.reverse()) text = `${text.slice(0, initializer.getStart())}null${text.slice(initializer.getEnd())}`;
      return { contents: text, loader: "ts" };
    });
  },
};

/** The version the runtime installs, by the nearest package that depends on it. */
async function versionOf(name) {
  const packageName = name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0];
  for (const base of ["apps/runtime", "packages/db", "packages/shared", "packages/fansly", "."]) {
    const file = path.join(workspaceRoot, base, "node_modules", packageName, "package.json");
    if (existsSync(file)) return `${packageName}@${JSON.parse(await readFile(file, "utf8")).version}`;
  }
  throw new Error(`${packageName} is imported by a kind of row and is not installed`);
}

/** The hash of each entry's bundle, by the entry's name: `{ name: file, or [file, its one export] }`. */
async function ruleHashes(entries, { plugins = [ourCode], minifyIdentifiers = true } = {}) {
  const exportsOf = {
    name: "exports-of",
    setup({ onResolve, onLoad }) {
      onResolve({ filter: /^export-of:/ }, ({ path: name }) => ({ path: name.slice("export-of:".length), namespace: "export-of" }));
      onLoad({ filter: /.*/, namespace: "export-of" }, ({ path: name }) => {
        const [file, exported] = entries[name];
        return { contents: `export { ${exported} } from ${JSON.stringify(`./${path.basename(file)}`)};`, resolveDir: path.dirname(file) };
      });
    },
  };
  const { outputFiles, metafile } = await build({
    absWorkingDir: workspaceRoot,
    // One build of all of them reads and parses a file once, and links every entry's bundle by itself (no splitting): the
    // bytes are those of a build of its own.
    entryPoints: Object.entries(entries).map(([name, entry]) => ({ in: typeof entry === "string" ? entry : `export-of:${name}`, out: name })),
    outdir: "wb-rules",
    bundle: true,
    format: "esm",
    logLevel: "error",
    metafile: true,
    minifyIdentifiers,
    minifySyntax: true,
    minifyWhitespace: true,
    platform: "node",
    plugins: [exportsOf, ...plugins],
    target: "node22",
    write: false,
  });
  return Object.fromEntries(await Promise.all(Object.keys(entries).map(async (name) => {
    const { contents } = outputFiles.find((file) => path.basename(file.path) === `${name}.js`);
    const imported = metafile.outputs[`wb-rules/${name}.js`].imports
      .filter((item) => item.external && !item.path.startsWith("node:"))
      .map((item) => item.path);
    const versions = await Promise.all([...new Set(imported)].sort().map(versionOf));
    return [name, {
      hash: createHash("sha256").update(contents).update(versions.join("\n")).digest("hex").slice(0, 16),
      bytes: contents.length,
    }];
  })));
}

/** `{ kind: { hash, bytes } }`: a kind is its file's name, and `day`, `review` and `wire`. */
export async function wbRuleHashes() {
  const files = (await readdir(kindsDir)).filter((name) => name.endsWith(".ts")).sort();
  const [rules, wire] = await Promise.all([
    ruleHashes({
      ...Object.fromEntries(files.map((name) => [name.slice(0, -".ts".length), path.join(kindsDir, name)])),
      day: [path.join(workspaceRoot, "apps/runtime/src/services/sale-homes.ts"), "refreshSaleHomesForDay"],
      review: [path.join(workspaceRoot, "apps/runtime/src/services/shift-review-ready.ts"), "makeReview"],
    }),
    // By its names as they are written: a short one is given anew whenever anything before it changes, and every kept copy would go.
    ruleHashes({ wire: [path.join(workspaceRoot, "apps/runtime/src/workboard/wire.ts"), "wireOf"] }, { plugins: [cutAlone, ourCode], minifyIdentifiers: false }),
  ]);
  return { ...rules, ...wire };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [kind, { hash, bytes }] of Object.entries(await wbRuleHashes())) console.log(`${kind}\t${hash}\t${bytes} bytes`);
}
