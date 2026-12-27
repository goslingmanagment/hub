// The types of the whole repository are four programs, each with its own settings: what `pnpm typecheck`
// (scripts/typecheck.mjs) and CI (scripts/ci-types-part.mjs) run, beside each other.
//
// The compiler is TypeScript 7, the native one, installed as `typescript-native`. The package `typescript` stays 6: it
// is the API that typescript-eslint and our scripts import, and the compiler of the clients' vendor (scripts/vendor-*.mjs:
// 7 writes other declaration bytes). `pnpm typecheck:ts6` runs the same programs under it, every week in nightly.yml:
// an error that only 6 sees turns that run red. Both compilers are named by their package, never as `tsc`: the two
// packages fight over node_modules/.bin/tsc.

// The longest first.
const PROGRAMS = {
  backend: "tsconfig.json",
  workboard: "apps/workboard/tsconfig.json",
  dashboard: "apps/dashboard/tsconfig.json",
  demo: "packages/demo/tsconfig.json",
};

// Two checkers a program, not the default four: the programs already share the machine (measured 27.12 on 4 x64 vCPUs,
// all four programs: 17 s with four checkers each, 14 s with two, 16 s with one; 98 s under 6, one after another).
// A fixed number, so that a file meets the same checker, and says the same, on every machine.
const TS7 = ["node_modules/typescript-native/bin/tsc", "--checkers", "2"];
// Under 6 the backend's program alone holds 4.2 GiB: more than Node gives itself on CI's runner.
const TS6 = ["--max-old-space-size=8192", "node_modules/typescript/bin/tsc"];

/** The programs named (all four without a name) as checks for `sideBySide`. */
export function typeChecks({ ts6 = false, names = [], pretty = false } = {}) {
  return (names.length > 0 ? names : Object.keys(PROGRAMS)).map((name) => {
    if (!Object.hasOwn(PROGRAMS, name)) throw new Error(`unknown program "${name}": ${Object.keys(PROGRAMS).join(", ")}`);
    return {
      name: `types: ${name}${ts6 ? " (TypeScript 6)" : ""}`,
      command: process.execPath,
      args: [...(ts6 ? TS6 : TS7), "--noEmit", "--pretty", String(pretty), "-p", PROGRAMS[name]],
    };
  });
}
