#!/usr/bin/env node
// CI's part "typecheck" (.github/workflows/ci.yml): the types, and every other check that only reads the tree, beside
// each other on the runner's 4 vCPUs. `node scripts/ci-types-part.mjs` runs the same here. A new check of this kind is
// a line in the list; it must write nothing into the tree, the others are reading it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sideBySide } from "./side-by-side.mjs";
import { typeChecks } from "./type-programs.mjs";

const node = (name, ...args) => ({ name, command: process.execPath, args });
const vendor = mkdtempSync(path.join(tmpdir(), "ci-vendor-"));

const passed = await sideBySide([
  ...typeChecks(),
  // The clients' copies (chat-extension's kernel SDK, the look, the hotkeys) are compiled by these scripts with
  // declarations on. The type check emits nothing, so a declaration error (TS7056) or a shared module the SDK staging
  // list lacks shows up only here. The output is thrown away; --allow-dirty only stamps its manifest.
  node("client vendor compiles: SDK", "scripts/vendor-sdk.mjs", path.join(vendor, "kernel-sdk"), "--allow-dirty"),
  node("client vendor compiles: look", "scripts/vendor-look.mjs", path.join(vendor, "look"), "--allow-dirty"),
  node("client vendor compiles: hotkeys", "scripts/vendor-hotkeys.mjs", path.join(vendor, "hotkeys"), "--allow-dirty"),
  // routes.ts freshness: editing routes.ts without `pnpm contracts:generate` leaves the committed artifacts stale. The
  // non-mutating check boots the API server with a stub config (no DB) and verifies contract-hash (the sha256 of the
  // whole OpenAPI document) and packages/sdk (including rejecting unexpected extra files under packages/sdk).
  node("contracts are regenerated (pnpm contracts:generate)", "--import", "tsx/esm", "packages/contracts/src/generate.ts", "--check"),
  // The token values have one source (packages/look/src/tokens.ts); the CSS both apps read is written from it. A value
  // edited by hand in the CSS, or changed without regenerating, fails here.
  node("look tokens are regenerated (packages/look/generate.ts)", "--import", "tsx/esm", "packages/look/generate.ts", "--check"),
  // The db and contracts barrels keep their `export … from` lines sorted by path, so PRs that each add a module do not
  // all append to the same line.
  node("barrels are sorted", "scripts/check-barrel-order.mjs"),
]);
rmSync(vendor, { recursive: true, force: true });
if (!passed) process.exitCode = 1;
