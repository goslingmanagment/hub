// Copies the report component of Hub into src/report. The copy is not in the
// repository: every build takes a fresh one.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const target = here("../src/report");

rmSync(target, { recursive: true, force: true });
cpSync(here("../../../../packages/ui/src/console/report"), target, { recursive: true });
