import { describe, expect, it, vi } from "vitest";

import { ReadAbortedError, flightsInProgress, joinFlight, type FlightStart } from "../apps/runtime/src/services/read-flight.ts";

// One read for identical requests at once: joined while it goes on, gone the moment it ends (no TTL, no remembered
// error); a caller that leaves stops waiting alone; a read every caller left before its turn is called off.

describe("joinFlight", () => {
  it("joins the read going on and forgets it once it ends", async () => {
    const owner = {};
    let finish!: (value: number) => void;
    const run = vi.fn(() => new Promise<number>((resolve) => { finish = resolve; }));
    const first = joinFlight(owner, "a", undefined, run);
    const second = joinFlight(owner, "a", undefined, run);
    expect([first.joined, second.joined]).toEqual([false, true]);
    expect(flightsInProgress(owner)).toBe(1);
    finish(7);
    await expect(Promise.all([first.promise, second.promise])).resolves.toEqual([7, 7]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(flightsInProgress(owner)).toBe(0);
  });

  it("does not keep a failure for the next caller", async () => {
    const owner = {};
    await expect(joinFlight(owner, "a", undefined, async () => { throw new Error("down"); }).promise).rejects.toThrow("down");
    await expect(joinFlight(owner, "a", undefined, async () => 1).promise).resolves.toBe(1);
  });

  it("lets one caller leave, and calls the read off when every caller left before it began", async () => {
    const owner = {};
    const starts: FlightStart[] = [];
    let finish!: (value: string) => void;
    const run = (start: FlightStart) => {
      starts.push(start);
      return new Promise<string>((resolve) => { finish = resolve; });
    };
    const leaving = new AbortController();
    const a = joinFlight(owner, "a", leaving.signal, run);
    const b = joinFlight(owner, "a", undefined, run);
    leaving.abort();
    await expect(a.promise).rejects.toBeInstanceOf(ReadAbortedError);
    expect(starts[0]!.signal.aborted).toBe(false);
    finish("kept");
    await expect(b.promise).resolves.toBe("kept");

    const alone = new AbortController();
    const c = joinFlight(owner, "c", alone.signal, run);
    alone.abort();
    await expect(c.promise).rejects.toMatchObject({ statusCode: 499 });
    expect(starts[1]!.signal.aborted).toBe(true);
    expect(flightsInProgress(owner)).toBe(0);

    // A read that has begun runs on whoever waits.
    const late = new AbortController();
    const d = joinFlight(owner, "d", late.signal, run);
    starts[2]!.begun();
    late.abort();
    await expect(d.promise).rejects.toBeInstanceOf(ReadAbortedError);
    expect(starts[2]!.signal.aborted).toBe(false);
    expect(joinFlight(owner, "d", undefined, run).joined).toBe(true);
    finish("done");
  });
});
