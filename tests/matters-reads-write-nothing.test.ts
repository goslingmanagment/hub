import { describe, expect, it, vi } from "vitest";

import type * as ClaimsModule from "../apps/runtime/src/services/sale-claims.ts";
import type * as MattersModule from "../apps/runtime/src/services/matters.ts";

const claims = vi.hoisted(() => ({ surfaceDueSaleDisputes: vi.fn(async () => 1) }));
const matters = vi.hoisted(() => ({ readMattersList: vi.fn(async () => "list"), readMattersWaiting: vi.fn(async () => "waiting") }));
vi.mock("../apps/runtime/src/services/sale-claims.ts", async (importOriginal) => ({ ...(await importOriginal<typeof ClaimsModule>()), ...claims }));
vi.mock("../apps/runtime/src/services/matters.ts", async (importOriginal) => ({ ...(await importOriginal<typeof MattersModule>()), ...matters }));
vi.mock("../apps/runtime/src/workboard/rows-read.ts", () => ({
  fromRows: async (_app: unknown, _principal: unknown, _builder: unknown, _query: unknown, old: () => Promise<unknown>) => old(),
}));

const { registerMatterRoutes } = await import("../apps/runtime/src/modules/matters/index.ts");

// Surfacing the due disputes writes claims and matters: it is the worker's minutely pass, never a read's.
describe("GET /api/v1/matters and /api/v1/matters/waiting", () => {
  it("answer from what is stored and surface no dispute", async () => {
    const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
    const server = { get: (path: string, _options: unknown, handler: (request: unknown) => Promise<unknown>) => handlers.set(path, handler), post: () => undefined };
    // The database of these two reads: anything asked of it past the mocks throws.
    registerMatterRoutes(server as never, {
      appContext: { db: {}, config: {}, logger: { warn: vi.fn() } },
      auth: { requirePrincipal: async () => ({ user: { id: 1, role: "owner" } }), requireAgentKeyPrincipal: vi.fn() },
    } as never);
    expect(await handlers.get("/api/v1/matters")!({ query: {} })).toBe("list");
    expect(await handlers.get("/api/v1/matters/waiting")!({ query: {} })).toBe("waiting");
    expect(claims.surfaceDueSaleDisputes).not.toHaveBeenCalled();
  });
});
