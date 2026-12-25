/**
 * `node --import tsx/esm packages/look/generate.ts`: writes Hub's CSS of the token values from
 * packages/look/src/tokens.ts. CI runs it and fails when a file in the commit
 * differs from what it writes (a value edited by hand in the CSS, or a value
 * changed without regenerating).
 */
import { writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { renderConsoleTokensCss, renderThemeCss, renderUiTokensCss } from "./src/css.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const GENERATED = {
  "packages/ui/src/styles/tokens.css": renderUiTokensCss,
  "packages/ui/src/styles/theme.css": renderThemeCss,
  "packages/ui/src/styles/console-tokens.css": renderConsoleTokensCss,
};

for (const [path, render] of Object.entries(GENERATED)) {
  const target = join(root, path);
  writeFileSync(target, render());
  console.log(`look: wrote ${relative(root, target)}`);
}
