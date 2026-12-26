import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { wbRuleHashes } from "./wb-rule-hashes.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(rootDir, "..");
const execFileAsync = promisify(execFile);

const workspaceAliases = {
  "@agency_hub_core/contracts": path.join(workspaceRoot, "packages/contracts/src/index.ts"),
  "@agency_hub_core/db": path.join(workspaceRoot, "packages/db/src/index.ts"),
  "@agency_hub_core/fansly": path.join(workspaceRoot, "packages/fansly/src/index.ts"),
  "@agency_hub_core/platform-core": path.join(workspaceRoot, "packages/platform-core/src/index.ts"),
  "@agency_hub_core/shared": path.join(workspaceRoot, "packages/shared/src/index.ts"),
  "@agency_hub_core/look": path.join(workspaceRoot, "packages/look/src/index.ts"),
};

const runtimeExternal = [
  "@fastify/cookie",
  "@fastify/rate-limit",
  "@fastify/static",
  "@fastify/swagger",
  "@fastify/swagger-ui",
  "argon2",
  "commander",
  "dotenv",
  "fastify",
  "fastify-type-provider-zod",
  "pg",
  "pg-boss",
  "pino",
  // Native libvips binding (AI media describer); the prebuilt
  // @img/sharp-<platform> package resolves from node_modules at run time.
  "sharp",
  "socks",
  // GramJS (the FANSLY BLOCKLIST reader): CommonJS with its own dependency
  // tree, imported lazily; resolved from node_modules at run time.
  "telegram",
  "undici",
  "zod",
];
const bundledPackageOptions = { external: [] };
const nodeBundledPackageOptions = {
  ...bundledPackageOptions,
  banner: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
};

async function cleanDist(relativePath) {
  await rm(path.join(workspaceRoot, relativePath), {
    force: true,
    recursive: true,
  });
}

async function buildPackage(packageDir, entryPoints, options = {}) {
  await build({
    absWorkingDir: workspaceRoot,
    alias: workspaceAliases,
    ...(options.banner ? { banner: { js: options.banner } } : {}),
    bundle: true,
    define: Object.fromEntries(Object.entries(options.define ?? {}).map(([name, value]) => [name, JSON.stringify(value)])),
    entryNames: "[name]",
    entryPoints: Object.values(entryPoints).map((entryPoint) => path.join(workspaceRoot, entryPoint)),
    external: options.external ?? runtimeExternal,
    format: "esm",
    logLevel: "info",
    outdir: path.join(workspaceRoot, packageDir),
    platform: options.platform ?? "node",
    ...(options.splitting ? { splitting: true, chunkNames: "chunks/[name]-[hash]" } : {}),
    target: options.target ?? "node22",
  });
}

async function verifyContractsFresh() {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "--import",
      "tsx/esm",
      path.join(workspaceRoot, "packages/contracts/src/generate.ts"),
      "--check",
    ], {
      cwd: workspaceRoot,
    });

    if (stdout.trim()) {
      process.stdout.write(stdout);
    }
    if (stderr.trim()) {
      process.stderr.write(stderr);
    }
  } catch (error) {
    if (error && typeof error === "object") {
      if ("stdout" in error && typeof error.stdout === "string" && error.stdout.trim()) {
        process.stdout.write(error.stdout);
      }
      if ("stderr" in error && typeof error.stderr === "string" && error.stderr.trim()) {
        process.stderr.write(error.stderr);
      }
    }
    throw error;
  }
}

async function buildBundles() {
  await Promise.all([
    cleanDist("apps/runtime/dist"),
    cleanDist("packages/db/dist"),
    cleanDist("packages/shared/dist"),
  ]);

  await Promise.all([
    // Dashboard consumes this source directly; bundling it here also rejects any
    // accidental dependency on Node built-ins in the browser entry point.
    buildPackage("packages/shared/dist", {
      browser: "packages/shared/src/browser.ts",
    }, {
      ...bundledPackageOptions,
      platform: "browser",
      target: "es2022",
    }),

    buildPackage("packages/db/dist", {
      index: "packages/db/src/index.ts",
      migrate: "packages/db/src/migrate.ts",
    }, nodeBundledPackageOptions),

    // Production runs only `startup.js <role>` and `cli.js`; `src/api.ts` and
    // `src/worker.ts` are local dev entry points (`pnpm api`, `pnpm worker`).
    // Split into shared chunks (`dist/chunks/`): startup.ts imports a role's
    // module only when it starts that role, so each role loads only its graph.
    wbRuleHashes().then((hashes) => buildPackage("apps/runtime/dist", {
      cli: "apps/runtime/src/cli.ts",
      startup: "apps/runtime/src/startup.ts",
    }, {
      splitting: true,
      define: {
        // Which formula each kind of Workboard row is computed by (apps/runtime/src/workboard/rule-hashes.ts).
        WB_RULE_HASHES: Object.fromEntries(Object.entries(hashes).map(([kind, { hash }]) => [kind, hash])),
      },
    })),
  ]);
}

// Side by side: the check boots the API from the sources and reads no bundle.
// Stale contracts fail the command, whatever was bundled meanwhile.
await Promise.all([verifyContractsFresh(), buildBundles()]);
