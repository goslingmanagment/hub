import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startReportDeadlines } from "../apps/runtime/src/workboard/deadlines.ts";

// The deadlines' clock (workboard/deadlines.ts): a look every 3 s after the last one ended, one report's failure is its
// own, and after `stop` nothing is looked at. What a look does to a report is the steps' own
// (shift-report-signed-handin.integration.test.ts, read-only-gets.integration.test.ts).

const steps = vi.hoisted(() => ({
  listReportDeadlines: vi.fn(),
  checkReportNow: vi.fn(),
  moveWhenDue: vi.fn(),
  settleAskedTakes: vi.fn(),
  applyHandInSignature: vi.fn(),
}));
vi.mock("@agency_hub_core/db", async (original) => ({ ...await original<object>(), listReportDeadlines: steps.listReportDeadlines }));
vi.mock("../apps/runtime/src/services/shift-handin-check.ts", async (original) => ({ ...await original<object>(), checkReportNow: steps.checkReportNow, moveWhenDue: steps.moveWhenDue }));
vi.mock("../apps/runtime/src/services/sale-claims.ts", async (original) => ({ ...await original<object>(), settleAskedTakes: steps.settleAskedTakes }));
vi.mock("../apps/runtime/src/services/shift-report-board.ts", async (original) => ({ ...await original<object>(), applyHandInSignature: steps.applyHandInSignature }));
vi.mock("../apps/runtime/src/services/shift-report-draft.ts", async (original) => ({ ...await original<object>(), pageCatalog: async () => ({}) }));

const app = { db: {}, config: {}, logger: { info: vi.fn(), warn: vi.fn() } } as never;
const due = (checking: number[], more: { signedShiftIds?: number[]; takesAsked?: boolean } = {}) =>
  ({ checking: checking.map((shiftId) => ({ handinId: shiftId * 10, shiftId })), signedShiftIds: [], takesAsked: false, ...more });
/** The shifts a step was called for, in order; the calls are forgotten. */
const shiftsOf = (step: { mock: { calls: unknown[][] }; mockClear(): unknown }) => {
  const shifts = step.mock.calls.map((call) => (call[1] as { shiftId: number }).shiftId);
  step.mockClear();
  return shifts;
};

let deadlines: ReturnType<typeof startReportDeadlines> | null = null;

describe("the deadlines' loop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    steps.listReportDeadlines.mockResolvedValue(due([]));
    steps.checkReportNow.mockResolvedValue(true);
    steps.moveWhenDue.mockResolvedValue(true);
    steps.settleAskedTakes.mockResolvedValue(0);
    steps.applyHandInSignature.mockResolvedValue(true);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await deadlines?.stop();
    deadlines = null;
  });

  it("asks one question and touches nothing while nothing is due", async () => {
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(4);
    for (const step of [steps.checkReportNow, steps.moveWhenDue, steps.settleAskedTakes, steps.applyHandInSignature]) expect(step).not.toHaveBeenCalled();
  });

  it("moves and signs every other report when one fails, and tries the failed one again in 30 s", async () => {
    steps.listReportDeadlines.mockResolvedValue(due([1, 2], { signedShiftIds: [3] }));
    steps.checkReportNow.mockImplementation(async (_app: unknown, report: { shiftId: number }) => {
      if (report.shiftId === 1) throw new Error("the wallet's rows are unreadable");
      return true;
    });
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(0);
    // Hub's own check failed: the move goes by the 10 minutes all the same.
    expect(shiftsOf(steps.moveWhenDue)).toEqual([1, 2]);
    expect(shiftsOf(steps.applyHandInSignature)).toEqual([3, 2]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(shiftsOf(steps.moveWhenDue)).toEqual([2]);
    await vi.advanceTimersByTimeAsync(27_000);
    expect(shiftsOf(steps.moveWhenDue)).toContain(1);
  });

  it("asks the ledger about the takes still asked every 30 s, not at every look", async () => {
    steps.listReportDeadlines.mockResolvedValue(due([], { takesAsked: true }));
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(steps.settleAskedTakes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(steps.settleAskedTakes).toHaveBeenCalledTimes(2);
  });

  it("never runs two looks at once, and lives through a look that fails whole", async () => {
    let release = () => {};
    steps.listReportDeadlines.mockResolvedValue(due([1]));
    steps.checkReportNow.mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(1);
    release();
    steps.listReportDeadlines.mockRejectedValueOnce(new Error("the database is away"));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(3);
  });

  it("stops: the report in hand is finished, the next one is not begun, and nothing is looked at after", async () => {
    let release = () => {};
    steps.listReportDeadlines.mockResolvedValue(due([1, 2], { signedShiftIds: [3], takesAsked: true }));
    steps.checkReportNow.mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(0);
    const stopped = vi.fn();
    void deadlines.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shiftsOf(steps.moveWhenDue)).toEqual([1]);
    expect(steps.settleAskedTakes).not.toHaveBeenCalled();
    expect(steps.applyHandInSignature).not.toHaveBeenCalled();
    expect(steps.listReportDeadlines).toHaveBeenCalledTimes(1);
  });

  it("does not hold a shutdown longer than 5 s for a look that hangs", async () => {
    steps.listReportDeadlines.mockImplementation(() => new Promise(() => {}));
    deadlines = startReportDeadlines(app);
    await vi.advanceTimersByTimeAsync(0);
    const stopped = vi.fn();
    void deadlines.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(stopped).toHaveBeenCalled();
    deadlines = null;
  });
});
