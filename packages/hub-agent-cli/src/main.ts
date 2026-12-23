import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import { KernelApiError, createClient, type KernelClient } from "@kernel/sdk";

import {
  HUB_COMMANDS,
  HubCompositeResult,
  HubNotedResult,
  HubUsageError,
  boundedMessage,
  findHubCommand,
  type HubCommand,
  type HubOptionValues,
  type HubRunDeps,
} from "./commands.ts";
import { hubCheckedClient, hubOptionHelp } from "./contract.ts";
import {
  HUB_CREDENTIALS_PATH,
  HUB_DEFAULT_BASE_URL,
  HUB_OWNER_DESK_PATH,
  HubCredentialsError,
  resolveHubCredentials,
} from "./credentials.ts";
import { HUB_OWNER_COMMANDS, ownerReasonHeaders } from "./owner.ts";
import { createHubFileUpload, nodeHubLocalFiles, type HubFileUpload, type HubLocalFiles } from "./upload.ts";

/**
 * `hub` — the Agent Read Plane CLI.
 *
 * THE TWO PROMISES THIS FILE KEEPS:
 *
 * 1. **Exactly one JSON document on stdout, always.** Success, refusal, hub
 *    error, bad flag: all of them print a document. An agent parsing stdout never
 *    has to branch on "did it print anything".
 * 2. **The exit code carries the epistemic verdict, not just the transport.**
 *    `0` the answer came back — and NOTHING MORE: without `--fail-on-partial` a
 *    response whose `blockers` is non-empty still exits `0`, which is the normal
 *    case (`claim_not_declared` fires on every claimless call). `3` the answer
 *    came back, the hub listed reasons it is narrower than the question, AND
 *    `--fail-on-partial` was asked for; `4` no answer (hub error, refusal,
 *    timeout, bad flags). Completeness is read from the document, never from the
 *    exit code.
 *
 * WHY 3 EXISTS AT ALL. The obvious design, copied from the sibling `tg` tool, is
 * "always exit 0 and let the document speak". That works there because a failure
 * is a document in the same ontology. Here it is not: a 404 means the conclusion
 * is unreachable, and reporting that with a zero exit is the same lie as printing
 * a bare `[]`. Exit 3 is opt-in because a partial answer is often exactly what was
 * wanted; what must never happen is a partial answer read as a complete one.
 *
 * THE HTTP GOES THROUGH THE GENERATED SDK AND NOWHERE ELSE. Not a style
 * preference: the SDK validates every successful response against the same Zod
 * contract the server enforces, so a hub that drifted from this CLI's expectations
 * fails loudly here instead of handing an agent a body it will misread. The one
 * exception is a file upload's request (upload.ts): its body is raw bytes the SDK
 * cannot send, and its answer is validated against the same contract schema.
 */

/** Every command: the agent's, and the owner's desk's (`hub owner …`). */
const ALL_COMMANDS: readonly HubCommand[] = [...HUB_COMMANDS, ...HUB_OWNER_COMMANDS];

/** A command by its words: one (`threads`), two (`report put`) or three (`owner sale show`). */
function commandNamed(name: string): HubCommand | undefined {
  return findHubCommand(name) ?? HUB_OWNER_COMMANDS.find((command) => command.name === name);
}

/** The call succeeded. NOT a completeness verdict: `blockers` can be non-empty. */
export const HUB_EXIT_OK = 0;
/** The answer came back with blockers, and --fail-on-partial was passed. */
export const HUB_EXIT_PARTIAL = 3;
/** No answer: hub error, refusal, timeout, or a flag this CLI could not use. */
export const HUB_EXIT_ERROR = 4;

const GLOBAL_OPTIONS = {
  "base-url": { type: "string" },
  "fail-on-partial": { type: "boolean" },
  pretty: { type: "boolean" },
  help: { type: "boolean" },
} as const;

export interface HubCliResult {
  exitCode: number;
  /** The single document that goes to stdout. */
  document: Record<string, unknown>;
}

export interface HubCliDeps {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  /** Injected by tests; production builds one from the resolved credentials. */
  createHubClient?: (options: { baseUrl: string; token: string; headers?: Record<string, string> }) => KernelClient;
  readFile?: (path: string) => string | null;
  fileMode?: (path: string) => number | null;
  /** The composites' clock (`history-status --wait`); injected by tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomUUID?: () => string;
  /** The uploads' disk and transport (`publication-file-upload`, `vault-album-draft`); injected by tests. */
  files?: HubLocalFiles;
  upload?: HubFileUpload;
  /** Where a long call's progress lines go: stderr from the executable, nowhere by default. */
  progress?: (line: string) => void;
  /** The files a command writes (`media-look --out`); injected by tests. */
  writeFile?: (path: string, bytes: Uint8Array) => void;
}

/** `fetch` with each request's own limit (the body's read included): past it the request fails as a timeout. */
function fetchWithin(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const limit = AbortSignal.timeout(timeoutMs);
    // eslint-disable-next-line no-restricted-globals -- the agent's own computer asks Hub: no platform is called
    return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
  };
}

function writeLocalFile(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function readLocalFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function usageDocument(
  message: string,
  command?: HubCommand,
  details?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: false,
    operation: command?.operation ?? null,
    exitCode: HUB_EXIT_ERROR,
    error: {
      category: "usage",
      status: null,
      code: "usage",
      message,
      ...(details === undefined ? {} : { details }),
      ...(command
        ? {
          command: command.name,
          ...(command.example === undefined ? {} : { example: command.example }),
          ...(command.arguments === undefined
            ? {}
            : { arguments: `${command.arguments.name}: ${command.arguments.describe} (bare words after the command; -- before one that starts with -)` }),
          options: hubOptionHelp(command),
        }
        : {
          commands: Object.fromEntries(
            ALL_COMMANDS.map((entry) => [entry.name, entry.summary]),
          ),
          credentials: `HUB_AGENT_KEY, or HUB_AGENT_KEY=... in ${HUB_CREDENTIALS_PATH}; hub owner …: HUB_OWNER_KEY, or HUB_OWNER_KEY=... in ${HUB_OWNER_DESK_PATH}`,
          baseUrl: `HUB_BASE_URL (default ${HUB_DEFAULT_BASE_URL})`,
          exitCodes: {
            "0": "call succeeded; `blockers` may still be non-empty, read it",
            "3": "answer has blockers and --fail-on-partial was passed",
            "4": "no answer",
          },
        }),
    },
  };
}

/**
 * The blockers an answer carries.
 *
 * Read defensively rather than through the response type: `capabilities` has no
 * conclusion at all, and a hub one version ahead may add a shape this build does
 * not know. An unreadable conclusion is reported as no blockers, never as a
 * fabricated one.
 */
function blockersOf(data: unknown): string[] {
  if (typeof data !== "object" || data === null) {
    return [];
  }
  const conclusion = (data as { conclusion?: unknown }).conclusion;
  if (typeof conclusion !== "object" || conclusion === null) {
    return [];
  }
  const blockers = (conclusion as { blockers?: unknown }).blockers;
  return Array.isArray(blockers) ? blockers.filter((item) => typeof item === "string") : [];
}

/**
 * Failure metadata, and DELIBERATELY NOT THE RESPONSE BODY (review round 2).
 *
 * `KernelApiError.body` on a 2xx that failed contract validation is the COMPLETE
 * UNVALIDATED payload, and on a non-2xx it is whatever arrived. Printing it would
 * hand the agent exactly what the schema refused, including fields the contract
 * deliberately excludes (signed CDN URLs are the standing example). SDK
 * validation is the boundary of what this plane will show a model, and a
 * diagnostic channel that routes around the boundary is not a diagnostic channel,
 * it is a second, unvalidated read path.
 *
 * What survives is enough to act on: which operation, which status, which code,
 * and a bounded message. The message on a validation failure is the SDK's issue
 * list, which names paths and expected types and carries no values.
 */
function errorDocument(command: HubCommand, error: unknown): Record<string, unknown> {
  const operation = command.operation;
  if (error instanceof KernelApiError) {
    // A command may name the next step for a refusal it expects (the history
    // commands' hydration fallback on a page the engine does not own yet).
    const hint = command.hint?.(error) ?? null;
    return {
      ok: false,
      operation,
      exitCode: HUB_EXIT_ERROR,
      error: {
        category: error.category,
        status: error.status,
        code: error.code,
        // The machine reason of a refusal (409 `version_changed`, `edited_by_person`, `matter_not_agents`…), when the hub gave one.
        ...(typeof (error.body as { reason?: unknown } | null)?.reason === "string" ? { reason: (error.body as { reason: string }).reason } : {}),
        message: boundedMessage(error.message),
        ...(hint === null ? {} : { hint }),
      },
    };
  }
  return {
    ok: false,
    operation,
    exitCode: HUB_EXIT_ERROR,
    error: {
      category: "cli",
      status: null,
      code: "unexpected",
      message: boundedMessage(error instanceof Error ? error.message : String(error)),
    },
  };
}

export async function runHubCli(deps: HubCliDeps): Promise<HubCliResult> {
  let globals;
  try {
    globals = parseArgs({
      args: [...deps.argv],
      options: GLOBAL_OPTIONS,
      allowPositionals: true,
      strict: false,
    });
  } catch (error) {
    return {
      exitCode: HUB_EXIT_ERROR,
      document: usageDocument(error instanceof Error ? error.message : String(error)),
    };
  }

  // A command is one word (`threads`), two (`report put`) or three (`owner sale show`): the longest name wins.
  const words = globals.positionals;
  const longest = [3, 2].find((count) => words.length >= count && commandNamed(words.slice(0, count).join(" ")) !== undefined);
  const commandWords = longest ?? 1;
  const commandName = words.length === 0 ? undefined : words.slice(0, commandWords).join(" ");
  if (commandName === undefined || globals.values.help === true) {
    const command = commandName === undefined ? undefined : commandNamed(commandName);
    return {
      exitCode: HUB_EXIT_ERROR,
      document: usageDocument(
        commandName === undefined ? "no command given" : `usage for "${commandName}"`,
        command,
      ),
    };
  }

  const command = commandNamed(commandName);
  if (!command) {
    return {
      exitCode: HUB_EXIT_ERROR,
      document: usageDocument(`unknown command "${commandName}"`),
    };
  }

  // Parsed a SECOND time, now strictly and against this command's own options, so
  // a typo in a flag name is a refusal rather than a filter that silently did not
  // apply. The first pass was deliberately loose: it only had to find the command.
  const options: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = {
    ...GLOBAL_OPTIONS,
  };
  for (const [name, option] of Object.entries(command.options)) {
    options[name] = option.kind === "boolean"
      ? { type: "boolean" }
      : option.kind === "list"
        ? { type: "string", multiple: true }
        : { type: "string" };
  }

  let values: HubOptionValues;
  let args: string[];
  let failOnPartial: boolean;
  let baseUrlOverride: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...deps.argv],
      options,
      allowPositionals: true,
      strict: true,
    });
    // EXACTLY the command word(s). `parseArgs` collects trailing positionals and
    // says nothing about them, so `hub threads lora-2` used to run a query over
    // every granted page and exit 0: a scope typo silently WIDENING the answer,
    // which is the false-completeness family this whole plane exists to prevent.
    // Only a command that declares its bare words (local paths) takes them.
    args = parsed.positionals.slice(commandWords);
    const accepted = command.arguments;
    if (accepted === undefined && args.length > 0) {
      const stray = args.map((value) => `"${value}"`).join(", ");
      throw new Error(
        `unexpected argument ${stray}: every input is a named flag, so a bare word `
        + "would be silently ignored (see --help)",
      );
    }
    if (accepted !== undefined && (args.length < accepted.min || (accepted.max !== null && args.length > accepted.max))) {
      const wanted = accepted.max === null ? `at least ${accepted.min}` : accepted.min === accepted.max ? `exactly ${accepted.min}` : `${accepted.min} to ${accepted.max}`;
      throw new Error(`${command.name} takes ${wanted} ${accepted.name}, got ${args.length}`);
    }
    values = parsed.values as HubOptionValues;
    failOnPartial = parsed.values["fail-on-partial"] === true;
    const override = parsed.values["base-url"];
    baseUrlOverride = typeof override === "string" ? override : undefined;
  } catch (error) {
    return {
      exitCode: HUB_EXIT_ERROR,
      document: usageDocument(error instanceof Error ? error.message : String(error), command),
    };
  }

  if (command.offline === true) {
    const data = await command.run(undefined as never, values, undefined as never, args);
    return { exitCode: HUB_EXIT_OK, document: { ok: true, operation: null, exitCode: HUB_EXIT_OK, blockers: [], data } };
  }

  // The owner's desk sends the owner's reason with every call; without one nothing leaves.
  let headers: Record<string, string> | undefined;
  try {
    headers = command.profile === "owner-desk" ? ownerReasonHeaders(values) : undefined;
  } catch (error) {
    if (error instanceof HubUsageError) return { exitCode: HUB_EXIT_ERROR, document: usageDocument(error.message, command) };
    throw error;
  }

  let credentials;
  try {
    credentials = resolveHubCredentials({
      env: deps.env,
      ...(command.profile === undefined ? {} : { profile: command.profile }),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
      ...(deps.fileMode ? { fileMode: deps.fileMode } : {}),
    });
  } catch (error) {
    if (error instanceof HubCredentialsError) {
      return { exitCode: HUB_EXIT_ERROR, document: usageDocument(error.message) };
    }
    throw error;
  }

  const baseUrl = (baseUrlOverride ?? credentials.baseUrl).replace(/\/+$/, "");
  const createHubClient = deps.createHubClient
    ?? ((input) => createClient({
      baseUrl: input.baseUrl,
      auth: { mode: "bearer", token: () => input.token },
      ...(input.headers === undefined ? {} : { headers: input.headers }),
      ...(command.requestTimeoutMs === undefined ? {} : { fetch: fetchWithin(command.requestTimeoutMs) }),
    }));
  const client = createHubClient({ baseUrl, token: credentials.token, ...(headers === undefined ? {} : { headers }) });

  const runDeps: HubRunDeps = {
    readFile: deps.readFile ?? readLocalFile,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: deps.now ?? Date.now,
    randomUUID: deps.randomUUID ?? randomUUID,
    files: deps.files ?? nodeHubLocalFiles,
    upload: deps.upload ?? createHubFileUpload({ baseUrl, token: credentials.token }),
    progress: deps.progress ?? (() => {}),
    writeFile: deps.writeFile ?? writeLocalFile,
  };
  let data: unknown;
  try {
    data = await command.run(hubCheckedClient(client, command), values, runDeps, args);
  } catch (error) {
    if (error instanceof HubUsageError) {
      return {
        exitCode: HUB_EXIT_ERROR,
        document: usageDocument(error.message, command, error.details),
      };
    }
    return { exitCode: HUB_EXIT_ERROR, document: errorDocument(command, error) };
  }

  if (data instanceof HubCompositeResult) {
    // Several calls, one document. A failed call is reported inside `data`
    // (metadata only) and turns the whole run into "no complete answer" (4),
    // without dropping what the other calls returned.
    const compositeBlockers = blockersOf(data.data);
    const exitCode = data.failed > 0
      ? HUB_EXIT_ERROR
      : failOnPartial && compositeBlockers.length > 0 ? HUB_EXIT_PARTIAL : HUB_EXIT_OK;
    return {
      exitCode,
      document: {
        ok: data.failed === 0,
        operation: command.operation,
        exitCode,
        composite: data.meta,
        blockers: compositeBlockers,
        data: data.data,
      },
    };
  }

  // A noted answer: the line goes beside the body, which is still the SDK's
  // validated response — or null, when the command knows the hub could not
  // answer and why (`thread-availability` on a hub without its route).
  const note = data instanceof HubNotedResult ? data.note : null;
  const body = data instanceof HubNotedResult ? data.data : data;
  const blockers = blockersOf(body);
  const exitCode = failOnPartial && blockers.length > 0 ? HUB_EXIT_PARTIAL : HUB_EXIT_OK;
  return {
    exitCode,
    document: {
      ok: true,
      operation: command.operation,
      exitCode,
      // Lifted out of the body on purpose: this list IS the exit-code contract,
      // and an agent that reads nothing else must still see it.
      blockers,
      ...(note === null ? {} : { note }),
      data: body,
    },
  };
}

/** Formats the single document. `--pretty` is for humans reading a terminal. */
export function formatHubDocument(
  document: Record<string, unknown>,
  pretty: boolean,
): string {
  return pretty ? JSON.stringify(document, null, 2) : JSON.stringify(document);
}

