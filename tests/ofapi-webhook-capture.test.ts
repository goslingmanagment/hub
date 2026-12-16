import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import { captureOfapiWebhookRaw } from "../apps/runtime/src/services/ofapi-webhook-capture.ts";

const { claim, accept, observe } = vi.hoisted(() => ({
  claim: vi.fn((_db: unknown, input: { payloadHash: Buffer; rawBody: Buffer }) => ({
    ...input, id: 8, created: true, captureState: "raw_captured",
  })),
  accept: vi.fn().mockResolvedValue(true),
  observe: vi.fn().mockResolvedValue({ inserted: true }),
}));

vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  claimOfapiWebhookRaw: claim,
  getOfapiWebhookEventById: async () => claim.mock.results[0]!.value,
  acceptOfapiWebhookRaw: accept,
  insertObservation: observe,
}));

it("keeps the signed bytes and hash while repairing all JSONB and text fields before validation", async () => {
  const warn = vi.fn();
  const db = { transaction: (work: (tx: unknown) => Promise<unknown>) => work({}) };
  const rawBody = Buffer.from(JSON.stringify({
    event: "messages.received", account_id: "acct\u0000", extra: { "bad\ud800": [1] },
    payload: { text: "secret\u0000🔥\udfff" },
  }, null, 2));
  const bytes = Buffer.from(rawBody);
  const payloadHash = createHash("sha256").update(bytes).digest();
  const result = await captureOfapiWebhookRaw({ db, logger: { warn } } as never, {
    rawBody, idempotencyKey: "test", captureHeaders: {},
  });
  expect(result).toEqual({ eventId: 8, duplicate: false, accepted: true, conflict: false });
  expect(claim.mock.calls[0]![1]).toMatchObject({ rawBody: bytes, payloadHash });
  const payload = {
    event: "messages.received", account_id: "acct�", extra: { "bad�": [1] },
    payload: { text: "secret�🔥�" },
  };
  expect(accept.mock.calls[0]![1]).toMatchObject({ payload, payloadHash, ofapiAccountId: "acct�", projectionStatus: "pending" });
  expect(observe.mock.calls[0]![1]).toMatchObject({ payload, payloadHash, nativeAccountRef: "acct�", idempotencyKey: "test" });
  expect(warn).toHaveBeenCalledExactlyOnceWith({ loneSurrogates: 2, nul: 2 }, expect.any(String));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
});
