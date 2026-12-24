import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

// What each kind of row is computed by: a hash of kinds/<kind>.ts with everything it calls. The scheduler compares it
// with the one the rows were computed by (`wb_kinds.rule_hash`) and computes the kind anew when they differ. `day` is the
// sales of a day (workboard/days.ts), `review` the ready reviews of closed shifts (services/shift-review-ready.ts): they have
// tables of their own, and one function each that computes them.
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

/** The version the runtime installs, by the nearest package that depends on it. */
async function versionOf(name) {
  const packageName = name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0];
  for (const base of ["apps/runtime", "packages/db", "packages/shared", "packages/fansly", "."]) {
    const file = path.join(workspaceRoot, base, "node_modules", packageName, "package.json");
    if (existsSync(file)) return `${packageName}@${JSON.parse(await readFile(file, "utf8")).version}`;
  }
  throw new Error(`${packageName} is imported by a kind of row and is not installed`);
}

/** A file of the repository, or one export of it. */
async function ruleHash(file, name) {
  const { outputFiles, metafile } = await build({
    absWorkingDir: workspaceRoot,
    ...(name === undefined
      ? { entryPoints: [file] }
      : { stdin: { contents: `export { ${name} } from ${JSON.stringify(`./${path.basename(file)}`)};`, resolveDir: path.dirname(file) } }),
    bundle: true,
    format: "esm",
    logLevel: "error",
    metafile: true,
    minify: true,
    platform: "node",
    plugins: [ourCode],
    target: "node22",
    write: false,
  });
  const imported = Object.values(metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((item) => item.external && !item.path.startsWith("node:"))
    .map((item) => item.path);
  const versions = await Promise.all([...new Set(imported)].sort().map(versionOf));
  return {
    hash: createHash("sha256").update(outputFiles[0].contents).update(versions.join("\n")).digest("hex").slice(0, 16),
    bytes: outputFiles[0].contents.length,
  };
}

/** `{ kind: { hash, bytes } }`: a kind is its file's name, and `day`, and `review`. */
export async function wbRuleHashes() {
  const files = (await readdir(kindsDir)).filter((name) => name.endsWith(".ts")).sort();
  return Object.fromEntries(await Promise.all([
    ...files.map(async (name) => [name.slice(0, -".ts".length), await ruleHash(path.join(kindsDir, name))]),
    ...Object.entries({ day: ["sale-homes.ts", "refreshSaleHomesForDay"], review: ["shift-review-ready.ts", "makeReview"] })
      .map(async ([kind, [file, name]]) => [kind, await ruleHash(path.join(workspaceRoot, "apps/runtime/src/services", file), name)]),
  ]));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [kind, { hash, bytes }] of Object.entries(await wbRuleHashes())) console.log(`${kind}\t${hash}\t${bytes} bytes`);
}
