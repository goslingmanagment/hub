import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

// The files nginx gives out: a replaced build's live a week from the day it was replaced, one that is there is never
// written again, and nothing of the running build is ever removed. `docker` here copies a directory named as the image.

let root: string;
let disk: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "publish-assets-"));
  disk = join(root, "static/workboard");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/docker"), `#!/bin/sh
case "$1" in
  create) echo "$2" ;;
  cp) cp -R "${root}/images/\${2%%:*}/." "$3" ;;
esac
`);
  chmodSync(join(root, "bin/docker"), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function publish(image: string, files: readonly string[], page = true) {
  const dir = join(root, "images", image);
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, "assets", file), `${image}:${file}`);
  if (page) writeFileSync(join(dir, "restarting.html"), image);
  execFileSync("bash", ["scripts/publish-workboard-assets.sh", image, disk], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` }, stdio: "pipe" });
}
const files = () => readdirSync(join(disk, "assets")).sort();
const age = (file: string, days: number) => {
  const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  utimesSync(join(disk, "assets", file), at, at);
};

it("keeps a replaced build for a week from its replacement, and the running one whatever its age", () => {
  publish("one", ["same.js", "one.js"]);
  age("same.js", 30);
  age("one.js", 30);
  publish("two", ["same.js", "two.js"]);
  // Thirty days on the disk, replaced a moment ago.
  expect(files()).toEqual(["one.js", "same.js", "two.js"]);
  expect(readFileSync(join(disk, "assets/same.js"), "utf8")).toBe("one:same.js");
  age("same.js", 30);
  age("one.js", 6);
  publish("three", ["same.js", "three.js"]);
  expect(files()).toEqual(["one.js", "same.js", "three.js", "two.js"]);
  age("one.js", 9);
  publish("three", ["same.js", "three.js"]);
  expect(files()).toEqual(["same.js", "three.js", "two.js"]);
  expect(readFileSync(join(disk, "restarting.html"), "utf8")).toBe("three");
  expect(readdirSync(disk).filter((name) => name.startsWith(".new"))).toEqual([]);
});

it("changes nothing when the image has no page or no files", () => {
  publish("one", ["one.js"]);
  expect(() => publish("bare", ["bare.js"], false)).toThrow();
  expect(() => publish("empty", [])).toThrow();
  expect(files()).toEqual(["one.js"]);
  expect(readFileSync(join(disk, "current.txt"), "utf8")).toBe("one.js\n");
  expect(existsSync(join(disk, "assets/bare.js"))).toBe(false);
});
