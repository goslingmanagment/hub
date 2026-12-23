import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The client's half of the page that comes with its answers: each is taken once, waited for only while the page is still
// coming, and never in place of something newer.

const URL_A = "/api/v1/workboard/today";
const ME = "/api/v1/auth/me";
const LIVE = "/api/v1/workboard/live?wait=0";

type Got = Record<string, { status: number; body: unknown; at: number }>;
const page = globalThis as unknown as { __wb?: { got: Got }; __wbBootOpen?: boolean | undefined; __wbExpect?: string[] | undefined };
const network = vi.fn(async () => new Response("{\"from\":\"network\"}"));
let document: EventTarget & { readyState: string };
let bootFetch: (next: typeof fetch) => typeof fetch;
let consumeBootLive: () => unknown;

const comes = (url: string, body: unknown, status = 200) => {
  page.__wb!.got[url] = { status, body, at: Date.now() };
  window.dispatchEvent(new Event("wb:boot"));
};
const ask = async (url: string, init?: RequestInit) => {
  const response = await bootFetch(network as typeof fetch)(url, init);
  return { status: response.status, body: await response.json() as unknown };
};
const FROM_NETWORK = { status: 200, body: { from: "network" } };

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  network.mockClear();
  document = Object.assign(new EventTarget(), { readyState: "loading" });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", new EventTarget());
  Object.assign(page, { __wb: { got: {} }, __wbBootOpen: true, __wbExpect: [LIVE, ME, URL_A] });
  ({ bootFetch, consumeBootLive } = await import("../apps/workboard/src/shared/bootFetch.ts"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(page, { __wb: undefined, __wbBootOpen: undefined, __wbExpect: undefined });
});

it("takes an answer of the page once, then asks", async () => {
  comes(URL_A, { a: 1 });
  expect(await ask(URL_A)).toEqual({ status: 200, body: { a: 1 } });
  expect(network).not.toHaveBeenCalled();
  expect(await ask(URL_A)).toEqual(FROM_NETWORK);
});

it("waits for an answer on its way", async () => {
  const asked = ask(URL_A);
  comes(ME, {});
  await vi.advanceTimersByTimeAsync(500);
  expect(network).not.toHaveBeenCalled();
  comes(URL_A, { a: 1 });
  expect(await asked).toEqual({ status: 200, body: { a: 1 } });
});

it.each([
  ["Hub's last word", () => { page.__wbBootOpen = false; window.dispatchEvent(new Event("wb:boot")); }],
  ["the page's end, cut short", () => { document.readyState = "interactive"; document.dispatchEvent(new Event("DOMContentLoaded")); }],
  ["three seconds of silence", () => vi.advanceTimersByTimeAsync(3_000)],
])("asks for what did not come by %s", async (_what, end) => {
  const asked = ask(URL_A);
  await end();
  expect(await asked).toEqual(FROM_NETWORK);
});

it("does not wait on a plain page, nor for what the page does not promise", async () => {
  expect(await ask("/api/v1/pages")).toEqual(FROM_NETWORK);
  Object.assign(page, { __wbBootOpen: undefined, __wbExpect: undefined });
  expect(await ask(URL_A)).toEqual(FROM_NETWORK);
});

it("takes «signed out» of `me` as it is, and asks again after any other refusal", async () => {
  comes(ME, { error: "unauthorized" }, 401);
  comes(URL_A, null, 503);
  expect(await ask(ME)).toEqual({ status: 401, body: { error: "unauthorized" } });
  expect(await ask(URL_A)).toEqual(FROM_NETWORK);
});

it("drops the page's answers after a write, and those a quarter of a minute old", async () => {
  comes(URL_A, { a: 1 });
  await vi.advanceTimersByTimeAsync(15_001);
  expect(await ask(URL_A)).toEqual(FROM_NETWORK);
  comes(ME, { user: 1 });
  await ask("/api/v1/custom-orders", { method: "POST" });
  expect(await ask(ME)).toEqual(FROM_NETWORK);
});

it("lets go of a read nobody waits for any more", async () => {
  const left = new AbortController();
  const asked = ask(URL_A, { signal: left.signal });
  left.abort();
  await expect(asked).rejects.toMatchObject({ name: "AbortError" });
  expect(network).not.toHaveBeenCalled();
});

it("gives the cursor once, and none when the live door is shut", () => {
  comes(LIVE, { cursor: "c", changed: [], build: "b" });
  expect(consumeBootLive()).toEqual({ cursor: "c", changed: [], build: "b" });
  expect(consumeBootLive()).toBeNull();
  comes(LIVE, null, 404);
  expect(consumeBootLive()).toBeNull();
});
