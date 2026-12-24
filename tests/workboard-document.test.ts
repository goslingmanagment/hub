import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { AddressInfo } from "node:net";

import Fastify, { type FastifyPluginCallback, type FastifyRequest } from "../apps/runtime/node_modules/fastify/fastify.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type * as AuthModule from "../apps/runtime/src/services/auth.ts";

interface Rows {
  first: object;
  rest: { over: Promise<unknown>; soFar: () => object } | null;
}
const reads = vi.hoisted(() => ({ principal: null as unknown, rows: (): Promise<Rows> => Promise.reject(new Error("not set")) }));
vi.mock("../apps/runtime/src/services/auth.ts", async (original) => ({
  ...(await original<typeof AuthModule>()),
  authenticateSessionToken: async () => {
    if (reads.principal instanceof Error) throw reads.principal;
    return reads.principal;
  },
}));
vi.mock("../apps/runtime/src/workboard/reader.ts", () => ({ wbReaderOf: async () => ({}) }));
vi.mock("../apps/runtime/src/workboard/snapshot.ts", () => ({ readSnapshotRows: () => reads.rows() }));
const { scriptLiteral, sendWorkboardDocument } = await import("../apps/runtime/src/api/workboard-document.ts");
const { isInternalRequest } = await import("../apps/runtime/src/api/internal-request.ts");

const requireRuntime = createRequire(new URL("../apps/runtime/package.json", import.meta.url));
const fastifyStatic = requireRuntime("@fastify/static") as FastifyPluginCallback<{ root: string; serve: boolean }>;
const fastifyCookie = requireRuntime("@fastify/cookie") as FastifyPluginCallback;

// Workboard's page as a stream over a stand-in API: what comes first, in what order, and that nothing breaks the page.

const ENTRY = "<script type=\"module\" crossorigin src=\"/workboard/assets/entry.js\"></script>";
const HTML = `<html><head><title>W</title></head><body><div id="root"></div>${ENTRY}<!--wb-boot--></body></html>`;
const MANIFEST = {
  "src/screens/shifts/entry.tsx": { file: "assets/shifts-entry.js", imports: ["index.html", "_shared.js"], css: ["assets/shifts.css"] },
  "src/screens/shifts/index.tsx": { file: "assets/journal.js", imports: ["_shared.js"] },
  "_shared.js": { file: "assets/shared.js" },
  "index.html": { file: "assets/entry.js" },
};
const TRICKY = { text: "</script><script>alert(1)</script><!-- \u2028 \u2029" };
const ME = { user: { role: "owner", username: "kate" } };

type Answer = { status?: number; body?: unknown; until?: Promise<void> };
let answers: Record<string, Answer>;
let calls: FastifyRequest[];
let closed: string[];
let root: string;
let port: number;
const server = Fastify({ forceCloseConnections: "idle" });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hub-wb-document-"));
  mkdirSync(join(root, ".vite"));
  writeFileSync(join(root, "index.html"), HTML);
  writeFileSync(join(root, ".vite", "manifest.json"), JSON.stringify(MANIFEST));
  await server.register(fastifyCookie);
  await server.register(fastifyStatic, { root, serve: false });
  server.get("/api/*", async (request, reply) => {
    calls.push(request);
    reply.raw.on("close", () => { if (!reply.raw.writableEnded) closed.push(request.url); });
    const answer = answers[request.url] ?? { status: 404 };
    await answer.until;
    return reply.code(answer.status ?? 200).send(answer.body ?? {});
  });
  server.get("/workboard/*", (request, reply) => sendWorkboardDocument(server as never, { db: {} } as never, request, reply, root, "b"));
  await server.listen({ port: 0, host: "127.0.0.1" });
  port = (server.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const SESSION = "agency_hub_core_session=1";
beforeEach(() => {
  reads.principal = { user: { id: 1, role: "owner" } };
  reads.rows = async () => ({ first: { rows: [TRICKY], cursor: "c", build: "b" }, rest: null });
  calls = [];
  closed = [];
  answers = { "/api/v1/auth/me": { body: ME }, "/api/v1/workboard/nav": { body: TRICKY } };
});

const open = (url = "/workboard/shifts?week=2026-12-14", headers: Record<string, string> = { cookie: SESSION }, method: "GET" | "HEAD" = "GET") =>
  server.inject({ method, url, headers });

const scriptOf = (html: string, id: string) => {
  const [, json] = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`).exec(html) ?? [];
  return json === undefined ? null : JSON.parse(json) as unknown;
};
const snapshotOf = (html: string) => scriptOf(html, "wb-snapshot");

describe("the page with its snapshot", () => {
  it("carries the person, the menu and the rows before the code that draws them", async () => {
    const page = await open();
    expect(page.statusCode).toBe(200);
    expect(page.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no",
    });
    expect(snapshotOf(page.body)).toEqual({ v: 1, me: ME, nav: TRICKY, rows: [TRICKY], cursor: "c", build: "b" });
    expect(page.body.indexOf("wb-snapshot")).toBeLessThan(page.body.indexOf(ENTRY));
    expect(page.body.endsWith("</body></html>")).toBe(true);
  });

  it("preloads the screen's chunks once each, and not the entry again", async () => {
    const { body } = await open();
    expect([...body.matchAll(/<link rel="(\w+)"[^>]*href="([^"]+)">/g)].map((one) => one.slice(1))).toEqual([
      ["modulepreload", "/workboard/assets/entry.js"],
      ["modulepreload", "/workboard/assets/shifts-entry.js"], ["preload", "/workboard/assets/shifts.css"], ["modulepreload", "/workboard/assets/shared.js"],
      ["modulepreload", "/workboard/assets/journal.js"],
    ]);
    expect(body.indexOf("shifts-entry.js")).toBeLessThan(body.indexOf("</head>"));
  });

  it("does not hold the first screen for what stands behind it", async () => {
    let release = () => {};
    const waited = new Promise<void>((resolve) => { release = resolve; });
    reads.rows = async () => ({ first: { rows: [], rest: [{ kind: "custom" }] }, rest: { over: waited, soFar: () => ({ rows: [TRICKY], sets: [{ kind: "custom" }] }) } });
    const response = await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: SESSION } });
    const reader = response.body!.getReader();
    let html = "";
    while (!html.includes(ENTRY)) html += new TextDecoder().decode((await reader.read()).value);
    expect(snapshotOf(html)).toMatchObject({ rest: [{ kind: "custom" }] });
    expect(html).not.toContain("wb-rest");
    release();
    for (let part = await reader.read(); !part.done; part = await reader.read()) html += new TextDecoder().decode(part.value);
    expect(scriptOf(html, "wb-rest")).toEqual({ rows: [TRICKY], sets: [{ kind: "custom" }] });
    expect(html.endsWith("</body></html>")).toBe(true);
  });

  it.each([
    ["is late", () => new Promise(() => undefined)], ["broke off", () => Promise.reject(new Error("away"))],
  ])("sends what is read of the rows behind it when their reading %s", async (_what, over) => {
    reads.rows = async () => ({ first: { rows: [], rest: [{ kind: "custom" }, { kind: "pot" }] }, rest: { over: over(), soFar: () => ({ rows: [TRICKY], sets: [{ kind: "custom" }] }) } });
    const { body } = await open();
    expect(scriptOf(body, "wb-rest")).toEqual({ rows: [TRICKY], sets: [{ kind: "custom" }] });
    expect(body.endsWith("</body></html>")).toBe(true);
  });

  it("is the same page to a browser that takes brotli", async () => {
    const packed = await open("/workboard/shifts", { cookie: SESSION, "accept-encoding": "gzip, br" });
    expect(packed.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(packed.rawPayload).toString()).toBe((await open("/workboard/shifts")).body);
  });

  it("asks as the person: their cookie and address, marked as Hub's own", async () => {
    await open("/workboard/shifts", { cookie: SESSION, host: "workboard.test", "x-forwarded-for": "10.0.0.7", "user-agent": "UA", authorization: "Bearer x", "x-other": "1" });
    expect(calls.map((one) => one.url).sort()).toEqual(["/api/v1/auth/me", "/api/v1/workboard/nav"]);
    for (const { headers } of calls) {
      expect(headers).toMatchObject({ cookie: SESSION, host: "workboard.test", "x-forwarded-for": "10.0.0.7", "user-agent": "UA" });
      expect(headers.authorization).toBeUndefined();
      expect(headers["x-other"]).toBeUndefined();
      expect(isInternalRequest(headers)).toBe(true);
    }
  });

  it("sends the page itself before any answer is ready", async () => {
    let release = () => {};
    answers["/api/v1/auth/me"]!.until = new Promise((resolve) => { release = resolve; });
    const response = await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: SESSION } });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("<div id=\"root\"></div>");
    expect(first).not.toContain("wb-snapshot");
    release();
    let rest = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) rest += new TextDecoder().decode(part.value);
    expect(snapshotOf(first + rest)).toMatchObject({ me: ME });
  });

  it("says «signed out», whether the session is dead or died on the way", async () => {
    answers["/api/v1/auth/me"] = { status: 401 };
    expect(snapshotOf((await open()).body)).toEqual({ v: 1, me: null, build: "b" });
    reads.principal = null;
    calls = [];
    expect(snapshotOf((await open()).body)).toEqual({ v: 1, me: null, build: "b" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["the menu is refused", () => { answers["/api/v1/workboard/nav"] = { status: 503 }; }],
    ["the rows cannot be read", () => { reads.rows = async () => { throw new Error("away"); }; }],
    ["the rows are late", () => { reads.rows = () => new Promise(() => undefined); }],
  ])("is whole without a snapshot when %s", async (_what, prepare) => {
    prepare();
    const { body } = await open();
    expect(snapshotOf(body)).toBeNull();
    expect(body).toContain(ENTRY);
    expect(body.endsWith("</body></html>")).toBe(true);
  });

  it("stops reading when the tab is closed", async () => {
    answers["/api/v1/auth/me"]!.until = new Promise(() => undefined);
    const tab = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/workboard/shifts`, { headers: { cookie: SESSION }, signal: tab.signal });
    await response.body!.getReader().read();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    tab.abort();
    await vi.waitFor(() => expect(closed).toEqual(["/api/v1/auth/me"]), { timeout: 1_000 });
  });

  it.each([["says a document", "document"], ["does not say", ""]])("is sent to a browser that %s", async (_what, dest) => {
    expect(snapshotOf((await open("/workboard/shifts", { cookie: SESSION, "sec-fetch-dest": dest })).body)).not.toBeNull();
  });
});

describe("the plain page", () => {
  it.each([
    ["a frame", "/workboard/frame/report", { cookie: SESSION }, "GET"],
    ["a preview", "/workboard/preview/1", { cookie: SESSION }, "GET"],
    ["HEAD", "/workboard/shifts", { cookie: SESSION }, "HEAD"],
    ["the browser's prefetch", "/workboard/shifts", { cookie: SESSION, "sec-purpose": "prefetch" }, "GET"],
    ["a script's fetch", "/workboard/shifts", { cookie: SESSION, "sec-fetch-dest": "empty" }, "GET"],
    ["somebody's frame around it", "/workboard/shifts", { cookie: SESSION, "sec-fetch-dest": "iframe" }, "GET"],
    ["nobody signed in", "/workboard/shifts", {}, "GET"],
  ] as const)("is sent for %s", async (_what, url, headers, method) => {
    const page = await open(url, headers, method);
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe(method === "HEAD" ? "" : HTML);
    expect(page.headers["cache-control"]).toBe("public, max-age=0");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["to whom no screen is given", { user: { id: 1, role: "content_manager" } }], ["when the database is away", new Error("away")],
  ])("is sent %s", async (_what, principal) => {
    reads.principal = principal;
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
