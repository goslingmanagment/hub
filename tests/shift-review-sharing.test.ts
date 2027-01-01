import { EventEmitter } from "node:events";
import { setImmediate as turn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { registerClientRoutes } from "../apps/runtime/src/modules/client/index.ts";

const reads = vi.hoisted(() => ({ ready: vi.fn(), whole: vi.fn(), compute: vi.fn() }));

// Keep the real analytics budget and concurrent reads. The assignments on the login do not change.
vi.mock("../apps/runtime/src/bootstrap.ts", () => ({ analyticsDbOf: (app: { db: object }) => app.db }));
vi.mock("../apps/runtime/src/services/teams.ts", () => ({
  requireTeamReader() {},
  teamPagesFor: async (_: unknown, principal: { pages: number[] }) => principal.pages,
}));
vi.mock("../apps/runtime/src/services/shift-review-ready.ts", () => ({ readReadyReview: reads.ready, readReadyWhole: reads.whole }));
vi.mock("../apps/runtime/src/services/shift-review.ts", () => ({ readTeamShiftReview: reads.compute, readShiftReviewSummary: vi.fn() }));

const query = { userId: 1, at: "2026-01-01T10:00:00Z" };
const who = (pages: number[]) =>
  ({ kind: "human", user: { id: 1, role: "chatter" }, authMethod: "session", assignedPageIds: [], pages });
type Reader = ReturnType<typeof who>;

async function onRoute(suffix: string) {
  const handlers = new Map<string, (request: object, reply: object) => Promise<unknown>>();
  const server = {
    get: (path: string, _: unknown, handler: (request: object, reply: object) => Promise<unknown>) => handlers.set(path, handler),
    post() {}, put() {}, register() {}, decorateRequest() {},
  };
  const ctx = {
    appContext: { db: {}, pool: { waitingCount: 0 }, logger: { info() {} } },
    auth: { requirePrincipal: async ({ principal }: { principal: Reader }) => principal },
  };
  await registerClientRoutes(server as never, ctx as never);
  const handle = handlers.get("/api/v1/team/shift-review" + suffix)!;
  return (principal: Reader) => handle({ principal, query }, { raw: Object.assign(new EventEmitter(), { writableEnded: false }), header() {} });
}

it.each(["ready", "computed", "refreshed", "reordered"])("joins only the same pages and checked review (%s)", async (mode) => {
  vi.clearAllMocks();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fresh = mode === "refreshed";
  const same = mode === "reordered";
  const call = await onRoute(mode === "computed" || fresh ? "" : "/summary");
  const review = (count: number) => ({
    summary: { count, serverNow: query.at },
    kept: { userId: 1, startedAt: new Date(query.at), contentHash: Buffer.from([1]) },
  });
  reads.ready.mockImplementation(async (_: unknown, principal: { pages: number[] }) => {
    if (mode === "computed") return null;
    if (!fresh) await gate;
    return review(principal.pages.length);
  });
  reads.whole.mockImplementation(async (_: unknown, ready: ReturnType<typeof review>) => {
    await gate;
    return ready.summary;
  });
  reads.compute.mockImplementation(async (_: unknown, principal: { pages: number[] }) => {
    await gate;
    return { count: principal.pages.length };
  });
  const first = call(who([1, 2]));
  await turn();
  // Same stored chats, freshly checked totals. The previous whole answer is still in progress.
  if (fresh) reads.ready.mockResolvedValue(review(1));
  const second = call(who(same ? [2, 1] : fresh ? [1, 2] : [1]));
  await turn();
  release();
  expect(await Promise.all([first, second])).toMatchObject([{ count: 2 }, { count: same ? 2 : 1 }]);
  expect(reads.ready).toHaveBeenCalledWith(expect.anything(), expect.anything(), query, [1, 2]);
  if (same) expect(reads.ready).toHaveBeenCalledTimes(1);
  if (mode === "computed") expect(reads.compute).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), query, { holdTalk: true, pageCeiling: [1] });
});
