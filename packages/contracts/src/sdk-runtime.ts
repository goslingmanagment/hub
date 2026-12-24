import type { WbEvent } from "@agency_hub_core/shared";
import type { z } from "zod";

import { routeSchemas } from "./routes.ts";

// The @kernel/sdk runtime. The generated package
// (packages/sdk) contains ONLY machine-written artifacts — the operations
// manifest, the contract hash, and thin re-exports; every moving part lives
// here, typed directly off the Zod contract registry (imported, never
// duplicated), so request/response types and runtime validation cannot drift
// from what the server enforces.

export interface KernelOperationDef {
  method: string;
  path: string;
}

type Schemas = typeof routeSchemas;
export type KernelOperationKey = keyof Schemas & string;

/**
 * Operations without a plain request/JSON-response shape. The webhook is
 * HMAC-authenticated server intake; the AI gateway stream is SSE (dedicated
 * helper); the ledger CSV returns text/csv; the voice-note audio route returns binary
 * audio/mpeg (dedicated `fetchVoiceNoteAudio` helper). All remain reachable via
 * `client.raw(...)`.
 */
export const SDK_EXCLUDED_OPERATIONS = [
  "ofapiWebhookReceive",
  "aiGatewayStream",
  "adminOfapiCreditsLedgerCsv",
  "voiceNoteAudio",
  // The avatar of a fan or a page is image/webp: an `<img>` asks for it.
  "avatar",
  // A page browser's screenshot is image/jpeg; its screen a passthrough of
  // KasmVNC (Project Browser PR 15).
  "pageBrowserLoginScreenshot",
  "pageBrowserScreen",
  // The same of a new page's browser, by its profile (PR 16).
  "pageBrowserProfileLoginScreenshot",
  "pageBrowserProfileScreen",
  // The always-on ChatSpace tab's screen: a redirect and a KasmVNC passthrough.
  "chatspaceBrowserScreenOpen",
  "chatspaceBrowserScreen",
  // A large vault album file, downloaded by OnlyFansAPI by its link (binary).
  "publicVaultUploadFile",
] as const;
export type KernelSdkExcludedKey = (typeof SDK_EXCLUDED_OPERATIONS)[number];
export type KernelSdkMethodKey = Exclude<KernelOperationKey, KernelSdkExcludedKey>;

type InputOf<S> = S extends z.ZodType ? z.input<S> : never;
type OutputOf<S> = S extends z.ZodType ? z.output<S> : never;

type SuccessStatus = 200 | 201 | 202 | 204;

export type KernelOperationRequest<K extends KernelOperationKey> =
  (Schemas[K] extends { params: infer P } ? { params: InputOf<P> } : object) &
  (Schemas[K] extends { querystring: infer Q } ? { query: InputOf<Q> } : object) &
  (Schemas[K] extends { body: infer B } ? { body: InputOf<B> } : object);

export type KernelOperationResponse<K extends KernelOperationKey> =
  Schemas[K] extends { response: infer R }
    ? OutputOf<R[Extract<keyof R, SuccessStatus>]>
    : never;

type HasRequestFields<K extends KernelOperationKey> =
  Schemas[K] extends { params: unknown } ? true
    : Schemas[K] extends { querystring: unknown } ? true
      : Schemas[K] extends { body: unknown } ? true
        : false;

/**
 * One call's options. `signal` cuts off a READ (GET, HEAD) whose answer nobody waits for any more (a screen left, a
 * query superseded): the request is aborted and the call rejects with a `network` error of code `aborted`. A write
 * ignores it: once sent, a write is never cut off halfway by the client.
 */
export interface KernelCallOptions {
  signal?: AbortSignal | undefined;
}

export type KernelClient = {
  [K in KernelSdkMethodKey]: HasRequestFields<K> extends true
    ? (input: KernelOperationRequest<K>, options?: KernelCallOptions) => Promise<KernelOperationResponse<K>>
    : (options?: KernelCallOptions) => Promise<KernelOperationResponse<K>>;
} & {
  /**
   * Escape hatch: send any operation (including the excluded ones) with the
   * manifest's method/path and the client's auth plumbing, and get the raw
   * Response back — no validation, no JSON assumption.
   */
  raw(key: KernelOperationKey, input?: {
    params?: Record<string, string | number>;
    query?: Record<string, unknown>;
    body?: unknown;
    headers?: Record<string, string>;
  }): Promise<Response>;
};

export type KernelErrorCategory =
  | "auth"
  | "validation"
  | "not_found"
  | "conflict"
  | "rate_limit"
  | "server"
  | "http"
  | "network"
  | "contract";

export class KernelApiError extends Error {
  constructor(
    message: string,
    readonly category: KernelErrorCategory,
    readonly status: number | null,
    readonly code: string | null,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "KernelApiError";
  }
}

function categoryForStatus(status: number): KernelErrorCategory {
  if (status === 400) return "validation";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "http";
}

export interface KernelClientOptions {
  baseUrl: string;
  auth?:
    | { mode: "cookie" }
    | { mode: "bearer"; token: () => string | Promise<string> };
  /** Extra headers on every request (tests use this to carry a session cookie). */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /**
   * Called on every 401/403 before the error is thrown (logout hooks). The
   * second argument names the operation (null for raw/stream calls), so a
   * failed `login` can be told apart from an expired session.
   */
  onAuthError?: (error: KernelApiError, operation: KernelOperationKey | null) => void;
}

// A param is a whole segment (`/:name`); a colon inside a segment is a
// literal custom method (`/api/v2/spenders:batch`), as the server routes it.
function buildPath(template: string, params: Record<string, string | number> | undefined) {
  return template.replace(/(?<=\/):([A-Za-z0-9_]+)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === null) {
      throw new KernelApiError(
        `Missing path param "${name}" for ${template}`,
        "contract",
        null,
        "missing_path_param",
        null,
      );
    }
    return encodeURIComponent(String(value));
  });
}

function buildQuery(query: Record<string, unknown> | undefined) {
  if (!query) {
    return "";
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        search.append(key, String(item));
      }
      continue;
    }
    search.append(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export async function executeKernelRequest(input: {
  def: KernelOperationDef;
  options: KernelClientOptions;
  params?: Record<string, string | number>;
  query?: Record<string, unknown> | undefined;
  body?: unknown;
  headers?: Record<string, string> | undefined;
  /** Aborts the request (a read's `KernelCallOptions.signal`). */
  signal?: AbortSignal | undefined;
}): Promise<Response> {
  const { def, options } = input;
  // eslint-disable-next-line no-restricted-globals -- the client SDK asks Hub from the client's side: its transport is the client's own
  const fetchImpl = options.fetch ?? fetch;
  const url = `${options.baseUrl}${buildPath(def.path, input.params)}${buildQuery(input.query)}`;

  const headers: Record<string, string> = { ...options.headers, ...input.headers };
  if (options.auth?.mode === "bearer") {
    headers.authorization = `Bearer ${await options.auth.token()}`;
  }
  const requestInit: RequestInit = {
    method: def.method,
    headers,
    ...(options.auth?.mode === "cookie" ? { credentials: "include" as const } : {}),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
  if (input.body !== undefined) {
    headers["content-type"] = "application/json";
    requestInit.body = JSON.stringify(input.body);
  }

  try {
    return await fetchImpl(url, requestInit);
  } catch (error) {
    throw new KernelApiError(
      `Network error calling ${def.method} ${def.path}: ${error instanceof Error ? error.message : "unknown"}`,
      "network",
      null,
      networkErrorCode(error),
      null,
    );
  }
}

/** Preserve the abort/timeout distinction through the network wrap — clients
 * with retry discipline (the desktop) must not blind-retry what a caller
 * deliberately aborted, and must classify timeouts as such. */
function networkErrorCode(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error === "object" && error !== null && "name" in error ? String((error as { name: unknown }).name) : null;
  if (name === "TimeoutError") return "timeout";
  if (name === "AbortError") return "aborted";
  return "network_error";
}

async function throwForErrorResponse(
  def: KernelOperationDef,
  response: Response,
  options: KernelClientOptions,
  operation: KernelOperationKey | null,
): Promise<never> {
  let body: unknown;
  const text = await response.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  const envelope = (body ?? {}) as { error?: unknown; message?: unknown };
  const error = new KernelApiError(
    typeof envelope.message === "string"
      ? envelope.message
      : `${def.method} ${def.path} failed with ${response.status}`,
    categoryForStatus(response.status),
    response.status,
    typeof envelope.error === "string" ? envelope.error : null,
    body,
  );
  if (error.category === "auth") {
    options.onAuthError?.(error, operation);
  }
  throw error;
}

/** Raw/stream paths carry a null operation (the options doc's contract):
 * fire the logout hook for 401/403s that never pass throwForErrorResponse. */
function notifyAuthError(options: KernelClientOptions, error: KernelApiError) {
  if (error.category === "auth") {
    options.onAuthError?.(error, null);
  }
}

function isRead(def: KernelOperationDef): boolean {
  const method = def.method.toUpperCase();
  return method === "GET" || method === "HEAD";
}

/** An operation the contracts do not know (a manifest of its own) takes its input first, as every one did. */
function hasRequestFields(key: KernelOperationKey): boolean {
  const schema = (routeSchemas as Record<string, unknown>)[key];
  if (typeof schema !== "object" || schema === null) return true;
  return "params" in schema || "querystring" in schema || "body" in schema;
}

export function createKernelClient(
  operations: Record<KernelOperationKey, KernelOperationDef>,
  options: KernelClientOptions,
): KernelClient {
  const excluded = new Set<string>(SDK_EXCLUDED_OPERATIONS);

  async function call(key: KernelOperationKey, input: {
    params?: Record<string, string | number>;
    query?: Record<string, unknown>;
    body?: unknown;
  }, callOptions: KernelCallOptions | undefined): Promise<unknown> {
    const def = operations[key];
    // Only a read is ever cut off (`KernelCallOptions`).
    const signal = isRead(def) ? callOptions?.signal : undefined;
    const response = await executeKernelRequest({ def, options, ...input, ...(signal === undefined ? {} : { signal }) });
    if (!response.ok) {
      await throwForErrorResponse(def, response, options, key);
    }

    const responseSchemas = (routeSchemas[key] as { response?: Record<number, z.ZodType> }).response;
    const schema = responseSchemas?.[response.status];
    if (!schema) {
      throw new KernelApiError(
        `${def.method} ${def.path} returned undeclared status ${response.status}`,
        "contract",
        response.status,
        "undeclared_status",
        null,
      );
    }
    const payload: unknown = await response.json();
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new KernelApiError(
        `${def.method} ${def.path} response failed contract validation: ${parsed.error.message}`,
        "contract",
        response.status,
        "response_validation_failed",
        payload,
      );
    }
    return parsed.data;
  }

  const client = {
    async raw(key: KernelOperationKey, input?: {
      params?: Record<string, string | number>;
      query?: Record<string, unknown>;
      body?: unknown;
      headers?: Record<string, string>;
    }) {
      const def = operations[key];
      const response = await executeKernelRequest({ def, options, ...input });
      if (response.status === 401 || response.status === 403) {
        notifyAuthError(options, new KernelApiError(
          `${def.method} ${def.path} failed with ${response.status}`,
          "auth",
          response.status,
          null,
          null,
        ));
      }
      return response;
    },
  } as Record<string, unknown>;

  for (const key of Object.keys(operations) as KernelOperationKey[]) {
    if (excluded.has(key)) {
      continue;
    }
    // An operation without params, query or body takes its call options first (`KernelClient`).
    client[key] = hasRequestFields(key)
      ? (input?: {
        params?: Record<string, string | number>;
        query?: Record<string, unknown>;
        body?: unknown;
      }, callOptions?: KernelCallOptions) => call(key, input ?? {}, callOptions)
      : (callOptions?: KernelCallOptions) => call(key, {}, callOptions);
  }

  return client as unknown as KernelClient;
}

// --- Stream helpers ---

import {
  aiFeatureStreamFrameSchema,
  aiGatewayStreamFrameSchema,
  type AiFeatureStreamFrame,
  type AiGatewayStreamFrame,
} from "./routes.ts";
import type { z as zod } from "zod";

interface RawSseFrame {
  id: string | null;
  event: string | null;
  data: string;
}

async function* parseSseStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<RawSseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  // A custom fetch may not connect its response body to the request signal.
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while (!signal.aborted && (boundary = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame: RawSseFrame = { id: null, event: null, data: "" };
        for (const line of raw.split("\n")) {
          if (line.startsWith(":") || line.startsWith("retry:")) {
            continue; // heartbeat comments and reconnect hints
          }
          if (line.startsWith("id: ")) {
            frame.id = line.slice(4);
          } else if (line.startsWith("event: ")) {
            frame.event = line.slice(7);
          } else if (line.startsWith("data: ")) {
            frame.data += (frame.data ? "\n" : "") + line.slice(6);
          }
        }
        if (frame.id !== null || frame.event !== null || frame.data !== "") {
          yield frame;
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface KernelStreamHandle {
  /** Resolves when the stream ends (server bound, snapshot-required, or close()). */
  done: Promise<void>;
  close: () => void;
}

function runSseStream(signal: AbortSignal | undefined, run: (inner: AbortSignal) => Promise<void>): KernelStreamHandle {
  if (signal?.aborted) return { done: Promise.resolve(), close: () => undefined };

  const controller = new AbortController();
  const close = () => {
    signal?.removeEventListener("abort", close);
    controller.abort();
  };
  signal?.addEventListener("abort", close, { once: true });
  const done = (async () => {
    try {
      await run(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      controller.abort();
      throw error;
    } finally {
      signal?.removeEventListener("abort", close);
    }
  })();
  return { done, close };
}

async function openSseResponse(input: {
  options: KernelClientOptions;
  method: string;
  path: string;
  headers?: Record<string, string> | undefined;
  body?: unknown;
  signal: AbortSignal;
}): Promise<Response> {
  const { options } = input;
  // eslint-disable-next-line no-restricted-globals -- the client SDK asks Hub from the client's side: its transport is the client's own
  const fetchImpl = options.fetch ?? fetch;
  const headers: Record<string, string> = {
    accept: "text/event-stream",
    ...options.headers,
    ...input.headers,
  };
  if (options.auth?.mode === "bearer") {
    headers.authorization = `Bearer ${await options.auth.token()}`;
  }
  const init: RequestInit = {
    method: input.method,
    headers,
    signal: input.signal,
    ...(options.auth?.mode === "cookie" ? { credentials: "include" as const } : {}),
  };
  if (input.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(input.body);
  }
  // The caller can close while the bearer token is pending.
  input.signal.throwIfAborted();
  try {
    const response = await fetchImpl(`${options.baseUrl}${input.path}`, init);
    if (input.signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      input.signal.throwIfAborted();
    }
    return response;
  } catch (error) {
    throw new KernelApiError(
      `Network error opening ${input.path}: ${error instanceof Error ? error.message : "unknown"}`,
      "network",
      null,
      "network_error",
      null,
    );
  }
}

/**
 * What a client may advertise on the AI feature stream in the
 * `x-kernel-ai-capabilities` header. Each token is compatibility negotiation,
 * not authorization: "this client understands the matching frame or field".
 * The server ignores tokens it does not know (so a hub that does not serve a
 * token yet behaves exactly as without it), and the SDK writes the header in
 * this order.
 */
export const AI_STREAM_CAPABILITIES = [
  "debug-input-v1", "context-v1", "split-all-v1",
  // chat-extension R20 HF-8в: the `coverageCheck` answers in the context frame.
  "coverage-check-v1",
  // chat-extension R20 HF-5: Hi on Fansly is admitted by the body's `startProof`.
  "hi-start-proof-v1",
  // Hi on Fansly takes `fanAccount`, the fan's account as the page loaded it.
  "hi-fan-account-v1",
  // Coach reads up to the owner's deep window and may end its answer with a ```more note.
  "coach-depth-v1",
  // OnlyFans takes `fanCustomName`, the chatter's own name for the fan as ChatSpace shows it.
  "fan-custom-name-v1",
] as const;
export type AiStreamCapability = (typeof AI_STREAM_CAPABILITIES)[number];

/** The header value for `streamAiFeature`: the union of `capabilities` and
 * (`debugPromptEcho` → `debug-input-v1`), deduplicated, in the order of
 * AI_STREAM_CAPABILITIES, joined by ", ". Nothing to advertise → no header. */
function aiStreamCapabilitiesHeader(input: {
  debugPromptEcho?: boolean;
  capabilities?: readonly AiStreamCapability[];
}): string | undefined {
  const wanted = new Set<string>(input.capabilities ?? []);
  if (input.debugPromptEcho) {
    wanted.add("debug-input-v1");
  }
  const tokens = AI_STREAM_CAPABILITIES.filter((capability) => wanted.has(capability));
  return tokens.length > 0 ? tokens.join(", ") : undefined;
}

/**
 * Stream one AI generation through the gateway
 * (`POST /api/v1/ai/gateway/stream`, `event: ai` frames).
 */
/** Stream a kernel-assembled feature generation.
 * Same SSE framing as the raw gateway stream — one helper per entry path.
 * `debugPromptEcho` is kept for existing callers: it equals advertising
 * `debug-input-v1` in `capabilities`. */
export function streamAiFeature(options: KernelClientOptions, input: {
  feature: string;
  body: zod.input<(typeof routeSchemas)["aiFeatureStream"]["body"]>;
  onFrame: (frame: AiFeatureStreamFrame) => void;
  debugPromptEcho?: boolean;
  capabilities?: readonly AiStreamCapability[];
  signal?: AbortSignal;
}): KernelStreamHandle {
  return runSseStream(input.signal, async (signal) => {
    const capabilitiesHeader = aiStreamCapabilitiesHeader(input);
    const response = await openSseResponse({
      options,
      method: "POST",
      path: `/api/v1/ai/features/${encodeURIComponent(input.feature)}`,
      headers: capabilitiesHeader !== undefined
        ? { "x-kernel-ai-capabilities": capabilitiesHeader }
        : undefined,
      body: input.body,
      signal,
    });
    if (!response.ok || !response.body) {
      let body: unknown;
      const text = await response.text().catch(() => "");
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      const envelope = (body ?? {}) as { error?: unknown; message?: unknown };
      // categoryForStatus, not an auth/server ternary: a 429 quota denial must
      // reach clients as rate_limit (code "quota_denied"), not "validation".
      const error = new KernelApiError(
        typeof envelope.message === "string" ? envelope.message : `ai/features/${input.feature} failed with ${response.status}`,
        categoryForStatus(response.status),
        response.status,
        typeof envelope.error === "string" ? envelope.error : null,
        body,
      );
      notifyAuthError(options, error);
      throw error;
    }
    for await (const frame of parseSseStream(response.body, signal)) {
      if (signal.aborted) return;
      if (frame.event !== "ai" || frame.data === "") {
        continue;
      }
      const parsed = aiFeatureStreamFrameSchema.safeParse(JSON.parse(frame.data));
      if (!parsed.success) {
        throw new KernelApiError(
          `ai frame failed contract validation: ${parsed.error.message}`,
          "contract",
          200,
          "frame_validation_failed",
          frame.data,
        );
      }
      input.onFrame(parsed.data);
    }
  });
}

export function streamAiGateway(options: KernelClientOptions, input: {
  body: zod.input<(typeof routeSchemas)["aiGatewayStream"]["body"]>;
  onFrame: (frame: AiGatewayStreamFrame) => void;
  signal?: AbortSignal;
}): KernelStreamHandle {
  return runSseStream(input.signal, async (signal) => {
    const response = await openSseResponse({
      options,
      method: "POST",
      path: "/api/v1/ai/gateway/stream",
      body: input.body,
      signal,
    });
    if (!response.ok || !response.body) {
      let body: unknown;
      const text = await response.text().catch(() => "");
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      const envelope = (body ?? {}) as { error?: unknown; message?: unknown };
      const error = new KernelApiError(
        typeof envelope.message === "string" ? envelope.message : `ai/gateway/stream failed with ${response.status}`,
        categoryForStatus(response.status),
        response.status,
        typeof envelope.error === "string" ? envelope.error : null,
        body,
      );
      notifyAuthError(options, error);
      throw error;
    }
    for await (const frame of parseSseStream(response.body, signal)) {
      if (signal.aborted) return;
      if (frame.event !== "ai" || frame.data === "") {
        continue;
      }
      const parsed = aiGatewayStreamFrameSchema.safeParse(JSON.parse(frame.data));
      if (!parsed.success) {
        throw new KernelApiError(
          `ai frame failed contract validation: ${parsed.error.message}`,
          "contract",
          200,
          "frame_validation_failed",
          frame.data,
        );
      }
      input.onFrame(parsed.data);
    }
  });
}

/**
 * Workboard's stream (`workboardStream`, routes-workboard-rows.ts): each event in its order until Hub closes, or `close()`.
 * `client.workboardStream` asks the same address for one JSON answer of the same events: for a network that keeps a stream
 * to itself. Hub has no room for one more stream — it answers this one as JSON too, and the events say when to come again.
 *
 * Nothing here opens it again: the reader does, from the cursor it stands at. `close()` ends `done` without an error.
 */
export function streamWorkboard(options: KernelClientOptions, input: {
  query: Omit<zod.input<(typeof routeSchemas)["workboardStream"]["querystring"]>, "wait">;
  onEvent: (event: WbEvent) => void;
  signal?: AbortSignal;
}): KernelStreamHandle {
  const def = { method: "GET", path: "/api/v1/workboard/stream" };
  return runSseStream(input.signal, async (signal) => {
    const response = await openSseResponse({ options, method: def.method, path: `${def.path}${buildQuery(input.query)}`, signal });
    if (!response.ok || !response.body) await throwForErrorResponse(def, response, options, null);
    if (response.headers.get("content-type")?.includes("application/json") === true) {
      const { events } = await response.json() as { events: WbEvent[] };
      for (const event of events) if (!signal.aborted) input.onEvent(event);
      return;
    }
    for await (const frame of parseSseStream(response.body!, signal)) {
      if (signal.aborted) return;
      if (frame.event !== null && frame.data !== "") input.onEvent(JSON.parse(frame.data) as WbEvent);
    }
  });
}

/**
 * Fetch a completed voice-note's audio bytes (`GET
 * /api/v1/pages/:pageLabel/voice-notes/:id/audio`, Task 6). The response is
 * binary `audio/mpeg`, so there is no JSON shape to validate — the caller gets
 * the raw Response (200 with the bytes on success). On failure the body carries
 * a structured `{ error, message, statusCode }`; NOTE a 410 `artifact_expired`
 * (the audio was purged) is matched on the body `error` code, NOT a distinct
 * SDK error category — the existing gate-code pattern.
 */
export async function fetchVoiceNoteAudio(options: KernelClientOptions, input: {
  pageLabel: string;
  id: number;
}): Promise<Response> {
  const def = { method: "GET", path: "/api/v1/pages/:pageLabel/voice-notes/:id/audio" };
  const response = await executeKernelRequest({
    def,
    options,
    params: { pageLabel: input.pageLabel, id: input.id },
  });
  // Mirror client.raw(): the caller gets the raw Response, so nothing else fires
  // the logout hook. An expired bearer during audio download must still notify
  // onAuthError (operation=null) like every other 401/403.
  if (response.status === 401 || response.status === 403) {
    notifyAuthError(options, new KernelApiError(
      `${def.method} ${def.path} failed with ${response.status}`,
      "auth",
      response.status,
      null,
      null,
    ));
  }
  return response;
}
