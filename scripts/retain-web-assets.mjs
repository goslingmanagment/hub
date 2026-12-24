#!/usr/bin/env node
// Keeps the hashed files of replaced Hub and Workboard builds in the image about to be deployed, for a week after each was
// replaced. An open tab, and the extension's frame pages the browser may show from its cache
// (`/workboard/frame/*`, apps/runtime/src/api/server.ts), still name the chunks of the build they came from.
//
// Runs inside `docker build` (scripts/deploy-production.sh, retain_web_assets), on every build mode:
//   node retain-web-assets.mjs <running apps> <candidate apps> <now, epoch seconds>
//
// `retained-assets.json` beside dist says when each kept file left the current build; a file of the running image that
// is not in its list was current until now. Nothing of the candidate's own build is changed.
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const RETAIN_SECONDS = 7 * 24 * 60 * 60;
const RECORD = "retained-assets.json";

export function retainWebAssets(running, candidate, now) {
  const from = join(running, "dist/assets");
  const to = join(candidate, "dist/assets");
  const kept = { files: 0, bytes: 0, expired: 0 };
  const record = existsSync(join(running, RECORD)) ? JSON.parse(readFileSync(join(running, RECORD), "utf8")) : {};
  const next = {};
  for (const file of existsSync(from) ? readdirSync(from).sort() : []) {
    if (existsSync(join(to, file))) continue;
    const replacedAt = record[file] ?? now;
    if (now - replacedAt > RETAIN_SECONDS) {
      kept.expired += 1;
      continue;
    }
    copyFileSync(join(from, file), join(to, file));
    next[file] = replacedAt;
    kept.files += 1;
    kept.bytes += statSync(join(to, file)).size;
  }
  writeFileSync(join(candidate, RECORD), `${JSON.stringify(next)}\n`);
  return kept;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [running, candidate, now] = process.argv.slice(2);
  if (!running || !candidate || !/^\d+$/.test(now ?? "")) {
    console.error("Usage: retain-web-assets.mjs <running apps> <candidate apps> <epoch seconds>");
    process.exit(1);
  }
  // The two SPAs have separate asset namespaces, even when a chunk has the same name.
  for (const app of ["workboard", "dashboard"]) {
    const { files, bytes, expired } = retainWebAssets(join(running, app), join(candidate, app), Number(now));
    console.log(`retained ${files} ${app} asset files of replaced builds (${(bytes / 1_048_576).toFixed(1)} MB), dropped ${expired} older than a week`);
  }
}
