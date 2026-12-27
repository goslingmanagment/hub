import type { PgBoss } from "pg-boss";
import { describe, expect, it, vi } from "vitest";

import {
  OFAPI_EVENT_PROCESS_QUEUE,
  processOfapiEventJobs,
  processOfapiWebhookEvent,
} from "../apps/runtime/src/services/ofapi-events.ts";

const { read, settle } = vi.hoisted(() => ({ read: vi.fn(), settle: vi.fn() }));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  getOfapiWebhookEventById: read,
  findActiveOfapiPageForLiveConsumer: async () => ({ id: 8 }),
  settleOfapiWebhookEvent: settle,
}));
vi.mock("../apps/runtime/src/services/ofapi-media-locators.ts", () => ({ recordOfapiWebhookMediaLocators: vi.fn() }));
vi.mock("../apps/runtime/src/services/ai-media-describe/onlyfans-candidates.ts", () => ({ recordOnlyFansMediaCandidates: vi.fn() }));

const jobs = [3, 1, 2].map((eventId) => ({ id: "job-" + eventId, data: { eventId } }));

describe("OFAPI event job retries", () => {
  it("preserves native pg-boss failure handling for a single job", async () => {
    const failure = new Error("failed");
    const fail = vi.fn<PgBoss["fail"]>();
    await expect(processOfapiEventJobs([jobs[0]!], async () => { throw failure; }, fail, { error: vi.fn() })).rejects.toBe(failure);
    expect(fail).not.toHaveBeenCalled();
  });

  it("settles in journal order and fails just the middle job after its siblings finish", async () => {
    const calls: string[] = [];
    const fail = vi.fn<PgBoss["fail"]>().mockImplementation(async () => {
      calls.push("fail");
      return { jobs: ["job-2"], requested: 1, affected: 1 };
    });
    const error = vi.fn();
    await processOfapiEventJobs(jobs, async (job) => {
      calls.push(job.id);
      await Promise.resolve();
      if (job.data.eventId === 2) throw new Error("sensitive content");
      calls.push("done");
    }, fail, { error });
    expect(calls).toEqual(["job-1", "done", "job-2", "job-3", "done", "fail"]);
    expect(fail).toHaveBeenCalledExactlyOnceWith(OFAPI_EVENT_PROCESS_QUEUE, ["job-2"], { code: "ofapi_event_processing_failed" });
    expect(error).toHaveBeenCalledExactlyOnceWith({ jobId: "job-2", eventId: 2 }, expect.any(String));
  });

  it("propagates failure to schedule retries and groups all failed job IDs once", async () => {
    const failure = new Error("queue unavailable");
    const fail = vi.fn<PgBoss["fail"]>().mockRejectedValue(failure);
    await expect(processOfapiEventJobs(jobs, async (job) => {
      if (job.data.eventId !== 2) throw new Error("failed");
    }, fail, { error: vi.fn() })).rejects.toBe(failure);
    expect(fail).toHaveBeenCalledExactlyOnceWith(OFAPI_EVENT_PROCESS_QUEUE, ["job-1", "job-3"], { code: "ofapi_event_processing_failed" });
  });

  it("leaves a healthy batch to automatic completion", async () => {
    const fail = vi.fn<PgBoss["fail"]>();
    await processOfapiEventJobs(jobs, async () => undefined, fail, { error: vi.fn() });
    expect(fail).not.toHaveBeenCalled();
  });
});

it("sanitizes replayed and decoded frame text before settle and propagates a write failure", async () => {
  read.mockResolvedValue({
    id: 7, status: "pending", captureState: "accepted", eventType: "messages.received", ofapiAccountId: "42", receivedAt: new Date(),
    payload: {
      event: "messages.received", account_id: "42",
      payload: {
        id: 2, fromUser: { id: 3 }, createdAt: "2026-10-12T10:00:00Z", text: "🔥\u0000\ud800",
        tipText: "tip&#0;", replyToMessage: { text: "reply&#x0;" },
      },
    },
  });
  const failure = new Error("settle unavailable");
  settle.mockRejectedValue(failure);
  await expect(processOfapiWebhookEvent({ db: {} } as never, 7)).rejects.toBe(failure);
  expect(settle.mock.calls[0]![1]).toMatchObject({
    status: "processed",
    syncEvent: { message: { text: "🔥��", tipText: "tip�", replyTo: { textPreview: "reply�" } } },
  });
});
