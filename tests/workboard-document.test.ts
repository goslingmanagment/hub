import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import Fastify, { type FastifyPluginCallback, type FastifyRequest } from "../apps/runtime/node_modules/fastify/fastify.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flag = vi.hoisted(() => ({ on: true as boolean | Error }));
vi.mock("../apps/runtime/src/services/effective-config.ts", () => ({
  loadEffectiveConfigField: async (_db: unknown, _config: unknown, field: string) => {
    if (field === "workboardRows") return "off";
    if (flag.on instanceof Error) throw flag.on;
    return flag.on;
  },
}));
const { scriptLiteral, sendWorkboardDocument } = await import("../apps/runtime/src/api/workboard-document.ts");
const { isInternalRequest } = await import("../apps/runtime/src/api/internal-request.ts");

const fastifyStatic = createRequire(new URL("../apps/runtime/package.json", import.meta.url))("@fastify/static") as FastifyPluginCallback<{ root: string; serve: boolean }>;

// Workboard's page as a stream over a stand-in API: what comes first, in what order, and that nothing breaks the page.

const HTML = "<html><head><link href=\"/workboard/assets/entry.js\"></head><body><div id=\"root\"></div><script type=\"module\" async></script><!--wb-boot--></body></html>";
const MANIFEST = {
  "src/screens/shifts/entry.tsx": { file: "assets/shifts-entry.js", imports: ["index.html", "_shared.js"], css: ["assets/shifts.css"] },
  "src/screens/shifts/index.tsx": { file: "assets/journal.js", imports: ["_shared.js"] },
  "_shared.js": { file: "assets/shared.js" },
  "index.html": { file: "assets/entry.js" },
};
const TRICKY = { text: "</script><script>alert(1)</script><!-- \u2028 \u2029" };

type Answer = { status?: number; body?: unknown; until?: Promise<void> };
let answers: Record<string, Answer>;
let calls: FastifyRequest[];
let closed: string[];
/** The reads answered to the end. */
let finished: string[];
let root: string;
let port: number;
const server = Fastify({ forceCloseConnections: "idle" });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hub-wb-document-"));
  mkdirSync(join(root, ".vite"));
  writeFileSync(join(root, "index.html"), HTML);
  writeFileSync(join(root, ".vite", "manifest.json"), JSON.stringify(MANIFEST));
  await server.register(fastifyStatic, { root, serve: false });
  server.get("/api/*", async (request, reply) => {
    calls.push(request);
    reply.raw.on("close", () => { if (!reply.raw.writableEnded) closed.push(request.url); });
    reply.raw.on("finish", () => { finished.push(request.url); });
    const answer = answers[request.url.split("?")[0]!] ?? { status: 404 };
    await answer.until;
    return reply.code(answer.status ?? 200).send(answer.body ?? { url: request.url });
  });
  server.get("/workboard/*", (request, reply) => sendWorkboardDocument(server as never, { db: {} } as never, request, reply, root, "b"));
  await server.listen({ port: 0, host: "127.0.0.1" });
  port = (server.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  flag.on = true;
  calls = [];
  closed = [];
  finished = [];
  answers = {
    "/api/v1/workboard/live": { body: { cursor: "c", changed: [], build: "b" } },
    "/api/v1/auth/me": { body: { user: { role: "owner", username: "kate" } } },
    "/api/v1/workboard/nav": { body: TRICKY },
    "/api/v1/team/shift-sales": { body: { shifts: [1] } },
  };
});

const open = (url = "/workboard/shifts?week=2026-12-14", headers: Record<string, string> = { cookie: "s=1" }, method: "GET" | "HEAD" = "GET") =>
  server.inject({ method, url, headers });

/** The page's scripts run as a browser would: what the client finds in `window`. */
function run(html: string) {
  const got: Record<string, { status: number; body: unknown }> = {};
  const window = { __wbBootOpen: undefined as boolean | undefined, __wbExpect: [] as string[], dispatchEvent: () => true };
  const __wb = (url: string, status: number, body: unknown) => { got[url] = { status, body }; };
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function("window", "__wb", "Event", code!)(window, __wb, Event);
  return { got, window };
}

describe("the streamed page", () => {
  it("carries the person, the cursor read before anything, and the screen's reads", async () => {
    const page = await open();
    expect(page.statusCode).toBe(200);
    expect(page.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no",
    });
    expect(calls.map((one) => one.url).slice(0, 2)).toEqual(["/api/v1/workboard/live?wait=0", "/api/v1/auth/me"]);
    const { got, window } = run(page.body);
    const sales = "/api/v1/team/shift-sales?days=7&until=2026-12-20&with=numbers";
    expect(got).toEqual({
      "/api/v1/workboard/live?wait=0": { status: 200, body: { cursor: "c", changed: [], build: "b" } },
      "/api/v1/auth/me": { status: 200, body: { user: { role: "owner", username: "kate" } } },
      "/api/v1/workboard/nav": { status: 200, body: TRICKY },
      [sales]: { status: 200, body: { shifts: [1] } },
    });
    expect(window.__wbExpect).toEqual(["/api/v1/workboard/live?wait=0", "/api/v1/auth/me", "/api/v1/workboard/nav", sales]);
    expect(window.__wbBootOpen).toBe(false);
    expect(page.body.endsWith("</body></html>")).toBe(true);
  });

  it("preloads the screen's chunks once each, not the entry the page names", async () => {
    const { body } = await open();
    expect([...body.matchAll(/<link rel="(\w+)"[^>]*href="([^"]+)">/g)].map((one) => one.slice(1))).toEqual([
      ["modulepreload", "/workboard/assets/shifts-entry.js"], ["preload", "/workboard/assets/shifts.css"], ["modulepreload", "/workboard/assets/shared.js"],
      ["modulepreload", "/workboard/assets/journal.js"],
    ]);
    expect(body.indexOf("shifts-entry.js")).toBeLessThan(body.indexOf("</head>"));
  });

  it("asks as the person: their cookie and address, marked as Hub's own", async () => {
    await open("/workboard/shifts", { cookie: "s=1", host: "workboard.test", "x-forwarded-for": "10.0.0.7", "user-agent": "UA", authorization: "Bearer x", "x-other": "1" });
    expect(calls).toHaveLength(4);
    for (const { headers } of calls) {
      expect(headers).toMatchObject({ cookie: "s=1", host: "workboard.test", "x-forwarded-for": "10.0.0.7", "user-agent": "UA" });
      expect(headers.authorization).toBeUndefined();
      expect(headers["x-other"]).toBeUndefined();
      expect(isInternalRequest(headers)).toBe(true);
    }
  });

  it("sends the page itself before any answer is ready", async () => {
    let release = () => {};
    answers["/api/v1/workboard/live"]!.until = new Promise((resolve) => { release = resolve; });
    const response = await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: "s=1" } });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("window.__wbBootOpen=true");
    expect(first).toContain("<div id=\"root\"></div>");
    expect(first).not.toContain("__wb(");
    release();
    let rest = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) rest += new TextDecoder().decode(part.value);
    expect(run(first + rest).got["/api/v1/auth/me"]?.status).toBe(200);
  });

  it("says «signed out» whole and reads nothing more", async () => {
    answers["/api/v1/auth/me"] = { status: 401, body: { error: "unauthorized" } };
    const { got } = run((await open()).body);
    expect(got["/api/v1/auth/me"]).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(calls).toHaveLength(2);
  });

  it("goes on without the live door and names a refusal without its words", async () => {
    answers["/api/v1/workboard/live"] = { status: 404, body: { error: "Not Found" } };
    answers["/api/v1/team/shift-sales"] = { status: 403, body: { message: "secret" } };
    const { body } = await open();
    const { got } = run(body);
    expect(got["/api/v1/workboard/live?wait=0"]).toEqual({ status: 404, body: null });
    expect(Object.entries(got).find(([url]) => url.includes("shift-sales"))?.[1]).toEqual({ status: 403, body: null });
    expect(got["/api/v1/workboard/nav"]?.status).toBe(200);
    expect(body).not.toContain("secret");
  });

  it("comes without the live cursor on the «Отчёт» board, which has nobody to take it", async () => {
    answers["/api/v1/shift-reports/current"] = {};
    const { got, window } = run((await open("/workboard/report")).body);
    expect(calls.map((one) => one.url)).toEqual(["/api/v1/auth/me", "/api/v1/shift-reports/current"]);
    expect(Object.keys(got)).toEqual(window.__wbExpect);
  });

  it("ends whole in time when a read hangs, and leaves that read going for the tab to join", async () => {
    let release = () => {};
    answers["/api/v1/team/shift-sales"]!.until = new Promise((resolve) => { release = resolve; });
    const began = Date.now();
    // Over a connection, as a tab opens it: its page has ended well, so nothing says «the person left».
    const body = await (await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: "s=1", connection: "close" } })).text();
    expect(Date.now() - began).toBeLessThan(2_500);
    expect(body.endsWith("</body></html>")).toBe(true);
    const { got, window } = run(body);
    expect(got["/api/v1/workboard/nav"]?.status).toBe(200);
    expect(Object.keys(got).filter((url) => url.includes("shift-sales"))).toEqual([]);
    expect(window.__wbBootOpen).toBe(false);
    release();
    await vi.waitFor(() => expect(finished).toContain(calls.find((one) => one.url.includes("shift-sales"))!.url));
    expect(closed).toEqual([]);
  });

  it("begins no further read once the page has ended", async () => {
    let release = () => {};
    answers["/api/v1/auth/me"]!.until = new Promise((resolve) => { release = resolve; });
    const { body } = await open();
    expect(body.endsWith("</body></html>")).toBe(true);
    release();
    await vi.waitFor(() => expect(finished).toContain("/api/v1/auth/me"));
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(calls).toHaveLength(2);
  });

  it.each([["says a document", "document"], ["does not say", ""]])("is sent to a browser that %s", async (_what, dest) => {
    const { body } = await open("/workboard/shifts", { cookie: "s=1", "sec-fetch-dest": dest });
    expect(run(body).got["/api/v1/auth/me"]?.status).toBe(200);
  });

  it("stops reading when the tab is closed", async () => {
    answers["/api/v1/auth/me"]!.until = new Promise(() => undefined);
    const tab = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: "s=1" }, signal: tab.signal });
    await response.body!.getReader().read();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    tab.abort();
    await vi.waitFor(() => expect(closed).toEqual(["/api/v1/auth/me"]), { timeout: 1_000 });
    expect(calls).toHaveLength(2);
  });
});

describe("the plain page", () => {
  it.each([
    ["a frame", "/workboard/frame/report", { cookie: "s=1" }, "GET"],
    ["a preview", "/workboard/preview/1", { cookie: "s=1" }, "GET"],
    ["HEAD", "/workboard/shifts", { cookie: "s=1" }, "HEAD"],
    ["the browser's prefetch", "/workboard/shifts", { cookie: "s=1", "sec-purpose": "prefetch" }, "GET"],
    ["a script's fetch", "/workboard/shifts", { cookie: "s=1", "sec-fetch-dest": "empty" }, "GET"],
    ["somebody's frame around it", "/workboard/shifts", { cookie: "s=1", "sec-fetch-dest": "iframe" }, "GET"],
    ["nobody signed in", "/workboard/shifts", {}, "GET"],
  ] as const)("is sent for %s", async (_what, url, headers, method) => {
    const page = await open(url, headers, method);
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe(method === "HEAD" ? "" : HTML);
    expect(page.headers["cache-control"]).toBe("public, max-age=0");
    expect(calls).toHaveLength(0);
  });

  it.each([["is off", false], ["cannot be read", new Error("the database is away")]])("is sent while the switch %s", async (_what, on) => {
    flag.on = on;
    expect((await open()).body).toBe(HTML);
    expect(calls).toHaveLength(0);
  });
});

it("writes JSON that no script can end early", () => {
  const literal = scriptLiteral(JSON.stringify(TRICKY));
  expect(literal).not.toMatch(/[<\u2028\u2029]/);
  expect(literal).toContain("\\u003c/script>");
  expect(literal).toContain("\\u2028 \\u2029");
  expect(JSON.parse(literal)).toEqual(TRICKY);
});
