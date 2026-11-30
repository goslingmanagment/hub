import { describe, expect, it } from "vitest";

import { KernelApiError } from "@kernel/sdk";

import { runHubCli } from "../packages/hub-agent-cli/src/main.ts";
import { parsePublicationWaitItems, publicationWaitAutoMaxSeconds } from "../packages/hub-agent-cli/src/publication-wait.ts";

/**
 * `hub publication-wait`: an agent says «в отложке» only after this command
 * does (owner 2026-12-01: «все 7» was said while the person saw 3). The
 * client is a stub playing Hub's minute: each read is answered by the post's
 * state at the fake clock; pauses move the clock.
 */

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const SEC = 1000;
const MIN = 60 * SEC;
const DAY = 24 * 60 * MIN;

type State = { status: string; page?: string; publishAt?: number; ref?: string | null; withdrawal?: boolean; rev?: number; reason?: string };
/** A post's state at `now` on its `call`-th read; an Error is thrown as the read's answer. */
type World = (id: number, now: number, call: number) => State | Error;

function detail(id: number, state: State, now: number) {
  const rev = state.rev ?? 500 + id;
  const at = new Date(now).toISOString();
  return {
    id, pageLabel: state.page ?? "lora-1", platform: "fansly", kind: "fyp_post", status: state.status, version: 1, text: "",
    publishAt: new Date(state.publishAt ?? T0 + 2 * DAY).toISOString(), expiresAt: null, wallRefs: [], tierRefs: [],
    priceMills: null, repost: false, pinWallRefs: [], replyLock: [], subscribersOnly: false, extraAttachments: [], media: [],
    findings: [], blocked: false, author: { kind: "agent", userId: null, agentKeyId: 3 }, approvedRevisionId: rev,
    platformPostRef: "ref" in state ? state.ref : state.status === "scheduled" ? `p${id}` : null, vaultAlbumRef: null,
    statusReason: state.reason ?? null, previousPublicationId: null,
    withdrawal: state.withdrawal === true ? { state: "prepared", errorCode: null, at } : null, deletion: null, albumRun: null,
    createdAt: at, updatedAt: `${state.status}`, statusChangedAt: at,
    events: [], revision: state.status === "draft" ? null : { id: rev, fingerprint: "f", approvedByUserId: 1, approvedAt: at },
  };
}

const server = (status: number) => new KernelApiError("refused", status === 429 ? "rate_limit" : status >= 500 ? "server" : status === 404 ? "not_found" : "auth", status, null, {});

function hub(world: World) {
  let clock = T0;
  const calls = new Map<number, number>();
  const lines: string[] = [];
  let sleeps = 0;
  const client = new Proxy({}, {
    get: (_target, operation) => async (input: { params: { id: number } }) => {
      if (operation !== "agentPublicationGet") throw new Error(`unexpected call ${String(operation)}`);
      const id = input.params.id;
      const call = (calls.get(id) ?? 0) + 1;
      calls.set(id, call);
      const state = world(id, clock, call);
      if (state instanceof Error) throw state;
      return detail(id, state, clock);
    },
  });
  const run = (...argv: string[]) => runHubCli({
    argv: ["publication-wait", ...argv], env: { HUB_AGENT_KEY: "t" }, readFile: () => null, createHubClient: () => client as never,
    now: () => clock, sleep: async (ms) => { sleeps += 1; clock += ms; }, progress: (line) => lines.push(line),
  });
  return { run, calls, lines, elapsed: () => clock - T0, sleeps: () => sleeps };
}

const data = (result: { document: Record<string, unknown> }) => result.document.data as {
  outcome: string; counts: Record<string, number>; scheduled: number[]; dueNow: number[];
  problems: Array<{ id: number; reason: string }>; pending: Array<{ id: number; status: string | null }>;
  conclusion: { blockers: string[] };
};

/** Hub's minute on one page: five posts go every minute in a row, the next five after a 10-minute gap. */
function batches(ids: readonly number[], page = "lora-1", start = 0): World {
  return (id, now) => {
    const index = ids.indexOf(id);
    const goesAt = T0 + start + (index + 1) * MIN + Math.floor(index / 5) * 10 * MIN;
    if (now >= goesAt) return { status: "scheduled", page };
    return { status: now >= goesAt - 30 * SEC ? "submitting" : "approved", page };
  };
}

describe("hub publication-wait", () => {
  it("waits until every post is in the platform's schedule, reads them all once more, exit 0", async () => {
    const ids = [149, 150, 151];
    const { run, lines } = hub(batches(ids));
    const result = await run("--items", "149,150", "--items", "151", "--fail-on-partial");
    expect(result.exitCode).toBe(0);
    expect(data(result)).toMatchObject({ outcome: "scheduled", scheduled: ids, dueNow: [], problems: [], pending: [] });
    expect(data(result).counts).toEqual({ asked: 3, scheduled: 3, dueNow: 0, problems: 0, pending: 0 });
    expect(lines).toContain("#149 lora-1: approved → submitting");
    expect(JSON.stringify(result.document).length).toBeLessThan(2000);
  });

  it("tells posts out or going out now from those in the schedule (OnlyFans' «now» mode records them as scheduled)", async () => {
    const { run } = hub((id) => (id === 1
      ? { status: "scheduled", page: "lora-of", publishAt: T0 + MIN }
      : id === 2 ? { status: "published" } : { status: "scheduled" }));
    const result = await run("--items", "1,2,3", "--fail-on-partial");
    expect(result.exitCode).toBe(0);
    expect(data(result)).toMatchObject({ outcome: "scheduled", scheduled: [3], dueNow: [1, 2] });
  });

  it("names every problem as a blocker: exit 3 with --fail-on-partial, 0 without", async () => {
    const world: World = (id) => ({
      10: { status: "rejected", reason: "fansly_http_400" },
      11: { status: "draft" },
      12: { status: "scheduled", rev: 999 },
      13: { status: "scheduled", ref: null },
      14: { status: "scheduled", withdrawal: true },
      16: { status: "scheduled" },
    })[id] ?? server(404);
    const { run } = hub(world);
    const result = await run("--items", "10,11,12:512,13,14,15,16", "--fail-on-partial");
    expect(result.exitCode).toBe(3);
    expect(data(result).problems.map((problem) => `${problem.id}:${problem.reason}`))
      .toEqual(["10:rejected", "11:draft", "12:revision_changed", "13:missing_platform_ref", "14:withdrawing", "15:not_found"]);
    expect(result.document.blockers).toEqual(data(result).conclusion.blockers);
    expect(data(result).conclusion.blockers).toContain("publication:12:revision_changed");
    expect(data(result)).toMatchObject({ outcome: "problems", scheduled: [16] });
    expect((await hub(world).run("--items", "10")).exitCode).toBe(0);
  });

  it("catches another revision approved while it waits: the first read's revision is held", async () => {
    const { run } = hub((id, now) => (now < T0 + MIN ? { status: "approved" } : { status: "scheduled", rev: 777 }));
    const result = await run("--items", "20");
    expect(data(result).problems).toEqual([expect.objectContaining({ id: 20, reason: "revision_changed" })]);
  });

  it("does not call a page with seven posts stalled while the next five wait their 10 minutes", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7];
    const { run, elapsed } = hub(batches(ids));
    const result = await run("--items", ids.join(","), "--fail-on-partial");
    expect(data(result)).toMatchObject({ outcome: "scheduled", scheduled: ids });
    expect(elapsed()).toBeGreaterThan(15 * MIN);
  });

  it("a paused page does not stop the wait for a live one; once only the paused page waits, it is stalled", async () => {
    const live = Array.from({ length: 15 }, (_, index) => 100 + index);
    const goes = batches(live, "lora-2");
    const { run, elapsed } = hub((id, now) => (id < 100 ? { status: "approved", page: "lora-1" } : goes(id, now, 0)));
    const result = await run("--items", ["1", "2", ...live.map(String)].join(","), "--fail-on-partial");
    expect(result.exitCode).toBe(3);
    expect(data(result)).toMatchObject({ outcome: "stalled", scheduled: live });
    expect(data(result).pending.map((item) => `${item.id}:${item.status}`)).toEqual(["1:approved", "2:approved"]);
    // The live page took 35 minutes: well past the paused page's 20 quiet ones.
    expect(elapsed()).toBeGreaterThanOrEqual(35 * MIN);
  });

  it("a create in flight is work, not a stall: submitting is waited for 35 minutes", async () => {
    const { run } = hub((_id, now) => (now < T0 + 32 * MIN ? { status: "submitting" } : { status: "scheduled" }));
    const result = await run("--items", "30", "--fail-on-partial");
    expect(data(result)).toMatchObject({ outcome: "scheduled", scheduled: [30] });
  });

  it("reads the confirmed ones once more before «all scheduled»: a post taken off meanwhile is a problem", async () => {
    const { run } = hub((id, _now, call) => (call === 1 ? { status: "approved" } : call === 3 && id === 41 ? { status: "withdrawn" } : { status: "scheduled" }));
    const result = await run("--items", "40,41", "--fail-on-partial");
    expect(result.exitCode).toBe(3);
    expect(data(result)).toMatchObject({ outcome: "problems", scheduled: [40], problems: [{ id: 41, reason: "withdrawn" }] });
  });

  it("--once: one round, no pause, where each stands now", async () => {
    const { run, sleeps, calls } = hub((id) => (id === 1 ? { status: "scheduled" } : { status: "submitting" }));
    const result = await run("--items", "1,2", "--once");
    expect(result.exitCode).toBe(0);
    expect(data(result)).toMatchObject({ outcome: "pending", scheduled: [1], pending: [{ id: 2, status: "submitting" }] });
    expect(data(result).conclusion.blockers).toEqual(["publication:2:submitting"]);
    expect(sleeps()).toBe(0);
    expect([...calls.values()]).toEqual([1, 1]);
  });

  it("stops at --max-wait-seconds with what is still pending", async () => {
    const { run, elapsed } = hub(() => ({ status: "approved" }));
    const result = await run("--items", "5", "--max-wait-seconds", "120", "--fail-on-partial");
    expect(result.exitCode).toBe(3);
    expect(data(result)).toMatchObject({ outcome: "timed_out", pending: [{ id: 5, status: "approved" }] });
    expect(elapsed()).toBeLessThanOrEqual(120 * SEC);
  });

  it("a 502 or a 429 mid-wait keeps the last known state and waits on; Retry-After lengthens the pause", async () => {
    const { run, elapsed } = hub((_id, now, call) => {
      if (call === 2) return server(502);
      if (call === 3) return new KernelApiError("slow down", "rate_limit", 429, null, { retryAfterMs: 90 * SEC });
      return now >= T0 + 3 * MIN ? { status: "scheduled" } : { status: "approved" };
    });
    const result = await run("--items", "7");
    expect(result.exitCode).toBe(0);
    expect(data(result)).toMatchObject({ outcome: "scheduled", scheduled: [7] });
    expect(result.document.composite).toMatchObject({ transientFailures: 2 });
    expect(elapsed()).toBeGreaterThanOrEqual(30 * SEC + 30 * SEC + 90 * SEC);
  });

  it("five rounds in a row without an answer: exit 4, the last known state still printed", async () => {
    const { run } = hub((_id, _now, call) => (call === 1 ? { status: "approved" } : server(503)));
    const result = await run("--items", "8");
    expect(result.exitCode).toBe(4);
    expect(result.document.ok).toBe(false);
    expect(data(result)).toMatchObject({ outcome: "hub_unreachable", pending: [{ id: 8, status: "approved" }] });
  });

  it("a key refused (401/403) ends at once with exit 4", async () => {
    const { run, calls } = hub(() => server(403));
    const result = await run("--items", "9");
    expect(result.exitCode).toBe(4);
    expect(result.document.error).toMatchObject({ status: 403 });
    expect(calls.get(9)).toBe(1);
  });

  it("takes id or id:revision, a duplicate once, never one id with two revisions", async () => {
    expect(parsePublicationWaitItems(["149,150:7", " 150:7 ,149", "151"])).toEqual({ items: [{ id: 149, rev: null }, { id: 150, rev: 7 }, { id: 151, rev: null }] });
    expect(parsePublicationWaitItems(["150", "150:7"])).toEqual({ items: [{ id: 150, rev: 7 }] });
    expect(parsePublicationWaitItems(["150:7,150:8"])).toHaveProperty("error");
    expect(parsePublicationWaitItems(["abc"])).toHaveProperty("error");
    expect(parsePublicationWaitItems([Array.from({ length: 201 }, (_, index) => index + 1).join(",")])).toHaveProperty("error");
    const { run, calls } = hub(() => ({ status: "scheduled" }));
    expect((await run("--items", "1:2,1:3")).exitCode).toBe(4);
    expect((await run("--items", "1", "--poll-seconds", "5")).exitCode).toBe(4);
    expect(calls.size).toBe(0);
  });

  it("waits by the busiest page when no limit is given: one to four hours", () => {
    expect(publicationWaitAutoMaxSeconds(4)).toBe(3600);
    expect(publicationWaitAutoMaxSeconds(60)).toBe((60 + 110 + 30) * 60);
    expect(publicationWaitAutoMaxSeconds(500)).toBe(14_400);
  });
});
