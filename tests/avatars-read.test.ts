import { beforeEach, describe, expect, it, vi } from "vitest";

import { createLogger } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readAvatar } from "../apps/runtime/src/services/avatars/read.ts";
import type { StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// Whose face goes to whom: a page's to whoever reads the page, a fan's to whoever reads a page the fan is on. The road
// through a real session is in avatars.integration.test.ts.

const IMAGE = Buffer.from("a face");
const FANS_PAGES = new Map([[501, [1, 2]], [502, [9]]]);
const FACES = new Map([
  ["a", { fanId: 501, pageId: null, image: IMAGE }], ["b", { fanId: 502, pageId: null, image: IMAGE }], ["c", { fanId: null, pageId: 1, image: IMAGE }],
]);
const teamPagesFor = vi.hoisted(() => vi.fn());

vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<object>(),
  findAvatarByKey: async (_db: unknown, key: string) => FACES.get(key) ?? null,
  fanIsOnPages: async (_db: unknown, fan: number, pages: readonly number[]) => pages.some((page) => FANS_PAGES.get(fan)?.includes(page)),
}));
vi.mock("../apps/runtime/src/services/teams.ts", async (original) => ({ ...await original<object>(), teamPagesFor }));

const reader = (role: "owner" | "team_lead" | "chatter", assignedPageIds: number[] = [], more: object = {}) =>
  ({ kind: "human", authMethod: "session", user: { id: 1, role }, assignedPageIds, ...more }) as unknown as HumanAuthPrincipal;
const shown = async (principal: HumanAuthPrincipal) =>
  (await Promise.all(["a", "b", "c", "none"].map(async (key) => ((await readAvatar({ db: {} as never }, principal, key)) === null ? "" : key)))).join("");

describe("a face", () => {
  beforeEach(() => teamPagesFor.mockReset().mockResolvedValue(undefined));

  it("is any for the owner, and there is none by an unknown key", async () => {
    expect(await shown(reader("owner"))).toBe("abc");
  });

  it("is of the pages a login was granted, and of the fans on them", async () => {
    expect(await shown(reader("chatter", [1]))).toBe("ac");
    expect(await shown(reader("chatter", [2]))).toBe("a");
    expect(await shown(reader("chatter", [9]))).toBe("b");
    expect(await shown(reader("chatter"))).toBe("");
  });

  it("is of the team's pages too, for a session alone", async () => {
    teamPagesFor.mockResolvedValue([1, 9]);
    expect(await shown(reader("team_lead"))).toBe("abc");
    expect(await shown(reader("chatter", [], { authMethod: "device" }))).toBe("");
  });

  it("needs a sign-in, and a key of the right shape", async () => {
    const server = await buildApiServer(createTestAppContext({ db: {} as never, pool: {} as never, logger: createLogger("silent") } as unknown as StartedTestDatabase));
    try {
      expect((await server.inject(`/api/v1/avatars/${"a".repeat(32)}`)).statusCode).toBe(401);
      expect(server.routePolicyTable.filter((row) => row.routeKey === "avatar")).toMatchObject([{ method: "GET", url: "/api/v1/avatars/:key", auth: { kind: "any-session" } }]);
    } finally {
      await server.close();
    }
  });
});
