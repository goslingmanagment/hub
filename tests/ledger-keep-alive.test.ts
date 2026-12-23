import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ledgerGet } from "../apps/runtime/src/services/ledger-payouts.ts";

// Hub's reads of the ledger share connections of their own, held open past the four seconds the process's own fetch
// keeps an idle one.
describe("ledgerGet's connections", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads over a connection left idle for five seconds, and never by the process's own fetch", async () => {
    const own = vi.fn(async () => { throw new Error("the process's own fetch"); });
    vi.stubGlobal("fetch", own);
    const ports: Array<number | undefined> = [];
    const seen: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      ports.push(request.socket.remotePort);
      seen.push(request.headers.authorization);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ path: request.url }));
    });
    server.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const app = {
      config: { ledgerUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ledgerPayoutsKey: "test-key" }, logger: { warn: vi.fn() },
    } as never;
    try {
      expect(await ledgerGet(app, "/v1/payouts", { from: "2026-12-01" }, {})).toEqual({ path: "/v1/payouts?from=2026-12-01" });
      expect(await ledgerGet(app, "/v1/pots", {}, {})).toEqual({ path: "/v1/pots" });
      await new Promise((resolve) => setTimeout(resolve, 5_200));
      expect(await ledgerGet(app, "/health", {}, {})).toEqual({ path: "/health" });
      expect(ports.slice(0, 2)).toContain(ports[2]);
      expect(seen).toEqual(Array(3).fill("Bearer test-key"));
      expect(own).not.toHaveBeenCalled();
      const given = vi.fn(async () => new Response(JSON.stringify({ given: true })));
      expect(await ledgerGet(app, "/health", {}, { fetchImpl: given as unknown as typeof fetch })).toEqual({ given: true });
      expect(ports).toHaveLength(3);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 15_000);
});
