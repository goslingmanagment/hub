import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentCustomFindingsBodySchema, type AgentCustomFindingsBody } from "@agency_hub_core/contracts";
import type { CustomPageMessageRow, Database } from "@agency_hub_core/db";

import type { AgentCustomScope } from "../apps/runtime/src/services/custom-orders/agent.ts";
import { agentCustomCandidates } from "../apps/runtime/src/services/custom-orders/candidates.ts";
import { agentPostCustomFindings } from "../apps/runtime/src/services/custom-orders/findings.ts";
import { repliedToFile } from "../apps/runtime/src/services/custom-orders/review.ts";

const repo = vi.hoisted(() => ({
  findCustomFinding: vi.fn(), findCustomPageMessage: vi.fn(), findCustomOrder: vi.fn(), findCustomSale: vi.fn(),
  findPageFanByInput: vi.fn(), listCustomSaleFacts: vi.fn(), customTipNote: vi.fn(),
  insertCustomFinding: vi.fn(), insertCustomFindingEvent: vi.fn(),
  dismissReviewedCustomFinding: vi.fn(), freshCustomDelivery: vi.fn(),
  listBoardCustomFindings: vi.fn(), listCustomCandidateTips: vi.fn(), listCustomCandidateTiers: vi.fn(),
  listPersonFans: vi.fn(), customReaderChat: vi.fn(), customReaderHistory: vi.fn(),
}));
vi.mock("@agency_hub_core/db", async (original) => ({ ...await original<object>(), ...repo }));
vi.mock("../apps/runtime/src/services/custom-orders/tier-overrides.ts", () => ({ customTierOverridesNow: () => [] }));

const at = new Date("2026-11-01T10:00:00Z");
const now = new Date("2026-11-09T10:00:00Z");
const fan: CustomPageMessageRow = {
  pageId: 1, chatFanId: 7, archiveId: 21, at, messageRef: "123", role: "fan", text: "my beach video please", textHash: "hash",
  sentByPage: false, media: 0, bought: false, priceMills: 0, replyTo: null,
};
const page = { id: 1, pageLabel: "mia-1", platform: "fansly", modelSlug: "mia" };
const scope = { principal: { kind: "agent", agentKeyId: 8 }, pages: [page] } as unknown as AgentCustomScope;
const db = { transaction: (run: (tx: object) => unknown) => run({}) } as unknown as Database;
const chat = { source: "fan_chat" as const, ref: "123", pageLabel: page.pageLabel, fanRef: "77", happenedAt: at.toISOString() };
const sale = { ...chat, source: "sale" as const, ref: "42" };
const quote = "beach video";
const row = { ...sale, id: 17, pageId: 1, fanId: 7, happenedAt: at, createdAt: at, status: "open", revision: "a".repeat(32) };
const facts = { kind: "tip", live: true, reversed: false, heldBy: null, fanId: 7, pageId: 1 };
const review = { id: row.id, verdict: "waiting" as const, revision: row.revision };
const post = async (item: AgentCustomFindingsBody["findings"][number]) =>
  (await agentPostCustomFindings({ db }, scope, { findings: [item] }, now)).findings[0]?.outcome;

beforeEach(() => {
  vi.resetAllMocks();
  repo.findCustomPageMessage.mockResolvedValue(fan);
  repo.findPageFanByInput.mockResolvedValue({ fanId: 7 });
  repo.findCustomFinding.mockResolvedValue(row);
  repo.findCustomSale.mockResolvedValue({ transactionId: 42, pageId: 1, fanId: 7, at, grossMills: 40_000 });
  repo.listCustomSaleFacts.mockResolvedValue(new Map([[42, facts]]));
  repo.insertCustomFinding.mockResolvedValue({ created: true, id: 17 });
  repo.dismissReviewedCustomFinding.mockResolvedValue(true);
});

describe("The reader's evidence", () => {
  it("uses the buyer's own words and time, and does not turn an agreed price into a payment", async () => {
    expect(await post({ ...chat, quote: "my new beach video" })).toBe("unverified");
    expect(await post({ ...chat, quote, happenedAt: now.toISOString() })).toBe("unverified");
    for (const mismatch of [{ chatFanId: 9 }, { sentByPage: true }, { role: "model" }, { at: null }]) {
      repo.findCustomPageMessage.mockResolvedValueOnce({ ...fan, ...mismatch });
      expect(await post({ ...chat, quote })).toBe("unverified");
    }
    expect(repo.insertCustomFinding).not.toHaveBeenCalled();
    expect(await post({ ...chat, quote, amountMills: 500_000 })).toBe("created");
    expect(repo.insertCustomFinding).toHaveBeenCalledWith(db, expect.objectContaining({ amountMills: null, fanId: 7, happenedAt: at }));
  });

  it("requires a real tip and an exact note or fan message, preserving Hub's amount", async () => {
    repo.findCustomSale.mockResolvedValueOnce({ transactionId: 42, pageId: 2, fanId: 7 });
    expect(await post({ ...sale, source: "shift_report", quote })).toBe("not_found");
    expect(await post({ ...sale, quote })).toBe("unverified");
    for (const mismatch of [{ kind: "subscription" }, { kind: "message_purchase" }, { reversed: true }, { live: false }, { heldBy: 2 }]) {
      repo.listCustomSaleFacts.mockResolvedValueOnce(new Map([[42, { ...facts, ...mismatch }]]));
      expect(await post({ ...sale, quote, proofRef: "123" })).toBe("unverified");
    }
    expect(repo.insertCustomFinding).not.toHaveBeenCalled();
    repo.customTipNote.mockResolvedValue("my beach video");
    expect(await post({ ...sale, quote, amountMills: 90_000 })).toBe("created");
    expect(repo.insertCustomFinding).toHaveBeenCalledWith(db, expect.objectContaining({ amountMills: 40_000 }));
  });

  it("a thank-you for an unrelated video, a locked offer or a reply before payment cannot support a handoff", () => {
    const sent = { ...fan, at: new Date("2026-11-07"), role: "model", sentByPage: true, media: 1, messageRef: "file", priceMills: 1000, bought: true };
    const reply = { ...fan, at: now, replyTo: "file", text: "loved it" };
    const base = { fanId: 7, since: at, sent, reply };
    expect(repliedToFile(base)).toBe(true);
    for (const change of [{ replyTo: null }, { replyTo: "another" }, { at }, { chatFanId: 10 }]) {
      expect(repliedToFile({ ...base, reply: { ...reply, ...change } })).toBe(false);
    }
    expect(repliedToFile({ ...base, sent: { ...sent, bought: false } })).toBe(false);
    expect(repliedToFile({ ...base, since: now })).toBe(false);
  });

  it("shows a likely handoff with an identifiable file even without a native reply, without resolving the finding", async () => {
    const file = { ...fan, archiveId: 31, messageRef: "234", text: "your beach custom", textHash: "file-hash",
      at: new Date("2026-11-07"), role: "model", sentByPage: true, media: 1, priceMills: 1_000, bought: true };
    const input = { ...sale, review: { ...review, verdict: "delivery" as const, deliveryRef: file.messageRef } };
    const valid = (item: unknown) => agentCustomFindingsBodySchema.safeParse({ findings: [item] }).success;
    expect(valid(input)).toBe(true);
    expect(valid({ ...input, review: { ...input.review, deliveryRef: undefined } })).toBe(false);
    expect(valid({ ...input, review: { ...input.review, verdict: "reply" } })).toBe(false);
    expect(valid({ ...input, review: { ...input.review, verdict: "unclear" } })).toBe(false);
    for (const mismatch of [{ text: " " }, { text: null }, { media: 0 }, { chatFanId: 2 }, { pageId: 2 }, { sentByPage: false },
      { role: "fan" }, { bought: false }, { at: new Date(at.getTime() - 1) }, { at: new Date(now.getTime() + 1) }]) {
      repo.findCustomPageMessage.mockResolvedValueOnce({ ...file, ...mismatch });
      expect(await post(input)).toBe("unverified");
    }
    expect(repo.insertCustomFindingEvent).not.toHaveBeenCalled();
    repo.findCustomPageMessage.mockResolvedValueOnce(file);
    expect(await post(input)).toBe("reviewed");
    const event = repo.insertCustomFindingEvent.mock.calls[0]![1];
    expect(event.changes).toMatchObject({ verdict: "delivery", deliveryId: file.archiveId, deliveryHash: file.textHash });
    expect(JSON.stringify(event)).not.toContain(file.text);
    expect(repo.insertCustomFinding).not.toHaveBeenCalled();
  });

  it("requires a real later reaction to support an uncaptioned file and never substitutes another reply target", async () => {
    const file = { ...fan, archiveId: 31, messageRef: "234", at: new Date("2026-11-07"), role: "model", sentByPage: true, media: 1, text: null };
    const reaction = { ...fan, at: now, text: "I loved the part at the beach" };
    const input = { ...sale, review: { ...review, verdict: "delivery" as const, deliveryRef: "234" }, proofRef: fan.messageRef };
    const messages = (reply: typeof reaction) => repo.findCustomPageMessage.mockImplementation(
      (_db, { messageRef }) => messageRef === file.messageRef ? file : reply,
    );
    for (const mismatch of [{ at }, { chatFanId: 12 }, { pageId: 2 }, { replyTo: "another" }, { text: "" }]) {
      messages({ ...reaction, ...mismatch });
      expect(await post(input)).toBe("unverified");
    }
    expect(repo.insertCustomFindingEvent).not.toHaveBeenCalled();
    messages(reaction);
    expect(await post(input)).toBe("reviewed");
    expect(repo.insertCustomFindingEvent.mock.calls[0]![1].changes).toMatchObject({ deliveryId: file.archiveId, proofId: fan.archiveId });
  });

  it("keeps a review advisory and refuses stale versions, closed findings, duplicate and foreign evidence", async () => {
    const input = { ...sale, review, proofRef: "123" };
    expect(agentCustomFindingsBodySchema.safeParse({ findings: [input] }).success).toBe(true);
    expect(agentCustomFindingsBodySchema.safeParse({ findings: [{ ...input, notCustom: true }] }).success).toBe(false);
    expect(agentCustomFindingsBodySchema.safeParse({ findings: [{ ...input, proofRef: undefined }] }).success).toBe(false);
    expect(await post({ ...input, review: { ...review, revision: "b".repeat(32) } })).toBe("unverified");
    repo.findCustomFinding.mockResolvedValueOnce({ ...row, status: "dismissed" });
    expect(await post(input)).toBe("unverified");
    repo.findCustomFinding.mockResolvedValueOnce({ ...row, pageId: 2 });
    expect(await post(input)).toBe("not_found");
    repo.findCustomFinding.mockResolvedValueOnce({ ...row, review: { verdict: "order" } });
    expect(await post(input)).toBe("already");
    repo.findCustomOrder.mockResolvedValue({ pageId: 1, fanId: 12, state: "recorded" });
    expect(await post({ ...input, review: { ...review, verdict: "order", code: "K-88" } })).toBe("unverified");
    expect(repo.insertCustomFindingEvent).not.toHaveBeenCalled();
    expect(await post(input)).toBe("reviewed");
    expect(repo.insertCustomFinding).not.toHaveBeenCalled();
    const event = repo.insertCustomFindingEvent.mock.calls[0]![1];
    expect(event.changes).toMatchObject({ verdict: "waiting", proofId: fan.archiveId });
    expect(JSON.stringify(event)).not.toContain(fan.text);
  });

  it("clears a confirmed new delivery but not a caption, reused file, reversal or human's decision", async () => {
    const file = { ...fan, archiveId: 31, messageRef: "234", at: new Date("2026-11-07"), role: "model", sentByPage: true, media: 1 };
    const receipt = { ...fan, at: now, text: "That's my beach video, I got the whole thing" };
    repo.findCustomPageMessage.mockImplementation((_db, { messageRef }) => messageRef === file.messageRef ? file : receipt);
    repo.freshCustomDelivery.mockResolvedValue(true);
    const input = { ...sale, proofRef: fan.messageRef, review: { ...review, verdict: "delivery" as const, deliveryRef: file.messageRef, resolve: true as const } };
    const valid = (item: unknown) => agentCustomFindingsBodySchema.safeParse({ findings: [item] }).success;
    expect(valid(input)).toBe(true);
    expect(valid({ ...input, proofRef: undefined })).toBe(false);
    expect(valid({ ...input, review: { ...review, resolve: true } })).toBe(false);
    repo.findCustomFinding.mockResolvedValueOnce({ ...row, manualOnly: true });
    expect(await post(input)).toBe("reviewed");
    for (const change of [{ reversed: true }, { live: false }, { heldBy: 22 }, { fanId: 9 }]) {
      repo.listCustomSaleFacts.mockResolvedValueOnce(new Map([[42, { ...facts, ...change }]]));
      expect(await post(input)).toBe("reviewed");
    }
    expect(repo.freshCustomDelivery).not.toHaveBeenCalled();
    repo.freshCustomDelivery.mockResolvedValueOnce(false);
    expect(await post(input)).toBe("reviewed");
    expect(repo.dismissReviewedCustomFinding).not.toHaveBeenCalled();
    const result = await agentPostCustomFindings({ db }, scope, { findings: [input] }, now);
    expect(result.findings[0]).toMatchObject({ outcome: "dismissed", id: row.id });
    expect(repo.dismissReviewedCustomFinding).toHaveBeenCalledWith({}, { id: row.id, reason: "delivered", agentKeyId: 8, at: now });
    expect(repo.insertCustomFindingEvent).toHaveBeenLastCalledWith({}, expect.objectContaining({
      event: "custom_finding.dismissed", changes: expect.objectContaining({ reason: "delivered", deliveryId: 31, proofId: 21 }),
    }));
  });

  it("keeps a tip separate from negotiations and an existing order, even for the same fan", async () => {
    const lead = { ...review, verdict: "lead" as const, resolve: true as const };
    const order = { ...review, verdict: "order" as const, resolve: true as const, code: "K-88" };
    repo.findCustomOrder.mockResolvedValue({ pageId: 1, fanId: 7, state: "recorded" });
    expect(await post({ ...sale, review: lead, proofRef: "123" })).toBe("unverified");
    expect(await post({ ...sale, review: order, proofRef: "123" })).toBe("reviewed");
    repo.findCustomFinding.mockResolvedValue({ ...row, source: chat.source, ref: chat.ref });
    repo.findCustomOrder.mockResolvedValueOnce({ pageId: 1, fanId: 7, state: "cancelled" });
    expect(await post({ ...chat, review: order, proofRef: "123" })).toBe("unverified");
    expect(repo.dismissReviewedCustomFinding).not.toHaveBeenCalled();
    expect(await post({ ...chat, review: lead, proofRef: "123" })).toBe("dismissed");
    expect(await post({ ...chat, review: order, proofRef: "123" })).toBe("dismissed");
    expect(repo.dismissReviewedCustomFinding.mock.calls.map(([, step]) => step.reason)).toEqual(["not_agreed", "duplicate"]);
  });

  it("leaves an unchosen tier in the candidate pool for a later request", async () => {
    const report = { ...sale, source: "shift_report" as const, review: { ...review, verdict: "lead" as const, resolve: true as const }, proofRef: "123" };
    repo.findCustomFinding.mockResolvedValue({ ...row, source: report.source });
    expect(await post(report)).toBe("unverified");
    repo.listCustomSaleFacts.mockResolvedValue(new Map([[42, { ...facts, kind: "subscription" }]]));
    expect(await post(report)).toBe("dismissed");
    expect(repo.dismissReviewedCustomFinding).toHaveBeenCalledWith({}, expect.objectContaining({ reason: "not_asked" }));
  });

  it("offers one changed case, skipping manual, current or just rechecked assessments without reading any chats", async () => {
    const app = { db } as Parameters<typeof agentCustomCandidates>[0];
    repo.listCustomCandidateTips.mockResolvedValue([]);
    repo.listCustomCandidateTiers.mockResolvedValue([]);
    const due = () => agentCustomCandidates(app, { pages: scope.pages, test: false }, now);
    const current = [{ ...row, review: { verdict: "order" } }, { ...row, id: 33, lastReviewedAt: now }, { ...row, id: 30, manualOnly: true }];
    repo.listBoardCustomFindings.mockResolvedValue(current);
    expect((await due()).nextReview).toBeNull();
    repo.listBoardCustomFindings.mockResolvedValue([...current, { ...row, id: 34, lastReviewedAt: at }, { ...row, id: 35, source: "fan_chat" }]);
    expect((await due()).nextReview).toBe("finding:34");
    expect(repo.customReaderChat).not.toHaveBeenCalled();
  });

  it("never fetches a chat outside the granted queue and bounds linked accounts to this model's granted pages", async () => {
    const app = { db } as Parameters<typeof agentCustomCandidates>[0];
    const pages = [page, { ...page, id: 2, pageLabel: "mia-2" }, { ...page, id: 3, modelSlug: "other", pageLabel: "other-1" }];
    repo.listCustomCandidateTips.mockResolvedValue([]);
    repo.listCustomCandidateTiers.mockResolvedValue([]);
    repo.listBoardCustomFindings.mockResolvedValue([row]);
    expect((await agentCustomCandidates(app, { pages, test: false, context: "finding:99" }, now)).context).toBeNull();
    repo.findCustomOrder.mockResolvedValue({ pageId: 99, fanRef: "77", fanId: 7 });
    expect((await agentCustomCandidates(app, { pages, test: false, context: "K-88" }, now)).context).toBeNull();
    expect(repo.customReaderChat).not.toHaveBeenCalled();
    expect(repo.listBoardCustomFindings).toHaveBeenCalledWith(db, expect.objectContaining({ pageIds: [1, 2, 3], realm: "live" }));
    repo.listPersonFans.mockResolvedValue([{ id: 7 }, { id: 18 }]);
    repo.customReaderChat.mockResolvedValue({ chat: [], messageCount: 1 });
    repo.customReaderHistory.mockResolvedValue({ truncated: false });
    const data = await agentCustomCandidates(app, { pages, test: false, context: "finding:17" }, now);
    expect(data.context?.truncated).toBe(true);
    expect(repo.customReaderHistory).toHaveBeenCalledWith(db, expect.objectContaining({ pageIds: [1, 2], fanIds: [7, 18] }));
  });
});
