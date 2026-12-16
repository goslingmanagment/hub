import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import type { ClientOnlyfansFeedMessage } from "@agency_hub_core/contracts";
import { applyClientOnlyfansFeed, onlyfansFeedRecordFingerprint } from "../apps/runtime/src/services/client-onlyfans-feed.ts";

const { journal, project } = vi.hoisted(() => ({
  journal: vi.fn().mockResolvedValue({ inserted: true, receivedAt: new Date() }),
  project: vi.fn().mockResolvedValue({ status: "applied" }),
}));

vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  getPageTransactionsWriterInfo: async () => null,
  insertObservation: journal,
}));
vi.mock("../apps/runtime/src/services/client-switches.ts", async (original) => ({
  ...await original<Record<string, unknown>>(),
  requireClientFeatureOnLabel: async () => ({ id: 8, label: "test", platform: "onlyfans", platformAccountId: "42" }),
}));
vi.mock("../apps/runtime/src/services/ofapi-dm-projection.ts", async (original) => ({
  ...await original<Record<string, unknown>>(),
  projectDmMessageInTransaction: project,
}));

it("journals, hashes and projects the same repaired feed record and keeps the next clean record intact", async () => {
  const now = new Date().toISOString();
  const clean: ClientOnlyfansFeedMessage = {
    kind: "message", messageRef: "100", fanRef: "9", fromFan: true, sentAt: now, observedAt: now, via: "socket",
    textHtml: "hello 🔥", price: null, isFree: true, isOpened: null, isNew: true, isTip: false, tipText: null,
    mediaCount: 0, media: [], automatic: false, changedAt: null, fan: null,
  };
  const broken = { ...clean, messageRef: "99", textHtml: "<p>secret\u0000🔥\ud800&#0;&#x0;&#55357;</p>", tipText: "\udfff" };
  const repaired = { ...broken, textHtml: "<p>secret�🔥�&#0;&#x0;&#55357;</p>", tipText: "�" };
  const warn = vi.fn();
  const db = { transaction: (work: (tx: unknown) => Promise<unknown>) => work({}) };
  const result = await applyClientOnlyfansFeed(
    { db, logger: { warn } } as never, { headers: {} }, { authMethod: "device_token", user: { id: 1 } } as never,
    { pageLabel: "test", body: { creatorRef: "42", hostAccountRef: "1", records: [broken, clean] } },
  );
  expect(result.taken).toBe(2);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ pageId: 8, loneSurrogates: 2, nul: 1 }, expect.any(String));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  const entry = journal.mock.calls[0]![1];
  expect(entry.payload.record).toEqual(repaired);
  expect(entry.idempotencyKey.endsWith(onlyfansFeedRecordFingerprint(repaired))).toBe(true);
  expect(entry.payloadHash).toEqual(createHash("sha256").update(JSON.stringify(entry.payload)).digest());
  expect(broken.tipText).toBe("\udfff");
  expect(project.mock.calls[0]![2]).toMatchObject({ content: "secret�🔥����", preview: "secret�🔥����", createdAt: new Date(now) });
  expect(journal.mock.calls[1]![1].payload.record).toBe(clean);
  expect(project.mock.calls[1]![2].content).toBe(clean.textHtml);
});
