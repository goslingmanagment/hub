import { expect, it, vi } from "vitest";

import type { TeamFacts, WbStoredRow } from "@agency_hub_core/db";
import { packViewer, unpackViewer, wbLostBetween } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { customPagesOf } from "../apps/runtime/src/services/custom-orders/leaders.ts";
import { wbRightsOf } from "../apps/runtime/src/workboard/reader.ts";
import { fromRows } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { wireOf } from "../apps/runtime/src/workboard/wire.ts";

const access = vi.hoisted(() => vi.fn());
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  loadTeamFacts: async (db: typeof tx) => db.facts,
  listPersonLoginsOf: async (db: typeof tx) => db.facts.logins,
  readWbAccess: access,
  readWbKinds: async () => new Map(),
}));
vi.mock("../apps/runtime/src/services/custom-orders/index.ts", () => ({ customLeads: async () => [] }));
vi.mock("../apps/runtime/src/services/fan-sources.ts", () => ({ reactivationAccess: async () => ({ scope: undefined }) }));

const facts: TeamFacts = {
  logins: [{ personId: 1, userId: 1, role: "chatter" }], people: [{ personId: 1, name: "", role: "chatter" }],
  models: [{ modelId: 1, slug: "model", name: "" }], pages: [{ pageId: 1, modelId: 1, label: "page" }],
  working: [{ personId: 1, pageId: 1 }],
  roles: [{ id: 1, modelId: 1, personId: 1, kind: "customs", grantedByUserId: null, grantedAt: new Date(0) }],
};
const tx = { facts };
const app = (input: TeamFacts) => ({
  db: { facts: input, transaction: (run: (view: typeof tx) => unknown) => run(tx) },
}) as unknown as AppContext;
const principal = (extra: Partial<HumanAuthPrincipal> = {}) => ({
  user: { id: 1, role: "chatter" }, kind: "human", authMethod: "session", assignedPageIds: [1], ...extra,
}) as HumanAuthPrincipal;

it("withdraws the check before the board catches up, even if the person still works on the page", async () => {
  const before = await wbViewerOf(app(facts), principal());
  const after = await wbViewerOf(app({ ...facts, roles: [] }), principal());
  const header: WbStoredRow = {
    kind: "customBoard", key: "board", doc: { names: {}, pages: customPagesOf(facts) }, audience: { all: true },
    rev: 1, pageId: null, userId: null, day: null, ownerDoc: null,
  };
  const finding: WbStoredRow = {
    ...header, kind: "finding", pageId: 1, key: "1", doc: {}, audience: { customsPages: [], logins: [1] },
  };
  expect(wireOf(finding, before)).not.toBeNull();
  expect(wireOf(header, before)?.x).toMatchObject({ leads: { check: [1] } });
  expect(wireOf(finding, after)).toBeNull();
  expect(wireOf(header, after)?.x).toMatchObject({ leads: { check: [] } });
  expect(wbRightsOf(before, [])).not.toEqual(wbRightsOf(after, []));
  expect(wbLostBetween(unpackViewer(packViewer(before)), unpackViewer(packViewer(after)))).toHaveLength(1);
});

it("checks the legacy order reader's grant and original sign-in in the same snapshot", async () => {
  const build = vi.fn(() => "ok");
  const read = (user: HumanAuthPrincipal, mark: string | undefined) => fromRows(app(facts), user, { build, operation: "test" }, {}, { mark });
  const token = principal({ authMethod: "device_token", deviceTokenId: 7 });
  access.mockResolvedValue({ mark: "new", expired: new Set() });
  await expect(read(token, "old")).rejects.toMatchObject({ statusCode: 409 });
  await expect(read(token, undefined)).rejects.toMatchObject({ statusCode: 409 });
  access.mockResolvedValue({ mark: "new", expired: new Set([token]) });
  await expect(read(token, "new")).rejects.toMatchObject({ statusCode: 401 });
  expect(access).toHaveBeenLastCalledWith(tx, [{ login: 1, session: null, device: 7 }]);
  expect(build).not.toHaveBeenCalled();
  access.mockResolvedValue({ mark: "new", expired: new Set() });
  expect(await read(principal({ authSessionId: 5, previewOwnerId: 2 }), "new")).toBe("ok");
  expect(access).toHaveBeenLastCalledWith(tx, [{ login: 2, session: 5, device: null }]);
  expect(await read(principal({ authSessionId: 6, narrowDeviceTokenId: 7 }), "new")).toBe("ok");
  expect(access).toHaveBeenLastCalledWith(tx, [{ login: 1, session: 6, device: 7 }]);
});
