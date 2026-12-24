import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { steady } from "../apps/workboard/src/shared/steady.ts";

// What Workboard asks Hub for again while a deploy has taken it away, and what never goes twice.

const nginx = (status: number, headers: Record<string, string> = {}) => new Response("<html></html>", { status, headers: { "content-type": "text/html", ...headers } });
const hub = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json; charset=utf-8" } });
const refused = () => new TypeError("Failed to fetch");
const READ = "/api/v1/team/people?days=7";

/** Hub's answers one after another, the last of them from then on; when each request came. */
function world(...answers: (Response | Error)[]) {
  const asked: number[] = [];
  const from = Date.now();
  const send = steady((async () => {
    const answer = answers[Math.min(asked.length, answers.length - 1)]!;
    asked.push(Date.now() - from);
    if (answer instanceof Error) throw answer;
    return answer.clone();
  }) as typeof fetch);
  return { asked, send };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a read while Hub is away", () => {
  it("is asked for again after a refused connection and nginx's 502, 503 and 504, until Hub answers", async () => {
    const { asked, send } = world(refused(), nginx(502), nginx(503), nginx(504), hub(200));
    const answer = send(READ);
    await vi.runAllTimersAsync();
    expect((await answer).status).toBe(200);
    expect(asked).toEqual([0, 300, 1_000, 2_500, 5_500]);
  });

  it("is given up within six seconds, with the last word it got", async () => {
    const away = world(nginx(502));
    const answer = away.send(READ);
    await vi.runAllTimersAsync();
    expect((await answer).status).toBe(502);
    expect(away.asked).toHaveLength(5);

    const nobody = world(refused());
    const failed = expect(nobody.send(READ)).rejects.toThrow("Failed to fetch");
    await vi.runAllTimersAsync();
    await failed;
    expect(nobody.asked).toHaveLength(5);
  });

  it("waits as long as `Retry-After` says, and not at all for one that says too long", async () => {
    const soon = world(nginx(503, { "retry-after": "2" }), hub(200));
    const answer = soon.send(READ);
    await vi.runAllTimersAsync();
    expect((await answer).status).toBe(200);
    expect(soon.asked).toEqual([0, 2_000]);

    const late = world(nginx(503, { "retry-after": "60" }), hub(200));
    expect((await late.send(READ)).status).toBe(503);
    expect(late.asked).toEqual([0]);
  });

  it("is over with its signal, between two attempts too", async () => {
    const { asked, send } = world(nginx(502));
    const left = new AbortController();
    const failed = expect(send(READ, { signal: left.signal })).rejects.toThrow("left");
    await vi.advanceTimersByTimeAsync(400);
    left.abort(new Error("left"));
    await failed;
    await vi.runAllTimersAsync();
    expect(asked).toEqual([0, 300]);
  });
});

describe("what goes once", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("a %s, whatever comes of it", async (method) => {
    const away = world(nginx(502), hub(200));
    expect((await away.send(READ, { method })).status).toBe(502);
    const nobody = world(refused(), hub(200));
    await expect(nobody.send(READ, { method })).rejects.toThrow("Failed to fetch");
    expect([...away.asked, ...nobody.asked]).toEqual([0, 0]);
  });

  it.each([502, 503, 504, 500, 404, 401])("a read Hub itself answered with %i", async (status) => {
    const { asked, send } = world(hub(status), hub(200));
    expect((await send(READ)).status).toBe(status);
    expect(asked).toEqual([0]);
  });

  it.each(["/api/v1/workboard/rows?tier=1", "/api/v1/workboard/stream?wait=7"])("%s: its reader has a pace of its own", async (path) => {
    const { asked, send } = world(nginx(502), hub(200));
    expect((await send(path)).status).toBe(502);
    expect(asked).toEqual([0]);
  });

  it("a request somebody cut short", async () => {
    const { asked, send } = world(new DOMException("cut", "AbortError"));
    await expect(send(READ)).rejects.toThrow("cut");
    expect(asked).toEqual([0]);
  });
});
