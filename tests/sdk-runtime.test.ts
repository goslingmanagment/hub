import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";

import {
  KernelApiError,
  SDK_EXCLUDED_OPERATIONS,
  createKernelClient,
} from "@agency_hub_core/contracts";

import { kernelOperations } from "../packages/sdk/src/operations.ts";

// Kernel Stage 20: the SDK runtime against a fake fetch — path templating,
// query serialization, auth plumbing, the error taxonomy, and response
// validation, all driven by the REAL manifest + contracts.

type Captured = { url: string; init: RequestInit };

function fakeFetch(responses: Array<{ status: number; body?: unknown; text?: string }>) {
  const calls: Captured[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    assert(next !== undefined, "Expected next from the test fixture");
    const payload = next.text ?? JSON.stringify(next.body ?? null);
    return new Response(payload, {
      status: next.status,
      headers: { "content-type": "application/json" },
    });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

describe("kernel SDK runtime", () => {
  it("templates path params with encoding and serializes query arrays", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: [] }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });

    await client.pageSubscribers({
      params: { pageLabel: "lana b/c" },
      query: { limit: 10, query: undefined, expiringWithinDays: 7 },
    }).catch(() => undefined); // response shape not under test here

    assert(calls[0] !== undefined, "Expected the SDK request");
    expect(calls[0].url).toBe(
      "http://hub/api/v1/pages/lana%20b%2Fc/subscribers?limit=10&expiringWithinDays=7",
    );
    expect(calls[0].init.method).toBe("GET");
  });

  it("keeps a colon inside a segment literal: POST /api/v2/spenders:batch needs no params", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { items: [] } }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });

    await client.spenderBatch({
      body: { fans: [{ platform: "fansly", platformUserId: "1" }] },
    } as never).catch(() => undefined); // response shape not under test here

    expect(calls[0]?.url).toBe("http://hub/api/v2/spenders:batch");
    expect(calls[0]?.init.method).toBe("POST");
  });

  it("throws a contract error when a path param is missing", async () => {
    const { impl } = fakeFetch([{ status: 200, body: {} }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });

    await expect(
      client.raw("pageSubscribers", { params: {} }),
    ).rejects.toMatchObject({ category: "contract", code: "missing_path_param" });
  });

  it("plumbs bearer auth, cookie mode, extra headers, and JSON bodies", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { ok: true } }]);
    const bearer = createKernelClient(kernelOperations, {
      baseUrl: "http://hub",
      fetch: impl,
      auth: { mode: "bearer", token: () => "sk-test" },
      headers: { "x-client-version": "sdk-test" },
    });
    await bearer.logout();
    assert(calls[0] !== undefined, "Expected the bearer request");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
    expect(headers["x-client-version"]).toBe("sdk-test");
    expect(calls[0].init.credentials).toBeUndefined();

    const { impl: impl2, calls: calls2 } = fakeFetch([{ status: 200, body: { id: 1, slug: "m", name: "M" } }]);
    const cookie = createKernelClient(kernelOperations, {
      baseUrl: "http://hub",
      fetch: impl2,
      auth: { mode: "cookie" },
    });
    await cookie.adminCreateModel({ body: { slug: "m", name: "M" } });
    assert(calls2[0] !== undefined, "Expected the cookie request");
    expect(calls2[0].init.credentials).toBe("include");
    expect((calls2[0].init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(JSON.parse(String(calls2[0].init.body))).toEqual({ slug: "m", name: "M" });
  });

  it("maps the error taxonomy from status codes and fires the auth hook", async () => {
    const grid: Array<[number, string]> = [
      [400, "validation"],
      [401, "auth"],
      [403, "auth"],
      [404, "not_found"],
      [409, "conflict"],
      [418, "http"],
      [429, "rate_limit"],
      [500, "server"],
    ];
    for (const [status, category] of grid) {
      const { impl } = fakeFetch([{
        status,
        body: { error: "some_code", message: "boom", statusCode: status },
      }]);
      const onAuthError = vi.fn();
      const client = createKernelClient(kernelOperations, {
        baseUrl: "http://hub",
        fetch: impl,
        onAuthError,
      });
      const error = await client.logout().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KernelApiError);
      expect((error as KernelApiError).category, `status ${status}`).toBe(category);
      expect((error as KernelApiError).status).toBe(status);
      expect((error as KernelApiError).code).toBe("some_code");
      expect(onAuthError).toHaveBeenCalledTimes(category === "auth" ? 1 : 0);
    }
  });

  it("categorizes network failures", async () => {
    const impl = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });
    await expect(client.logout()).rejects.toMatchObject({ category: "network" });
  });

  it("cuts off a read by the caller's signal, and never a write", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { ok: true } }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });
    const caller = new AbortController();
    // A read with a query takes its options second; one without request fields takes them first.
    await client.pageSubscribers({ params: { pageLabel: "lana" }, query: { limit: 1 } }, { signal: caller.signal }).catch(() => undefined);
    await client.me({ signal: caller.signal }).catch(() => undefined);
    // A write: the signal is not passed on.
    await client.logout().catch(() => undefined);
    const logoutWithSignal = client.logout as unknown as (options: { signal: AbortSignal }) => Promise<unknown>;
    await logoutWithSignal({ signal: caller.signal }).catch(() => undefined);
    expect(calls.map((call) => [call.init.method, call.init.signal === caller.signal])).toEqual([
      ["GET", true], ["GET", true], ["POST", false], ["POST", false],
    ]);

    const aborted = (async (_url: string | URL | Request, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const cut = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: aborted });
    await expect(cut.me({ signal: AbortSignal.abort() })).rejects.toMatchObject({ category: "network", code: "aborted" });
  });

  it("validates the response against the contract and returns the parsed value", async () => {
    const { impl } = fakeFetch([{ status: 200, body: { ok: true } }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });
    await expect(client.logout()).resolves.toEqual({ ok: true });

    const { impl: badImpl } = fakeFetch([{ status: 200, body: { ok: "yep" } }]);
    const badClient = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: badImpl });
    await expect(badClient.logout()).rejects.toMatchObject({
      category: "contract",
      code: "response_validation_failed",
    });
  });

  it("rejects undeclared success statuses", async () => {
    const { impl } = fakeFetch([{ status: 203, body: { ok: true } }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });
    await expect(client.logout()).rejects.toMatchObject({
      category: "contract",
      code: "undeclared_status",
    });
  });

  it("exposes no plain method for excluded operations, but raw() reaches them", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, text: "id,amount\n" }]);
    const client = createKernelClient(kernelOperations, { baseUrl: "http://hub", fetch: impl });

    for (const key of SDK_EXCLUDED_OPERATIONS) {
      expect((client as unknown as Record<string, unknown>)[key], key).toBeUndefined();
    }
    const response = await client.raw("adminOfapiCreditsLedgerCsv", { query: {} });
    expect(response.status).toBe(200);
    assert(calls[0] !== undefined, "Expected the SDK request");
    expect(calls[0].url).toBe("http://hub/api/v1/admin/ofapi/credits/ledger.csv");
  });
});

import {
  streamAiFeature,
  streamAiGateway,
} from "@agency_hub_core/contracts";

function sseFetch(chunks: string[], init?: { status?: number }) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  const impl = (async () => new Response(stream, {
    status: init?.status ?? 200,
    headers: { "content-type": "text/event-stream" },
  })) as unknown as typeof fetch;
  return impl;
}

describe.each(["feature", "gateway"])("%s SSE lifecycle", (route) => {
  const delta = 'event: ai\ndata: {"type":"content_delta","text":"ok"}\n\n';

  function open(signal: AbortSignal, fetch: typeof globalThis.fetch, onFrame = () => {}, token?: () => Promise<string>) {
    const options = { baseUrl: "http://hub", fetch, ...(token ? { auth: { mode: "bearer" as const, token } } : {}) };
    const input = { signal, body: {} as never, onFrame };
    return route === "feature" ? streamAiFeature(options, { ...input, feature: "fast-reply" }) : streamAiGateway(options, input);
  }

  it("does no work for an already aborted caller", async () => {
    const signal = AbortSignal.abort();
    const add = vi.spyOn(signal, "addEventListener");
    const token = vi.fn(async () => "token");
    const fetch = vi.fn(sseFetch([]));
    const handle = open(signal, fetch, vi.fn(), token);
    handle.close();
    await expect(handle.done).resolves.toBeUndefined();
    expect(token).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("never fetches when aborted while awaiting the token", async () => {
    const caller = new AbortController();
    let provide!: (value: string) => void;
    const token = vi.fn(() => new Promise<string>((resolve) => { provide = resolve; }));
    const fetch = vi.fn(sseFetch([]));
    const handle = open(caller.signal, fetch, vi.fn(), token);
    expect(token).toHaveBeenCalledOnce();
    caller.abort();
    provide("late");
    await expect(handle.done).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("detaches the caller's listener at EOF without aborting the completed request", async () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const fetch = vi.fn(sseFetch([delta]));
    await open(caller.signal, fetch).done;
    expect(remove).toHaveBeenCalledExactlyOnceWith("abort", add.mock.calls[0]![1]);
    caller.abort();
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  });

  it.each(["json", "contract", "callback"])("cancels the reader and aborts upstream on a %s failure", async (failure) => {
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const cancel = vi.fn(async () => { throw new Error("cancel failed"); });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = failure === "callback" ? delta : "event: ai\ndata: " + (failure === "json" ? "{" : "{}") + "\n\n";
        controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel,
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
    const error = new Error("callback failed");
    const handle = open(caller.signal, fetch, () => { throw error; });
    if (failure === "json") await expect(handle.done).rejects.toBeInstanceOf(SyntaxError);
    if (failure === "contract") await expect(handle.done).rejects.toMatchObject({ category: "contract", code: "frame_validation_failed" });
    if (failure === "callback") await expect(handle.done).rejects.toBe(error);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(remove).toHaveBeenCalledWith("abort", handle.close);
  });

  it.each(["close", "abort"])("unblocks a pending read on %s even when fetch ignores the signal", async (method) => {
    const caller = new AbortController();
    let reading!: () => void;
    const started = new Promise<void>((resolve) => { reading = resolve; });
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull: reading, cancel }, { highWaterMark: 0 });
    const handle = open(caller.signal, async () => new Response(body));
    await started;
    if (method === "close") handle.close();
    else caller.abort();
    await expect(handle.done).resolves.toBeUndefined();
    handle.close();
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("stops dispatching buffered frames on close", async () => {
    const onFrame = vi.fn(() => handle.close());
    const handle = open(new AbortController().signal, sseFetch([delta + delta]), onFrame);
    await handle.done;
    expect(onFrame).toHaveBeenCalledOnce();
  });
});

describe("AI gateway stream helper (protocol conformance on a fake stream)", () => {
  it("feature stream advertises capability and accepts debug_input_v1", async () => {
    const frames: unknown[] = [];
    let requestInit: RequestInit | undefined;
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      requestInit = init;
      return sseFetch([
        'event: ai\ndata: {"type":"debug_input_v1","systemBlocks":[{"text":"system","cache":"1h"}],"userBlocks":[{"text":"user","cache":"5m"}],"contextManifest":null}\n\n',
      ])("http://unused");
    }) as unknown as typeof fetch;
    const handle = streamAiFeature(
      { baseUrl: "http://hub", fetch: impl },
      {
        feature: "fast-reply",
        body: {} as never,
        debugPromptEcho: true,
        onFrame: (frame) => frames.push(frame),
      },
    );
    await handle.done;
    expect(new Headers(requestInit?.headers).get("x-kernel-ai-capabilities")).toBe("debug-input-v1");
    expect(frames).toEqual([expect.objectContaining({ type: "debug_input_v1" })]);
  });

  it("raw gateway remains strict against debug_input_v1", async () => {
    const handle = streamAiGateway(
      { baseUrl: "http://hub", fetch: sseFetch([
        'event: ai\ndata: {"type":"debug_input_v1","systemBlocks":[{"text":"system","cache":"1h"}],"userBlocks":[{"text":"user","cache":"5m"}],"contextManifest":null}\n\n',
      ]) },
      { body: {} as never, onFrame: () => undefined },
    );
    await expect(handle.done).rejects.toMatchObject({ code: "frame_validation_failed" });
  });

  it("parses and validates event:ai frames, tolerating split chunks and heartbeats", async () => {
    const frames: unknown[] = [];
    const handle = streamAiGateway(
      {
        baseUrl: "http://hub",
        fetch: sseFetch([
          "event: ai\ndata: {\"type\":\"content_delta\",",
          "\"text\":\"hel\"}\n\n: keep-alive\n\n",
          "event: ai\ndata: {\"type\":\"content_delta\",\"text\":\"lo\"}\n\n",
          "event: ai\ndata: {\"type\":\"error\",\"code\":\"provider_stream_failed\",\"message\":\"boom\",\"retryAfterMs\":null}\n\n",
        ]),
      },
      {
        body: {} as never, // wire shape irrelevant against the fake fetch
        onFrame: (frame) => frames.push(frame),
      },
    );
    await handle.done;
    expect(frames).toEqual([
      { type: "content_delta", text: "hel" },
      { type: "content_delta", text: "lo" },
      { type: "error", code: "provider_stream_failed", message: "boom", retryAfterMs: null },
    ]);
  });

  it("rejects frames that fail the contract", async () => {
    const handle = streamAiGateway(
      { baseUrl: "http://hub", fetch: sseFetch(['event: ai\ndata: {"type":"content_delta"}\n\n']) },
      { body: {} as never, onFrame: () => undefined },
    );
    await expect(handle.done).rejects.toMatchObject({
      category: "contract",
      code: "frame_validation_failed",
    });
  });

  it("maps non-2xx openings onto the error taxonomy", async () => {
    const impl = (async () => new Response(
      JSON.stringify({ error: "gateway_disabled", message: "off", statusCode: 503 }),
      { status: 503 },
    )) as unknown as typeof fetch;
    const handle = streamAiGateway(
      { baseUrl: "http://hub", fetch: impl },
      { body: {} as never, onFrame: () => undefined },
    );
    await expect(handle.done).rejects.toMatchObject({
      category: "server",
      status: 503,
      code: "gateway_disabled",
    });
  });

  it("surfaces a 429 quota denial as rate_limit with the ledger code, not validation", async () => {
    const impl = (async () => new Response(
      JSON.stringify({ error: "quota_denied", message: "ChatMuse AI gateway daily quota exceeded", statusCode: 429 }),
      { status: 429 },
    )) as unknown as typeof fetch;
    const handle = streamAiGateway(
      { baseUrl: "http://hub", fetch: impl },
      { body: {} as never, onFrame: () => undefined },
    );
    await expect(handle.done).rejects.toMatchObject({
      category: "rate_limit",
      status: 429,
      code: "quota_denied",
      message: "ChatMuse AI gateway daily quota exceeded",
    });
  });
});
