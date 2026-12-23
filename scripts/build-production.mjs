import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { wbRuleHashes } from "./wb-rule-hashes.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(rootDir, "..");
const execFileAsync = promisify(execFile);
const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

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
  const args = [
    ...Object.values(entryPoints).map((entryPoint) => path.join(workspaceRoot, entryPoint)),
    "--bundle",
    "--entry-names=[name]",
    "--format=esm",
    "--log-level=info",
    `--outdir=${path.join(workspaceRoot, packageDir)}`,
    `--platform=${options.platform ?? "node"}`,
    `--target=${options.target ?? "node22"}`,
  ];

  for (const [name, target] of Object.entries(workspaceAliases)) {
    args.push(`--alias:${name}=${target}`);
  }

  for (const externalPackage of options.external ?? runtimeExternal) {
    args.push(`--external:${externalPackage}`);
  }
  if (options.banner) {
    args.push(`--banner:js=${options.banner}`);
  }
  for (const [name, value] of Object.entries(options.define ?? {})) {
    args.push(`--define:${name}=${JSON.stringify(value)}`);
  }
  if (options.splitting) {
    args.push("--splitting", "--chunk-names=chunks/[name]-[hash]");
  }

  const { stdout, stderr } = await execFileAsync(pnpmBin, [
    "exec",
    "esbuild",
    ...args,
  ], {
    cwd: workspaceRoot,
  });

  if (stdout.trim()) {
    process.stdout.write(stdout);
  }
  if (stderr.trim()) {
    process.stderr.write(stderr);
  }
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

await verifyContractsFresh();

await Promise.all([
  cleanDist("apps/runtime/dist"),
  cleanDist("packages/db/dist"),
  cleanDist("packages/shared/dist"),
]);

// Dashboard consumes this source directly; bundling it here also rejects any
// accidental dependency on Node built-ins in the browser entry point.
await buildPackage("packages/shared/dist", {
  browser: "packages/shared/src/browser.ts",
}, {
  ...bundledPackageOptions,
  platform: "browser",
  target: "es2022",
});

await buildPackage("packages/db/dist", {
  index: "packages/db/src/index.ts",
  migrate: "packages/db/src/migrate.ts",
}, nodeBundledPackageOptions);

// Production runs only `startup.js <role>` and `cli.js`; `src/api.ts` and
// `src/worker.ts` are local dev entry points (`pnpm api`, `pnpm worker`).
// Split into shared chunks (`dist/chunks/`): startup.ts imports a role's
// module only when it starts that role, so each role loads only its graph.
await buildPackage("apps/runtime/dist", {
  cli: "apps/runtime/src/cli.ts",
  startup: "apps/runtime/src/startup.ts",
}, {
  splitting: true,
  define: {
    // Which formula each kind of Workboard row is computed by (apps/runtime/src/workboard/rule-hashes.ts).
    WB_RULE_HASHES: Object.fromEntries(Object.entries(await wbRuleHashes()).map(([kind, { hash }]) => [kind, hash])),
  },
});
