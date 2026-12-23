import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WbLedgerReading } from "@agency_hub_core/db";

import { LedgerMirror, startLedgerMirror, type LedgerMirrorStore } from "../apps/runtime/src/workboard/ledger-mirror.ts";
import { startLedgerNudge } from "../apps/runtime/src/workboard/ledger-nudge.ts";

// The mirror of the agency ledger against a ledger that commits while it is being read. A body holds people's money, so
// what is checked is that no two moments are mixed, that nothing is kept after it is gone, and that no log says a sum.

type Params = Record<string, string>;
const DAYS = ["2026-10-20", "2026-11-28", "2026-12-23"];

/** A ledger of two people since October: three days of each, reports for the last two. */
class FakeLedger {
  instance = "one";
  rev = 1;
  absent = false;
  /** Balance by person; a day's pay is the same for all of it. */
  people: Record<string, { balance: number; pay: number }> = { a: { balance: 500, pay: 100 }, b: { balance: 700, pay: 200 } };
  reportDays = ["2026-11-28", "2026-12-23"];
  questions = [{ id: 1 }];
  asked: string[] = [];
  held = 0;
  broken: string | null = null;
  /** Runs once a request of this path was answered: a commit between two doors. */
  after: { path: string; run: () => void } | null = null;

  readonly fetch = (async (input: URL, init?: RequestInit) => {
    const params = Object.fromEntries(input.searchParams) as Params;
    this.asked.push(input.pathname + (params.person ? `/${params.person}` : "") + (params.from ? ` ${params.from.slice(0, 7)}` : ""));
    if (this.broken === input.pathname) return new Response("sum 12345", { status: 500 });
    if (input.pathname === "/v1/state") return await this.state(params, init?.signal ?? null);
    const body = JSON.stringify(this.answer(input.pathname, params));
    if (this.after?.path === input.pathname) {
      const { run } = this.after;
      this.after = null;
      run();
    }
    return new Response(body);
  }) as unknown as typeof fetch;

  private async state(params: Params, signal: AbortSignal | null): Promise<Response> {
    if (this.absent) return new Response("no", { status: 404 });
    if (params.wait && params.instance === this.instance && Number(params.rev) === this.rev) {
      this.held += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, Number(params.wait) * 1_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason as Error);
        });
      });
    }
    const feeds = { reports: { importedHub: "2", appliedHub: "1", state: "ok", lastOk: null, problem: null } };
    return Response.json({ ok: true, instance: this.instance, rev: this.rev, build: "x", at: "now", feeds, accruals: { rebuiltAt: null } });
  }

  private answer(path: string, { from = "", to = "", person = "" }: Params): unknown {
    const days = (pay: number) => DAYS.filter((day) => day >= from && day <= to).map((date) => ({ date, model: "m", amountMicros: pay }));
    const sum = (pay: number) => days(pay).length * pay;
    const reports = this.reportDays.filter((day) => day >= from && day <= to);
    const checks = { stale: false, lastRebuildAt: `at ${this.rev}` };
    switch (path) {
      case "/v1/payouts": return {
        ok: true, from, to, accrualFrom: "2026-10-05", generatedAt: String(Date.now()), checks,
        people: Object.entries(this.people).map(([slug, one]) => ({ slug, balanceMicros: one.balance, days: days(one.pay), accruedMicros: sum(one.pay), paidMicros: 0 })),
      };
      case "/v1/payouts/person": {
        const one = this.people[person]!;
        return { ok: true, person, from, to, generatedAt: String(Date.now()), checks, balanceMicros: one.balance, days: days(one.pay), accruedMicros: sum(one.pay), payouts: [] };
      }
      case "/v1/reports": return { from, to, reports: reports.map((day) => ({ id: 1, report_date: day })) };
      case "/v1/report-days": return { from, to, days: reports.map((day) => ({ person: "a", report_date: day })) };
      case "/v1/report-posts": return { from, to, posts: reports.map((day) => ({ id: 7, report_date: null, posted_at: `${day}T10:00:00+03:00` })) };
      case "/v1/questions": return { questions: this.questions };
      case "/v1/pots": return { pots: null };
      default: throw new Error(`not a door: ${path}`);
    }
  }
}

/** What the database would hold, and each write of it. */
class FakeStore implements LedgerMirrorStore {
  readonly rows = new Map<string, { hash: Buffer; body: unknown }>();
  readonly saved: WbLedgerReading[] = [];
  readonly keep = vi.fn(async () => undefined);
  readonly failing = vi.fn(async (_input: { at: Date; problem: string }) => undefined);
  refuses: Error | null = null;

  hashes = async () => [...this.rows].map(([key, { hash }]) => {
    const [feed, scope] = key.split(":") as [WbLedgerReading["gone"][number]["feed"], string];
    return { feed, scope, hash };
  });
  save = async (reading: WbLedgerReading) => {
    if (this.refuses) throw this.refuses;
    this.saved.push(reading);
    for (const { feed, scope, body, hash } of reading.changed) this.rows.set(`${feed}:${scope}`, { body, hash });
    for (const { feed, scope } of reading.gone) this.rows.delete(`${feed}:${scope}`);
  };
  body = (key: string) => this.rows.get(key)?.body as { people: Record<string, unknown>[] } & Record<string, unknown>;
  /** The places the last write changed. */
  changed = () => this.saved.at(-1)!.changed.map((one) => `${one.feed}:${one.scope}`).sort();
  gone = () => this.saved.at(-1)!.gone.map((one) => `${one.feed}:${one.scope}`).sort();
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
const appOf = (log = logger()) => ({ config: { ledgerPayoutsKey: "k", ledgerUrl: "http://ledger.test" }, logger: log, db: null }) as never;

let ledger: FakeLedger;
let store: FakeStore;

function mirrorOf() {
  const mirror = new LedgerMirror(appOf(), store, ledger.fetch);
  const stop = new AbortController();
  return {
    /** A turn, however long it waits between its readings. */
    async turn() {
      ledger.asked = [];
      const turn = mirror.turn(stop.signal);
      turn.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(40_000);
      return await turn;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-24T09:00:00Z") });
  ledger = new FakeLedger();
  store = new FakeStore();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("The mirror of the ledger", () => {
  it("cuts the doors into scopes that put any period together: a past month keeps no balance, no body says when it was read", async () => {
    expect(await mirrorOf().turn()).toBe("read");
    expect([...store.rows.keys()].sort()).toEqual([
      "payouts:2026-10", "payouts:2026-11", "payouts:2026-12",
      "person:a/2026-10", "person:a/2026-11", "person:a/2026-12", "person:b/2026-10", "person:b/2026-11", "person:b/2026-12",
      "pots:", "questions:",
      "report_days:2026-11-28", "report_days:2026-12-23", "report_posts:2026-11-28", "report_posts:2026-12-23", "reports:2026-11-28", "reports:2026-12-23",
    ]);
    expect(store.body("payouts:2026-11")).toEqual({
      from: "2026-11-01", to: "2026-11-30",
      people: [
        { slug: "a", days: [{ date: "2026-11-28", model: "m", amountMicros: 100 }], accruedMicros: 100, paidMicros: 0 },
        { slug: "b", days: [{ date: "2026-11-28", model: "m", amountMicros: 200 }], accruedMicros: 200, paidMicros: 0 },
      ],
    });
    expect(store.body("payouts:2026-12").people[0]).toMatchObject({ slug: "a", balanceMicros: 500, accruedMicros: 100 });
    expect(store.body("person:a/2026-11")).not.toHaveProperty("balanceMicros");
    expect(store.body("person:a/2026-12")).toMatchObject({ balanceMicros: 500 });
    expect(store.body("reports:2026-11-28")).toEqual({ from: "2026-11-28", to: "2026-11-28", reports: [{ id: 1, report_date: "2026-11-28" }] });
    expect(JSON.stringify([...store.rows.values()].map((row) => row.body))).not.toMatch(/generatedAt|lastRebuildAt/);
    expect(store.saved[0]).toMatchObject({ instance: "one", rev: 1, whole: true, filledFrom: "2026-10-01", recentFrom: "2026-11-01", checks: { stale: false } });
  });

  it("holds the request while nothing is committed; a commit that changed nothing writes no body and costs six doors", async () => {
    const mirror = mirrorOf();
    await mirror.turn();
    expect(await mirror.turn()).toBe("same");
    expect(ledger.asked).toEqual(["/v1/state"]);
    expect(store.keep).toHaveBeenCalledWith({ asOf: expect.any(Date), feeds: { reports: { importedHub: "2", appliedHub: "1" } } });

    ledger.rev += 1;
    expect(await mirror.turn()).toBe("read");
    expect(ledger.asked.filter((path) => path !== "/v1/state").sort()).toEqual([
      "/v1/payouts 2026-11", "/v1/payouts 2026-12", "/v1/questions", "/v1/report-days 2026-11", "/v1/report-posts 2026-11", "/v1/reports 2026-11",
    ]);
    expect(store.changed()).toEqual([]);
    expect(store.gone()).toEqual([]);
  });

  it("writes the bodies that changed and reads the pages of the moved person alone", async () => {
    const mirror = mirrorOf();
    await mirror.turn();
    ledger.people.b = { balance: 900, pay: 250 };
    ledger.rev += 1;
    await mirror.turn();
    expect(store.changed()).toEqual(["payouts:2026-10", "payouts:2026-11", "payouts:2026-12", "person:b/2026-10", "person:b/2026-11", "person:b/2026-12"]);
    expect(ledger.asked.filter((path) => path.startsWith("/v1/payouts/person"))).toEqual(["/v1/payouts/person/b 2026-10", "/v1/payouts/person/b 2026-11", "/v1/payouts/person/b 2026-12"]);
    expect(store.gone()).toEqual([]);

    // The balance alone: the past months say nothing of it.
    ledger.people.b = { balance: 950, pay: 250 };
    ledger.rev += 1;
    await mirror.turn();
    expect(store.changed()).toEqual(["payouts:2026-12", "person:b/2026-12"]);
  });

  it("drops what the ledger no longer answers, and leaves alone what it was not asked for", async () => {
    ledger.reportDays = ["2026-10-20", "2026-11-28", "2026-12-23"];
    const mirror = mirrorOf();
    await mirror.turn();
    delete ledger.people.a;
    ledger.reportDays = ["2026-12-23"];
    ledger.rev += 1;
    await mirror.turn();
    expect(store.gone()).toEqual([
      "person:a/2026-10", "person:a/2026-11", "person:a/2026-12", "report_days:2026-11-28", "report_posts:2026-11-28", "reports:2026-11-28",
    ]);
    // October is read with everything, a quarter of an hour later.
    expect(store.rows.has("reports:2026-10-20")).toBe(true);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await mirror.turn();
    expect(store.saved.at(-1)!.whole).toBe(true);
    expect(store.gone()).toEqual(["report_days:2026-10-20", "report_posts:2026-10-20", "reports:2026-10-20"]);
  });

  it("never keeps two moments together: what was read before a commit is read again", async () => {
    const mirror = mirrorOf();
    await mirror.turn();
    ledger.rev += 1;
    // The list is answered, then a payout is committed: the person's page would be of another moment than the list.
    ledger.after = { path: "/v1/payouts", run: () => {
      ledger.people.a = { balance: 0, pay: 100 };
      ledger.rev += 1;
    } };
    await mirror.turn();
    expect(store.saved).toHaveLength(2);
    expect(store.saved[1]!.rev).toBe(ledger.rev);
    expect(store.body("payouts:2026-12").people[0]).toMatchObject({ slug: "a", balanceMicros: 0 });
    expect(store.body("person:a/2026-12")).toMatchObject({ balanceMicros: 0 });
  });

  it("a ledger that commits all the time is kept once two readings in a row are the same, of the moment between them", async () => {
    const mirror = mirrorOf();
    await mirror.turn();
    const tick = () => {
      ledger.rev += 1;
      ledger.after = { path: "/v1/questions", run: tick };
    };
    tick();
    expect(await mirror.turn()).toBe("read");
    expect(ledger.asked.filter((path) => path === "/v1/questions")).toHaveLength(2);
    // The state seen between the two readings, not the later one: what came after it is asked for by the next turn.
    expect(store.saved.at(-1)!.rev).toBe(ledger.rev - 1);
  });

  it("reads everything again after the ledger restarted, even in the middle of a reading", async () => {
    const mirror = mirrorOf();
    await mirror.turn();
    ledger.rev = 5;
    ledger.after = { path: "/v1/questions", run: () => {
      ledger.instance = "two";
      ledger.rev = 1;
    } };
    await mirror.turn();
    expect(store.saved.at(-1)).toMatchObject({ instance: "two", rev: 1, whole: true });
    expect(ledger.asked).toContain("/v1/pots");
  });

  it("keeps nothing of a reading that broke off, nor counts a refused write as done", async () => {
    const mirror = mirrorOf();
    ledger.broken = "/v1/report-days";
    await expect(mirror.turn()).rejects.toThrow("/v1/report-days with 500");
    expect(store.rows.size).toBe(0);
    ledger.broken = null;
    store.refuses = new Error("no");
    await expect(mirror.turn()).rejects.toThrow("no");
    store.refuses = null;
    await mirror.turn();
    expect(store.rows.size).toBe(17);

    // After a failure the state is not held: the screens hear that the ledger is back at once.
    ledger.broken = "/v1/state";
    await expect(mirror.turn()).rejects.toThrow("/v1/state with 500");
    ledger.broken = null;
    ledger.held = 0;
    expect(await mirror.turn()).toBe("same");
    expect(ledger.held).toBe(0);
    expect(await mirror.turn()).toBe("same");
    expect(ledger.held).toBe(1);
  });
});

describe("The loop of the mirror", () => {
  it("a ledger without the door is asked once a minute, told of once, and read as soon as it has it", async () => {
    const log = logger();
    ledger.absent = true;
    const running = startLedgerMirror(appOf(log), { store, fetchImpl: ledger.fetch, mode: async () => "shadow" });
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(ledger.asked).toEqual(["/v1/state", "/v1/state", "/v1/state"]);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    ledger.absent = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.saved).toHaveLength(1);
    await running.stop();
  });

  it("stands while the rows are off; `stop` ends a held request at once", async () => {
    let mode: "off" | "shadow" = "off";
    const running = startLedgerMirror(appOf(), { store, fetchImpl: ledger.fetch, mode: async () => mode });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ledger.asked).toEqual([]);
    mode = "shadow";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.saved).toHaveLength(1);
    expect(ledger.asked.at(-1)).toBe("/v1/state");
    // No timer is advanced: the held request ends by itself or the test hangs.
    await running.stop();
    expect(store.failing).not.toHaveBeenCalled();
  });

  it("a failure is told once and by its kind: neither the log nor the database hears a sum", async () => {
    const log = logger();
    // As drizzle does: the statement's parameters are in the message.
    store.refuses = Object.assign(new Error("Failed query … params: 12345"), { cause: Object.assign(new Error("bad 12345"), { code: "57014" }) });
    const running = startLedgerMirror(appOf(log), { store, fetchImpl: ledger.fetch, mode: async () => "shadow" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(store.failing.mock.calls.length).toBeGreaterThan(1);
    ledger.broken = "/v1/payouts";
    await vi.advanceTimersByTimeAsync(20_000);
    expect(store.failing.mock.lastCall![0].problem).toBe("The ledger answered GET /v1/payouts with 500");
    expect(JSON.stringify([log.warn.mock.calls, store.failing.mock.calls])).not.toContain("12345");
    ledger.broken = null;
    store.refuses = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(store.saved).toHaveLength(1);
    await running.stop();
  });
});

describe("The nudge to the ledger", () => {
  it("one call for what changed within two seconds, one at a time, and what came meanwhile goes with the next", async () => {
    const calls: string[] = [];
    let answer: (response: Response) => void = () => undefined;
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      calls.push(`${url.pathname} ${init.body as string}`);
      return await new Promise<Response>((resolve) => {
        answer = resolve;
      });
    }) as unknown as typeof fetch;
    const nudge = startLedgerNudge(appOf(), { fetchImpl });
    nudge.heard(["sale_homes", "shifts"]);
    await vi.advanceTimersByTimeAsync(1_000);
    nudge.heard(["sale_homes", "pot_distributions"]);
    nudge.heard(["shift_handins", "messages"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(['/v1/hub/sync {"feeds":["saleHomes","pots"]}']);

    nudge.heard(["people", "person_pay_terms"]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(calls).toHaveLength(1);
    answer(new Response("{}"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual([calls[0], '/v1/hub/sync {"feeds":["team"]}']);
    answer(new Response("{}"));
    await nudge.stop();
    nudge.heard(["people"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
  });

  it("an older ledger is no news, one that fails is told of once", async () => {
    const log = logger();
    let status = 404;
    const nudge = startLedgerNudge(appOf(log), { fetchImpl: (async () => new Response("", { status })) as unknown as typeof fetch });
    const change = async () => {
      nudge.heard(["sale_owner_decisions"]);
      await vi.advanceTimersByTimeAsync(2_500);
    };
    await change();
    expect(log.warn).not.toHaveBeenCalled();
    status = 502;
    await change();
    await change();
    expect(log.warn).toHaveBeenCalledTimes(1);
    await nudge.stop();
  });
});
