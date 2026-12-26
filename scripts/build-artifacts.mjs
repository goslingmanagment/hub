#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

// Everything the image carries that is made from the sources (`pnpm build:artifacts`): the server's bundles, the console with
// the hub CLI among its files, and Workboard. No build reads what another writes, so the three go at once: one after another
// they took 36-40 s of the CI's image build, and a deploy waits for them too. What a build says is printed whole when it ends,
// under its name; the first that fails stops the others and fails the command, its words printed last.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = (cwd, ...args) => ({ cwd: path.join(root, cwd), args });
const vite = (app) => node(app, path.join(root, app, "node_modules/vite/bin/vite.js"), "build");

const BUILDS = {
  server: [node(".", "scripts/build-production.mjs")],
  // The hub CLI goes into the console's dist after Vite, which empties it.
  dashboard: [vite("apps/dashboard"), node(".", "scripts/build-hub-cli.mjs")],
  workboard: [vite("apps/workboard")],
};

const running = new Set();
let failed;

/** One command of a build: its output, once it has ended well. */
function run({ cwd, args }, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      running.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`${path.relative(root, args[0])} ${signal ? `was stopped by ${signal}` : `exited with ${code}`}`));
    });
  });
}

function stopAll() {
  for (const child of running) child.kill("SIGTERM");
}

// A deploy that gives up kills this command alone: its builds go with it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    stopAll();
    process.exit(1);
  });
}

await Promise.all(Object.entries(BUILDS).map(async ([name, commands]) => {
  const started = performance.now();
  const output = [];
  try {
    for (const command of commands) {
      if (failed) return;
      await run(command, output);
    }
    if (failed) return;
    process.stdout.write(`== ${name}: built in ${((performance.now() - started) / 1000).toFixed(1)}s\n${Buffer.concat(output)}`);
  } catch (error) {
    // The others end by the signal of the first failure: only that one is told of.
    if (failed) return;
    failed = { name, error, output };
    stopAll();
  }
}));

if (failed) {
  process.stderr.write(`${Buffer.concat(failed.output)}\nbuild-artifacts: the ${failed.name} build failed: ${failed.error.message}\n`);
  process.exitCode = 1;
}
