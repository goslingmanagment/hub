import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Checks that do not read each other's output, run beside each other instead of one after another. What this must never
// lose is a failure: every check runs to its own end, its output is held back and printed whole under its name (two
// checks never mix their lines), and the answer is false when any of them exited with anything but 0, was killed (a
// compiler out of memory dies by a signal, with no exit code) or could not be started.

const root = fileURLToPath(new URL("..", import.meta.url));

/** One `{ name, command, args }`: its output in the order it was written, and how it ended (null: well). */
function run({ command, args }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const output = [];
    const end = (failure) => resolve({ failure, output: Buffer.concat(output), seconds: (performance.now() - startedAt) / 1000 });
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("error", (error) => end(error.message));
    child.on("close", (code, signal) => end(code === 0 ? null : signal ? `killed by ${signal}` : `exit ${code}`));
  });
}

/** Runs the checks all at once; true when every one passed. */
export async function sideBySide(checks) {
  if (checks.length === 0) throw new Error("no checks to run");
  const inActions = process.env.GITHUB_ACTIONS === "true";
  const failed = [];
  await Promise.all(checks.map(async (check) => {
    const { failure, output, seconds } = await run(check);
    if (failure) failed.push(check.name);
    const title = `${failure ? "FAILED" : "ok"}  ${check.name}  ${seconds.toFixed(1)} s${failure ? `  (${failure})` : ""}`;
    // A failed check stays unfolded in the job's log.
    const fold = inActions && !failure && output.length > 0;
    process.stdout.write(fold ? `::group::${title}\n` : `${title}\n`);
    process.stdout.write(output);
    if (output.length > 0 && output.at(-1) !== 10) process.stdout.write("\n");
    if (fold) process.stdout.write("::endgroup::\n");
  }));
  if (failed.length > 0) console.error(`${inActions ? "::error::" : ""}Failed: ${failed.join(", ")}`);
  return failed.length === 0;
}
