import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type * as AnthropicProviderModule from "../apps/runtime/src/services/ai-gateway-anthropic-provider.ts";
import {
  MEDIA_DESCRIBE_DEFAULT_MODEL,
  MEDIA_DESCRIBE_MAX_TOKENS,
  MEDIA_DESCRIPTION_MAX_CHARS,
  buildMediaDescribeRequest,
  classifyMediaDescribeFailure,
  classifyMediaDescribeResponse,
  createPageProxyMediaDescribeClientFactory,
  createPoolMediaDescribeClientFactory,
  describeMedia,
  estimateImageTokens,
  estimateMediaDescribeReserveMicroUsd,
  type MediaDescribeClient,
  type MediaDescribeProviderMessage,
} from "../apps/runtime/src/services/ai-media-describe/describer.ts";
import {
  anthropicPoolOutOfCreditError,
  isAnthropicPoolNoEnabledAccountError,
  type AiProviderAccountCandidate,
  type AnthropicAccountPool,
} from "../apps/runtime/src/services/ai-provider-account-pool.ts";

// Each account's single-shot client answers what a test scripts for its key;
// nothing reaches the network.
const accountAnswers = vi.hoisted(() => new Map<string, () => unknown>());
vi.mock("../apps/runtime/src/services/ai-gateway-anthropic-provider.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof AnthropicProviderModule>()),
  createPageProxyAnthropicSingleShotClient: (apiKey: string) => ({
    async create() {
      const answer = accountAnswers.get(apiKey);
      if (!answer) throw new Error(`no answer scripted for ${apiKey}`);
      return answer();
    },
    async release() {},
  }),
}));

// The SDK is a runtime-package dependency (and import-banned outside the
// gateway provider); resolve it the way the runtime does, only to build errors.
// The ESM entry, so the error classes are the ones the runtime's import sees.
interface AnthropicErrorClasses {
  APIConnectionError: new (options: { cause?: Error }) => Error;
  APIConnectionTimeoutError: new () => Error;
  APIError: { generate(status: number, body: unknown, message: string, headers: Headers): Error };
}
const Anthropic = (await import(
  pathToFileURL(path.resolve("apps/runtime/node_modules/@anthropic-ai/sdk/index.mjs")).href
) as { default: AnthropicErrorClasses }).default;

const MODEL = MEDIA_DESCRIBE_DEFAULT_MODEL;
const PROXY = { url: "socks5://proxy.example:1080", username: "u", password: "p" };

function message(overrides: Partial<MediaDescribeProviderMessage> = {}): MediaDescribeProviderMessage {
  return {
    id: "msg_1",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "A mirror selfie of a person in a grey hoodie holding a phone." }],
    usage: { input_tokens: 1500, output_tokens: 20 },
    ...overrides,
  };
}

function scriptedClient(steps: Array<MediaDescribeProviderMessage | Error>) {
  const requests: unknown[] = [];
  const client: MediaDescribeClient = {
    async create(request) {
      requests.push(request);
      const step = steps.shift();
      if (!step) throw new Error("unexpected extra provider call");
      if (step instanceof Error) throw step;
      return step;
    },
    release: vi.fn(),
  };
  return { client, requests };
}

function connectError() {
  const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  return new Anthropic.APIConnectionError({ cause });
}

function apiError(status: number) {
  return Anthropic.APIError.generate(status, { error: { type: "x", message: "m" } }, "m", new Headers());
}

// What Anthropic answers an account out of credit (seen on 2026-10-30 and 11-01).
const LOW_CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
function creditRefusal() {
  return Anthropic.APIError.generate(
    400,
    { type: "error", error: { type: "invalid_request_error", message: LOW_CREDIT } },
    LOW_CREDIT,
    new Headers(),
  );
}

describe("media describer request", () => {
  it("sends one base64 JPEG, no URL, thinking disabled, no sampling params", () => {
    const request = buildMediaDescribeRequest(MODEL, "QUJD");
    expect(request).toMatchObject({
      model: "claude-sonnet-5",
      max_tokens: MEDIA_DESCRIBE_MAX_TOKENS,
      thinking: { type: "disabled" },
    });
    expect(request).not.toHaveProperty("temperature");
    const serialized = JSON.stringify(request);
    expect(serialized).not.toMatch(/https?:\/\//);
    expect(request.messages[0].content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "QUJD" },
    });
  });

  it("estimates reserve cost from image tokens and never below the real bill", () => {
    expect(estimateImageTokens(1024, 683)).toBe(37 * 25);
    const reserve = estimateMediaDescribeReserveMicroUsd(MODEL, { width: 1024, height: 1024 });
    const realWorst = classifyMediaDescribeResponse(MODEL, message({
      usage: { input_tokens: estimateImageTokens(1024, 1024) + 300, output_tokens: MEDIA_DESCRIBE_MAX_TOKENS },
    })).usage.costMicroUsd;
    expect(reserve).toBeGreaterThanOrEqual(realWorst);
    expect(reserve).toBeLessThan(10_000);
  });
});

describe("media describer response classification", () => {
  it("returns a clamped, whitespace-normalized description", () => {
    const long = `${"A cat sitting on a sunny windowsill ".repeat(20)}`;
    const outcome = classifyMediaDescribeResponse(MODEL, message({ content: [{ type: "text", text: `  ${long}\n` }] }));
    expect(outcome.kind).toBe("described");
    if (outcome.kind !== "described") return;
    expect(outcome.description.length).toBeLessThanOrEqual(MEDIA_DESCRIPTION_MAX_CHARS);
    expect(outcome.description).not.toMatch(/\s{2,}/);
    expect(outcome.usage.costMicroUsd).toBeGreaterThan(0);
  });

  it.each([
    ["provider refusal", message({ stop_reason: "refusal", content: [] }), "provider_refusal"],
    ["sentinel", message({ content: [{ type: "text", text: "UNAVAILABLE" }] }), "unavailable_sentinel"],
    ["sentinel with tail", message({ content: [{ type: "text", text: "Unavailable." }] }), "unavailable_sentinel"],
    ["empty answer", message({ content: [{ type: "text", text: "   " }] }), "empty"],
    ["a refusal in words", message({ content: [{ type: "text", text: "I can't describe this image, as it depicts explicit content." }] }), "declined_text"],
    ["a refusal in words (cannot)", message({ content: [{ type: "text", text: "I cannot help with this image." }] }), "declined_text"],
    ["an apology", message({ content: [{ type: "text", text: "Sorry, I am unable to describe this." }] }), "declined_text"],
  ])("treats %s as a terminal refusal", (_label, response, reason) => {
    expect(classifyMediaDescribeResponse(MODEL, response)).toMatchObject({ kind: "refused", reason });
  });

  it.each(["max_tokens", "length"] as const)("treats an answer cut at the output cap (%s) as truncated, not a safety refusal", (stopReason) => {
    const outcome = classifyMediaDescribeResponse(MODEL, message({
      stop_reason: stopReason,
      content: [{ type: "text", text: "A mirror selfie of a person in a" }],
    }));
    expect(outcome).toMatchObject({ kind: "truncated", stopReason });
    expect(outcome).not.toHaveProperty("description");
  });

  it("keeps descriptions that merely start with I-words or a non-refusal apology", () => {
    for (const text of [
      "Image of a sunset over the sea.",
      "Icons of three apps on a phone screen.",
      "Sorry, this photo is too dark and blurry to make out details.",
    ]) {
      expect(classifyMediaDescribeResponse(MODEL, message({ content: [{ type: "text", text }] }))).toMatchObject({ kind: "described" });
    }
  });

  it.each([
    ["UNAVAILABLE: unclear_image", "unclear_image"],
    ["Unavailable: CONTENT_RESTRICTED.", "content_restricted"],
    ["UNAVAILABLE", "unspecified"],
    ["UNAVAILABLE: unknown_code", "unspecified"],
    ["UNAVAILABLE: unclear_image https://example.test/private?Signature=secret", "unspecified"],
  ])("keeps the bounded reason for %s without treating it as a description", (text, detail) => {
    const outcome = classifyMediaDescribeResponse(MODEL, message({ content: [{ type: "text", text }] }));
    expect(outcome).toMatchObject({ kind: "refused", reason: "unavailable_sentinel", detail, providerCategory: null });
    expect(outcome).not.toHaveProperty("description");
    expect(JSON.stringify(outcome)).not.toContain("Signature");
  });

  it("keeps only known provider refusal categories, with the provider refusal taking precedence", () => {
    const response = message({
      stop_reason: "refusal",
      stop_details: { category: "general_harms" },
      content: [{ type: "text", text: "UNAVAILABLE: unclear_image" }],
    });
    expect(classifyMediaDescribeResponse(MODEL, response)).toMatchObject({
      kind: "refused", reason: "provider_refusal", detail: "unspecified", providerCategory: "general_harms",
    });
    for (const category of [null, "future_category", "https://example.test/private?Signature=secret"]) {
      const outcome = classifyMediaDescribeResponse(MODEL, { ...response, stop_details: { category } });
      expect(outcome).toMatchObject({ providerCategory: null });
      expect(JSON.stringify(outcome)).not.toContain("Signature");
    }
    expect(classifyMediaDescribeResponse(MODEL, { ...response, stop_reason: "end_turn" }))
      .toMatchObject({ detail: "unclear_image", providerCategory: null });
  });
});

describe("media describer failure classification", () => {
  it("never retries a timeout or a drop after send", () => {
    expect(classifyMediaDescribeFailure(new Anthropic.APIConnectionTimeoutError())).toEqual({
      kind: "outcome_unknown",
      errorCode: "provider_timeout",
    });
    expect(classifyMediaDescribeFailure(new Anthropic.APIConnectionError({ cause: new Error("socket hang up") })))
      .toMatchObject({ kind: "outcome_unknown" });
  });

  it("retries a connect failure, 429 and 529", () => {
    expect(classifyMediaDescribeFailure(connectError())).toMatchObject({ kind: "retryable" });
    expect(classifyMediaDescribeFailure(apiError(429))).toMatchObject({ kind: "retryable", httpStatus: 429 });
    expect(classifyMediaDescribeFailure(apiError(529))).toMatchObject({ kind: "retryable", httpStatus: 529 });
  });

  it("stops the account lane on 401/403 and fails other rejections", () => {
    expect(classifyMediaDescribeFailure(apiError(401))).toMatchObject({ kind: "account_stop", httpStatus: 401 });
    expect(classifyMediaDescribeFailure(apiError(403))).toMatchObject({ kind: "account_stop", httpStatus: 403 });
    expect(classifyMediaDescribeFailure(apiError(400))).toMatchObject({ kind: "failed", httpStatus: 400 });
  });

  it("waits out a credit refusal instead of failing the image", () => {
    expect(classifyMediaDescribeFailure(creditRefusal())).toEqual({
      kind: "account_unavailable",
      errorCode: "provider_billing",
      httpStatus: 400,
    });
    // The pool's own refusal: every account out, no probe due, nothing sent.
    expect(classifyMediaDescribeFailure(anthropicPoolOutOfCreditError())).toEqual({
      kind: "account_unavailable",
      errorCode: "provider_billing",
      httpStatus: null,
    });
  });

  it("waits for a working key when the pool offers no account at all", async () => {
    // Every enabled account invalid (a revoked key, a disabled organization):
    // nothing is sent, the image waits at $0 like a credit refusal.
    const pool: AnthropicAccountPool = {
      labels: ["main"],
      ensureRegistered: async () => undefined,
      invalidate: () => undefined,
      canServe: async () => false,
      candidates: async () => [],
      reportRefusal: vi.fn(async () => undefined),
      reportServed: vi.fn(async () => undefined),
    };
    const outcome = await describeMedia({
      model: MODEL,
      jpegBase64: "QUJD",
      proxy: PROXY,
      clientFactory: createPoolMediaDescribeClientFactory(pool),
      sleep: async () => undefined,
    });
    expect(outcome).toEqual({
      kind: "account_unavailable",
      errorCode: "provider_billing",
      httpStatus: null,
      providerAccountId: null,
    });
  });

  it("stops the account lane when Anthropic disabled the organization (a 400)", () => {
    expect(classifyMediaDescribeFailure(disabledOrganization())).toEqual({ kind: "account_stop", errorCode: "provider_auth", httpStatus: 400 });
  });
});

function disabledOrganization() {
  return Anthropic.APIError.generate(
    400,
    { type: "error", error: { type: "invalid_request_error", message: "This organization has been disabled." } },
    "This organization has been disabled.",
    new Headers(),
  );
}

function unknownKey() {
  return Anthropic.APIError.generate(
    401,
    { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
    "invalid x-api-key",
    new Headers(),
  );
}

function modelDisabledForWorkspace() {
  const text = "Access to this model is disabled for this workspace.";
  return Anthropic.APIError.generate(403, { type: "error", error: { type: "permission_error", message: text } }, text, new Headers());
}

function poolOf(accounts: AiProviderAccountCandidate[]) {
  return {
    labels: accounts.map((account) => account.label),
    ensureRegistered: async () => undefined,
    invalidate: () => undefined,
    canServe: vi.fn(async () => accounts.length > 0),
    candidates: vi.fn(async () => accounts),
    reportRefusal: vi.fn(async () => undefined),
    reportServed: vi.fn(async () => undefined),
  } satisfies AnthropicAccountPool;
}

const MAIN = { id: 1, label: "main", apiKey: "sk-main" };
const SECOND = { id: 2, label: "second", apiKey: "sk-second" };

describe("media describer over the account pool", () => {
  async function failureOf(pool: AnthropicAccountPool) {
    const client = createPoolMediaDescribeClientFactory(pool)(PROXY);
    return await client.create(buildMediaDescribeRequest(MODEL, "QUJD")).then(
      () => { throw new Error("the call should fail"); },
      (error: unknown) => error,
    );
  }

  it("waits for the pool, not stops the lane, when its only account's organization is disabled (a 400)", async () => {
    accountAnswers.clear();
    accountAnswers.set("sk-main", () => { throw disabledOrganization(); });
    const pool = poolOf([MAIN]);

    const failure = await failureOf(pool);

    expect(pool.reportRefusal).toHaveBeenCalledWith(MAIN, "key_invalid", { providerHttpStatus: 400 });
    expect(isAnthropicPoolNoEnabledAccountError(failure)).toBe(true);
    expect(classifyMediaDescribeFailure(failure)).toEqual({ kind: "account_unavailable", errorCode: "provider_billing", httpStatus: 400 });
  });

  it("waits for the pool when the last account's key is unknown (a 401)", async () => {
    accountAnswers.clear();
    accountAnswers.set("sk-main", () => { throw creditRefusal(); });
    accountAnswers.set("sk-second", () => { throw unknownKey(); });
    const pool = poolOf([MAIN, SECOND]);

    const outcome = await describeMedia({
      model: MODEL,
      jpegBase64: "QUJD",
      proxy: PROXY,
      clientFactory: createPoolMediaDescribeClientFactory(pool),
      sleep: async () => undefined,
    });

    expect(pool.reportRefusal).toHaveBeenCalledWith(MAIN, "credit_exhausted", { providerHttpStatus: 400 });
    expect(pool.reportRefusal).toHaveBeenCalledWith(SECOND, "key_invalid", { providerHttpStatus: 401 });
    expect(outcome).toEqual({ kind: "account_unavailable", errorCode: "provider_billing", httpStatus: 401, providerAccountId: null });
  });

  it("calls a failure of the pool's own read before any request pre-send; once the request may have left it is outcome_unknown", async () => {
    accountAnswers.clear();
    const sent = vi.fn(() => message());
    accountAnswers.set("sk-main", sent);
    const pool = poolOf([MAIN]);
    const describe = () => describeMedia({
      model: MODEL,
      jpegBase64: "QUJD",
      proxy: PROXY,
      clientFactory: createPoolMediaDescribeClientFactory(pool),
      sleep: async () => undefined,
    });
    // The database behind the pool (its read, or a probe claim) is down: a
    // refused connection must not read as the provider's proxy being down.
    for (const dbError of [
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
      new Error("canceling statement due to statement timeout"),
    ]) {
      pool.candidates.mockRejectedValueOnce(dbError);
      expect(await describe()).toEqual({ kind: "pre_send_error", errorCode: "internal_error", providerAccountId: null });
    }
    expect(pool.candidates).toHaveBeenCalledTimes(2);
    expect(sent).not.toHaveBeenCalled();
    expect(pool.reportRefusal).not.toHaveBeenCalled();

    // The pool's own answers keep their meaning.
    pool.candidates.mockRejectedValueOnce(anthropicPoolOutOfCreditError());
    expect(await describe()).toEqual({ kind: "account_unavailable", errorCode: "provider_billing", httpStatus: null, providerAccountId: null });
    expect(sent).not.toHaveBeenCalled();

    // The same error from the provider's call: it may have been processed.
    accountAnswers.set("sk-main", () => { throw new Error("canceling statement due to statement timeout"); });
    expect(await describe()).toEqual({ kind: "outcome_unknown", errorCode: "provider_unknown_failure", providerAccountId: null });
  });

  it("still stops the lane on a 403 that is not the account's (a model disabled for the workspace)", async () => {
    accountAnswers.clear();
    accountAnswers.set("sk-main", () => { throw modelDisabledForWorkspace(); });
    const pool = poolOf([MAIN, SECOND]);

    const failure = await failureOf(pool);

    expect(pool.reportRefusal).not.toHaveBeenCalled();
    expect(classifyMediaDescribeFailure(failure)).toEqual({ kind: "account_stop", errorCode: "provider_permission", httpStatus: 403 });
  });
});

describe("media describer on its own key (ANTHROPIC_MEDIA_API_KEY)", () => {
  it.each([
    ["a disabled organization (400)", disabledOrganization, 400],
    ["an unknown key (401)", unknownKey, 401],
  ])("stops the lane on %s: there is no other account to wait for", async (_name, error, httpStatus) => {
    accountAnswers.clear();
    accountAnswers.set("sk-media", () => { throw error(); });

    const outcome = await describeMedia({
      model: MODEL,
      jpegBase64: "QUJD",
      proxy: PROXY,
      clientFactory: createPageProxyMediaDescribeClientFactory("sk-media"),
      sleep: async () => undefined,
    });

    expect(outcome).toEqual({ kind: "account_stop", errorCode: "provider_auth", httpStatus });
  });
});

describe("describeMedia retry policy", () => {
  it("retries at most twice, only after proven non-processing", async () => {
    const { client, requests } = scriptedClient([apiError(529), connectError(), message()]);
    const outcome = await describeMedia({
      model: MODEL,
      jpegBase64: "QUJD",
      proxy: PROXY,
      clientFactory: () => client,
      sleep: async () => undefined,
    });
    expect(outcome.kind).toBe("described");
    expect(requests).toHaveLength(3);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("gives up after two retries", async () => {
    const { client, requests } = scriptedClient([apiError(429), apiError(429), apiError(429)]);
    const outcome = await describeMedia({ model: MODEL, jpegBase64: "QUJD", proxy: PROXY, clientFactory: () => client, sleep: async () => undefined });
    expect(outcome).toMatchObject({ kind: "retryable" });
    expect(requests).toHaveLength(3);
  });

  it("sends exactly once on a refusal or a timeout", async () => {
    for (const step of [
      message({ stop_reason: "refusal", content: [] }),
      message({ content: [{ type: "text", text: "UNAVAILABLE: unclear_image" }] }),
      message({ content: [{ type: "text", text: "UNAVAILABLE: content_restricted" }] }),
      new Anthropic.APIConnectionTimeoutError(),
      // The pool has already asked every account.
      creditRefusal(),
    ]) {
      const { client, requests } = scriptedClient([step]);
      await describeMedia({ model: MODEL, jpegBase64: "QUJD", proxy: PROXY, clientFactory: () => client, sleep: async () => undefined });
      expect(requests).toHaveLength(1);
    }
  });
});
