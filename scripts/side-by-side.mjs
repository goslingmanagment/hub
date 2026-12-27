#!/usr/bin/env node
// Checks that only read the tree, run beside each other instead of one after another: `node scripts/side-by-side.mjs`
// with `types` or `tree` on a CI runner's 4 vCPUs (.github/workflows/ci.yml), with `types-fast` as `pnpm typecheck`.
// A new check of this kind is a line in its list; it must write nothing into the tree, the others are reading it.
//
// What this must never lose is a failure: every check runs to its own end, its output is held back and printed whole
// under its name (two checks never mix their lines), and the exit code is 1 when any of them exited with anything but
// 0, was killed (a compiler out of memory dies by a signal, with no exit code) or could not be started.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const node = (name, ...args) => ({ name, args });
const vendor = mkdtempSync(path.join(tmpdir(), "ci-vendor-"));

// The types of the repository are four programs, checked by two compilers. TypeScript 6 is the gate: CI and
// `pnpm build:production`. TypeScript 7, the native one, is the quick answer on a laptop: 4 s instead of 50. It is not
// the gate because it passes some errors 6 reports (27.12: a property missing from one member of a union narrowed by
// `.filter((row) => row !== null)`). It lives in packages/typecheck, so that `tsc` and the API that typescript-eslint
// and scripts/vendor-*.mjs import stay 6.
const PROGRAMS = {
  backend: "tsconfig.json",
  workboard: "apps/workboard/tsconfig.json",
  demo: "packages/demo/tsconfig.json",
  dashboard: "apps/dashboard/tsconfig.json",
};
const TS7 = "packages/typecheck/node_modules/typescript/bin/tsc";
const types = (...compiler) => Object.entries(PROGRAMS).map(([name, project]) => node(`types: ${name}`, ...compiler, "--noEmit", "-p", project));

const GROUPS = {
  // Side by side they hold ~9 GiB, more than a laptop has to spare: there `pnpm typecheck:ts6` runs them one after
  // another. The backend's alone holds 4.2 GiB, over what Node gives itself on a runner.
  types: types("--max-old-space-size=8192", "node_modules/typescript/bin/tsc"),
  // Two checkers a program: 3.7 GiB for all four, less than 6 holds for one. Four checkers save half a second for 1 GiB.
  "types-fast": types(TS7, "--checkers", "2", "--pretty", String(process.stdout.isTTY === true)),
  tree: [
    // The clients' copies (chat-extension's kernel SDK, the look, the hotkeys) are compiled by these scripts with
    // declarations on. The type check emits nothing, so a declaration error (TS7056) or a shared module the SDK
    // staging list lacks shows up only here. The output is thrown away; --allow-dirty only stamps its manifest.
    node("client vendor compiles: SDK", "scripts/vendor-sdk.mjs", path.join(vendor, "kernel-sdk"), "--allow-dirty"),
    node("client vendor compiles: look", "scripts/vendor-look.mjs", path.join(vendor, "look"), "--allow-dirty"),
    node("client vendor compiles: hotkeys", "scripts/vendor-hotkeys.mjs", path.join(vendor, "hotkeys"), "--allow-dirty"),
    // routes.ts freshness: editing routes.ts without `pnpm contracts:generate` leaves the committed artifacts stale.
    // The non-mutating check boots the API server with a stub config (no DB) and verifies contract-hash (the sha256 of
    // the whole OpenAPI document) and packages/sdk (including rejecting unexpected extra files under packages/sdk).
    node("contracts are regenerated (pnpm contracts:generate)", "--import", "tsx/esm", "packages/contracts/src/generate.ts", "--check"),
    // The token values have one source (packages/look/src/tokens.ts); the CSS both apps read is written from it. A
    // value edited by hand in the CSS, or changed without regenerating, fails here.
    node("look tokens are regenerated (packages/look/generate.ts)", "--import", "tsx/esm", "packages/look/generate.ts", "--check"),
    // The db and contracts barrels keep their `export … from` lines sorted by path, so PRs that each add a module do
    // not all append to the same line.
    node("barrels are sorted", "scripts/check-barrel-order.mjs"),
  ],
};

/** One check: its output in the order it was written, and how it ended (null: well). */
function run({ args }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const output = [];
    const end = (failure) => resolve({ failure, output: Buffer.concat(output), seconds: (performance.now() - startedAt) / 1000 });
    const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("error", (error) => end(error.message));
    child.on("close", (code, signal) => end(code === 0 ? null : signal ? `killed by ${signal}` : `exit ${code}`));
  });
}

const checks = GROUPS[process.argv[2]];
if (!checks) throw new Error(`which checks? ${Object.keys(GROUPS).join(" or ")}`);
if (process.argv[2] === "types-fast" && !existsSync(path.join(root, TS7))) throw new Error("TypeScript 7 is not installed here yet: run `pnpm install`");

const inActions = process.env.GITHUB_ACTIONS === "true";
const failed = [];
await Promise.all(checks.map(async (check) => {
  const { failure, output, seconds } = await run(check);
  if (failure) failed.push(check.name);
  const title = `${failure ? "FAILED" : "ok"}  ${check.name}  ${seconds.toFixed(1)} s${failure ? `  (${failure})` : ""}`;
  // A failed check stays unfolded in the job's log.
  const fold = inActions && !failure && output.length > 0;
  process.stdout.write(fold ? `::group::${title}\n` : `${title}\n`);
  process.stdout.write(output);
  if (output.length > 0 && output.at(-1) !== 10) process.stdout.write("\n");
  if (fold) process.stdout.write("::endgroup::\n");
}));
rmSync(vendor, { recursive: true, force: true });
if (failed.length > 0) {
  console.error(`${inActions ? "::error::" : ""}Failed: ${failed.join(", ")}`);
  process.exitCode = 1;
}
