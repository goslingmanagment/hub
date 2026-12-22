// Checks every sample report of Doctor against the schema Hub accepts reports by.
// From the root of Hub: node --import tsx/esm tools/connection-doctor/scripts/validate-testdata.mjs
import { readdirSync, readFileSync } from "node:fs";

import { connectivityReportV1Schema } from "../../../packages/contracts/src/routes-connectivity.ts";

const folder = new URL("../testdata/", import.meta.url);
const files = readdirSync(folder).filter((name) => name.endsWith(".json"));
if (files.length === 0) throw new Error("testdata is empty");
for (const name of files) {
  const { success, error } = connectivityReportV1Schema.safeParse(JSON.parse(readFileSync(new URL(name, folder), "utf8")));
  console.log(success ? "ok  " : "FAIL", name);
  if (!success) {
    console.log(error.message);
    process.exitCode = 1;
  }
}
