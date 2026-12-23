import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { RETAIN_SECONDS, retainWorkboardAssets } from "../scripts/retain-workboard-assets.mjs";

// The files of a replaced build live a week from the day they were replaced, through every deploy between, then go.

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "retain-assets-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(name: string, files: string[]) {
  const dir = join(root, name);
  mkdirSync(join(dir, "dist/assets"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, "dist/assets", file), `${name}:${file}`);
  return dir;
}
const assets = (dir: string) => readdirSync(join(dir, "dist/assets")).sort();

it("counts the week from the replacement, not from the last deploy", () => {
  const one = build("one", ["same.js", "one.js"]);
  const two = build("two", ["same.js", "two.js"]);
  const three = build("three", ["same.js", "three.js"]);
  const four = build("four", ["same.js", "four.js"]);
  retainWorkboardAssets(one, two, 1_000);
  expect(assets(two)).toEqual(["one.js", "same.js", "two.js"]);
  retainWorkboardAssets(two, three, 1_000 + RETAIN_SECONDS);
  expect(assets(three)).toEqual(["one.js", "same.js", "three.js", "two.js"]);
  expect(retainWorkboardAssets(three, four, 1_001 + RETAIN_SECONDS)).toMatchObject({ files: 2, expired: 1 });
  expect(assets(four)).toEqual(["four.js", "same.js", "three.js", "two.js"]);
});
