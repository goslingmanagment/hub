import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

// `packages/contracts/src/generate.ts --check` (`pnpm contracts:check`): the committed SDK and contract hash are those of
// the routes as they are. It boots the API, so it loads the whole server; bundled first, the check takes a third of the
// processor time it takes through tsx, which asks its loader about every import (measured on a CI runner: 12 CPU-seconds).
// Only the sources go into the bundle; npm's packages are resolved from apps/runtime, whose code it is.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = path.join(root, "apps/runtime/node_modules/.cache/check-contracts.mjs");

/** Rejects, with what the check said, when a committed file is stale. */
export async function checkContracts() {
  await build({
    absWorkingDir: root,
    entryPoints: ["packages/contracts/src/generate.ts"],
    outfile: bundle,
    bundle: true,
    format: "esm",
    logLevel: "warning",
    packages: "external",
    platform: "node",
    target: "node22",
    tsconfig: "tsconfig.json",
  });
  try {
    await promisify(execFile)(process.execPath, [bundle, "--check"], { cwd: root });
  } catch (error) {
    throw new Error(`The contracts check failed (${error.signal ?? error.code}).\n${error.stdout ?? ""}${error.stderr ?? ""}`.trim(), { cause: error });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await checkContracts().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
