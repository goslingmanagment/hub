#!/usr/bin/env node
// `pnpm typecheck`: the types of the whole repository (scripts/type-programs.mjs). Every program runs to its end and
// shows its own errors; one with errors turns the whole command red.
//
// Usage: pnpm typecheck [--ts6] [backend|workboard|dashboard|demo …]   (all four by default)
import { sideBySide } from "./side-by-side.mjs";
import { typeChecks } from "./type-programs.mjs";

const args = process.argv.slice(2);
const checks = typeChecks({ ts6: args.includes("--ts6"), names: args.filter((arg) => arg !== "--ts6"), pretty: process.stdout.isTTY === true });
if (!await sideBySide(checks)) process.exitCode = 1;
