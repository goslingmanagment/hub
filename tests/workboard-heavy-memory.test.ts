import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { fanPulseListQuerySchema, type FanPulseList } from "@agency_hub_core/contracts";
import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { readPulseDirectory } from "../apps/runtime/src/modules/pulse-directory.ts";
import { pulseKeep, shiftReviewKeep, sourceKeep } from "../apps/runtime/src/modules/kept.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { ServiceUnavailableError } from "../apps/runtime/src/services/errors.ts";
import { keptPacked } from "../apps/runtime/src/services/fan-pulse.ts";
import { sourceTemplates } from "../apps/runtime/src/services/fan-sources.ts";
import { MEMO_LIMITS, ReadMemo, type MemoGuard } from "../apps/runtime/src/services/read-memo.ts";
import { directoryFigures, figuresOf, joined } from "../apps/workboard/src/screens/fans/pulse/figures.ts";

// The api's memory behind the heavy reads, and the directory of «Пульс» that never waits for its figures.

const read = vi.hoisted(() => ({ templates: vi.fn(), scope: vi.fn(), counts: vi.fn() }));
vi.mock("@agency_hub_core/db", async (original) => ({ ...await original<object>(), sourceTemplateFingerprints: read.templates }));
vi.mock("../apps/runtime/src/services/fan-pulse.ts", async (original) => ({
  ...await original<object>(), pulseScopeFor: read.scope, readFanPulseCounts: read.counts,
}));

function appOf(guard: Partial<MemoGuard> = {}) {
  const state: MemoGuard = { enabled: true, open: 0, key: "e1", ...guard };
  const memo = new ReadMemo({ readGuard: async () => ({ ...state }) });
  const warn = vi.fn();
  const app = { db: {} as Database, memo, pool: { waitingCount: 0 }, logger: { info: vi.fn(), warn } } as unknown as AppContext;
  return { app, memo, state, warn };
}
const reply = () => ({ raw: Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false }), header: vi.fn() }) as unknown as Parameters<typeof readPulseDirectory>[1];
const principal = {
  authMethod: "session", authSessionId: 1, assignedPageIds: [], user: { id: 7, username: "u7", role: "owner", assignedPages: [], mustChangePassword: false },
} as unknown as AuthPrincipal;

beforeEach(() => vi.clearAllMocks());

describe("what the heavy reads keep", () => {
  it("is nothing while the memory is off, during an erasure, and in a process without one", async () => {
    for (const { app } of [appOf({ enabled: false }), appOf({ open: 1 }), { app: { db: {} } as AppContext }]) {
      expect(await pulseKeep(app)).toBeUndefined();
      expect(await shiftReviewKeep(app)).toBeUndefined();
      expect((await sourceKeep(app)).templates).toBeUndefined();
    }
  });

  it("holds a packed answer the memory would refuse as it is", async () => {
    const { app, memo } = appOf();
    const keep = (await shiftReviewKeep(app))!;
    const talk = Array.from({ length: 12_000 }, (_, i) => ({ ref: i, text: "the same long greeting to every fan of the page ".repeat(4) }));
    expect(Buffer.byteLength(JSON.stringify(talk))).toBeGreaterThan(MEMO_LIMITS.maxEntryBytes);
    const load = vi.fn(async () => talk);
    await keep("plain", load);
    expect(memo.size).toBe(0);
    const first = await keptPacked(keep, "packed", load);
    expect([memo.size, memo.estimatedBytes < 200_000]).toEqual([1, true]);
    first[0]!.text = "changed by its reader";
    expect(await keptPacked(keep, "packed", load)).toEqual(Array.from(talk, (one, i) => (i === 0 ? { ref: 0, text: talk[1]!.text } : one)));
    expect(load).toHaveBeenCalledTimes(2);
    // Counted by its bytes, one that packs badly is not kept.
    await keptPacked(keep, "noise", async () => randomBytes(3 * 1024 * 1024).toString("base64"));
    expect(memo.size).toBe(1);
  });

  it("gives the list, the hold and the history of a source the same templates, a write through the api between them", async () => {
    read.templates.mockResolvedValueOnce(["first"]).mockResolvedValue(["later"]);
    const { app, memo } = appOf();
    const seen = [];
    for (let i = 0; i < 3; i++) {
      seen.push(await sourceTemplates(app.db, 11, await sourceKeep(app)));
      memo.bumpAll();
    }
    expect(seen).toEqual([["first"], ["first"], ["first"]]);
    expect(await sourceTemplates(app.db, 12, await sourceKeep(app))).toEqual(["later"]);
  });
});

describe("the pages of «Пульс»", () => {
  const pages = [{ id: 1, model: "Mia", account: "mia", pageLabel: "mia-1", platform: "fansly" }, { id: 2, model: "Mia", account: "mia2", pageLabel: "mia-2", platform: "fansly" }];
  const counts = { all: 9, important: 1, shift: 2, answer: 1, return: 0, personal: 1, check: 0, hold: 0, wait: 7, recent: 0, written: 3 };
  const standing = { asOf: "2026-12-23T00:00:00.000Z", fans: 9, chats: 8, visibleChats: 8 };
  beforeEach(() => {
    read.scope.mockResolvedValue({ user: 7, pages, related: [1, 2] });
    read.counts.mockResolvedValue({ pages: [{ page: { pageLabel: "mia-1" }, counts, ...standing }] });
  });
  const labels = (answer: Awaited<ReturnType<typeof readPulseDirectory>>) => answer.pages.map((page) => [page.pageLabel, page.counts?.shift]);

  it("come with their figures when there is a memory, a page not counted without them", async () => {
    const answer = await readPulseDirectory(appOf().app, reply(), principal);
    expect(labels(answer)).toEqual([["mia-1", 2], ["mia-2", undefined]]);
    expect(directoryFigures(answer.pages[0]!)).toEqual({ ...standing, counts });
    expect(directoryFigures(answer.pages[1]!)).toBeUndefined();
  });

  it("come alone, and nothing is counted, without a memory", async () => {
    expect(labels(await readPulseDirectory(appOf({ enabled: false }).app, reply(), principal))).toEqual([["mia-1", undefined], ["mia-2", undefined]]);
    expect(read.counts).not.toHaveBeenCalled();
  });

  it("wait for no slow count and fail with none", async () => {
    const alone = [["mia-1", undefined], ["mia-2", undefined]];
    let finish!: (value: { pages: never[] }) => void;
    read.counts.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    expect(labels(await readPulseDirectory(appOf().app, reply(), principal, 5))).toEqual(alone);
    finish({ pages: [] });
    const busy = appOf();
    read.counts.mockRejectedValueOnce(new ServiceUnavailableError("busy"));
    expect(labels(await readPulseDirectory(busy.app, reply(), principal))).toEqual(alone);
    expect(busy.warn).not.toHaveBeenCalled();
    const broken = appOf();
    read.counts.mockRejectedValueOnce(new Error("a bug"));
    expect(labels(await readPulseDirectory(broken.app, reply(), principal))).toEqual(alone);
    expect(broken.warn).toHaveBeenCalledTimes(1);
  });
});

describe("a queue of «Пульс» by parts", () => {
  it("takes the longest cursor Hub gives", () => {
    expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(300) }).success).toBe(true);
    expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(513) }).success).toBe(false);
  });

  it("is one list on the screen, a fan who moved between two parts shown once, its figures Hub's own", () => {
    const part = (members: number[]) => ({
      asOf: "2026-12-23T00:00:00.000Z", fans: 60, chats: 50, visibleChats: 40, counts: { shift: 55 }, rows: members.map((member) => ({ member })),
    }) as unknown as FanPulseList;
    const list = joined([part([1, 2, 3]), part([3, 4])]);
    expect(list.rows.map((row) => row.member)).toEqual([1, 2, 3, 4]);
    expect(figuresOf(list)).toMatchObject({ fans: 60, counts: { shift: 55 } });
  });
});
