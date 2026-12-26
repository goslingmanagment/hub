/**
 * `node --import tsx/esm packages/look/generate.ts`: writes Hub's CSS of the token values from
 * packages/look/src/tokens.ts. With `--check` it writes nothing and fails when a file
 * differs from what it would write (a value edited by hand in the CSS, or a value
 * changed without regenerating): CI runs that beside other checks of the same tree.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { renderThemeCss, renderUiTokensCss } from "./src/css.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const GENERATED = {
  "packages/ui/src/styles/tokens.css": renderUiTokensCss,
  "packages/ui/src/styles/theme.css": renderThemeCss,
};

const check = process.argv.includes("--check");
for (const [path, render] of Object.entries(GENERATED)) {
  const target = join(root, path);
  const css = render();
  if (!check) {
    writeFileSync(target, css);
    console.log(`look: wrote ${relative(root, target)}`);
    continue;
  }
  const committed = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (committed === css) continue;
  const lines = committed.split("\n");
  const line = css.split("\n").findIndex((text, index) => text !== lines[index]);
  console.error(`${path}:${Math.max(0, line) + 1}: stale: run \`node --import tsx/esm packages/look/generate.ts\` and commit what it wrote.`);
  process.exitCode = 1;
}
