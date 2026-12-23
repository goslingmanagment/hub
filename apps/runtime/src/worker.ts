import { pathToFileURL } from "node:url";

import { createAppContext } from "./bootstrap.ts";
import { runWorkerRuntime } from "./worker-runtime.ts";
import { startReportDeadlines } from "./workboard/deadlines.ts";
import { startWorkboard } from "./workboard/start.ts";

// Development only. No scheduler runs there (its crons would ask the platforms), so Workboard's rows are computed here and
// the shift reports' clock goes here.
export async function main() {
  await runWorkerRuntime();
  const app = await createAppContext({ processRole: "worker" });
  startReportDeadlines(app);
  await startWorkboard(app, {
    onFatal: (error) => {
      app.logger.error({ err: error }, "Workboard's projector does not get through");
      process.exit(1);
    },
  });
}

const isMainModule = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isMainModule) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
