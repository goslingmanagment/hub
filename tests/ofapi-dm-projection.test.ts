import { expect, it, vi } from "vitest";

import { applyMessageEventsToArchive, upsertDmMessageArchive } from "@agency_hub_core/db";
import { archiveOfapiDmEvent } from "../apps/runtime/src/services/ofapi-dm-archive.ts";
import { parseOfapiDmMessagePayload, truncatePreview } from "../apps/runtime/src/services/ofapi-dm-projection.ts";

vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  findActiveOfapiPageForLiveConsumer: async () => ({ id: 1, platform: "onlyfans" }),
  upsertDmMessageArchive: vi.fn().mockResolvedValue({ status: "written" }),
}));

const html = "<p>🔥&#0; &#x0; &#55357; &#xdc00;</p>";
const plain = "🔥� � � �";

it("keeps complete emoji when the preview ends at or inside a surrogate pair", () => {
  expect(truncatePreview("a".repeat(278) + "🔥b")).toBe("a".repeat(278) + "…");
  expect(truncatePreview("a".repeat(277) + "🔥bc")).toBe("a".repeat(277) + "🔥…");
  expect(truncatePreview("a".repeat(278) + "🔥")).toBe("a".repeat(278) + "🔥");
  expect(truncatePreview("")).toBeNull();
});

it("cleans decoded entities in both the OFAPI projection and cold archive", async () => {
  const payload = { id: 2, fromUser: { id: 3 }, createdAt: "2026-10-12T10:00:00Z", text: html };
  expect(parseOfapiDmMessagePayload("messages.received", payload)).toMatchObject({ content: plain, preview: plain });
  await archiveOfapiDmEvent({ db: {} } as never, {
    id: 7, idempotencyKey: "test", eventType: "messages.received", ofapiAccountId: "42", fanoutSeq: 1, receivedAt: new Date(),
    payload: { event: "messages.received", account_id: "42", payload },
  });
  expect(upsertDmMessageArchive).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ textPlain: plain }));
});

it.each([
  { type: "message.material_observed", data: { head: { textHtml: html, isSentByMe: false } } },
  { type: "message.received", data: { supersedesEventId: 1, head: { text: html } } },
  { type: "message.sent", data: { text: html } },
])("binds safe plain text for $type when rebuilding the archive", async ({ type, data }) => {
  const execute = vi.fn(async (_query: { queryChunks: unknown[] }) => ({ rows: [{ id: 1 }] }));
  await applyMessageEventsToArchive({ execute } as never, {
    accountId: 1, platform: "onlyfans",
    events: [{ id: 2, accountSeq: 2, type, occurredAt: new Date(), fanIdentityRef: "3", conversationRef: "3", messageRef: "4", data }],
  });
  // The archive lock comes first; the row is the last statement.
  const params = execute.mock.calls.at(-1)![0].queryChunks;
  expect(params).toContain(plain);
  if (type === "message.material_observed") expect(params).toContain(html);
});
