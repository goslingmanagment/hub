import { describe, expect, it } from "vitest";

import type { ApprovedOnlyfansPublication, PublicationRecord, PublicationUploadRecord } from "@agency_hub_core/db";

import {
  onlyfansCommandFor,
  onlyfansDispatchPlan,
  onlyfansMinutePlan,
  onlyfansOutcome,
  onlyfansStillInWindow,
  onlyfansUploadCredits,
  onlyfansUploadReadiness,
  publicationActionId,
  publicationUploadRequestId,
} from "../apps/runtime/src/services/publications-onlyfans.ts";
import { onlyfansPostLock, pagePublishingLock, type OnlyfansSending } from "../apps/runtime/src/services/publications-onlyfans-hold.ts";

// OnlyFans wall posts (plan PR 4b): when a publication goes out and how, what
// its action's outcome means for it, and that nothing goes out late. The
// sending itself, once and only once, is in publications-onlyfans.integration.

const NOW = new Date("2026-10-24T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(NOW.getTime() + ms);

function record(overrides: Partial<PublicationRecord> = {}): PublicationRecord {
  return {
    id: 7, pageId: 3, pageLabel: "lora-of", platform: "onlyfans", kind: "subscriber_post", status: "approved", version: 1,
    text: "hello", publishAt: at(2 * DAY), expiresAt: null, wallRefs: [], tierRefs: [], priceMills: null, repost: false, pinWallRefs: [], replyLock: [], subscribersOnly: false, extraAttachments: [],
    findings: [], authorKind: "human", authorUserId: 1, authorAgentKeyId: null, idempotencyKey: null, approvedRevisionId: 9,
    platformPostRef: null, vaultAlbumRef: null, statusReason: null, previousPublicationId: null, createdAt: NOW, updatedAt: NOW, statusChangedAt: NOW,
    withdrawal: null, deletion: null,
    media: [
      { role: "media", position: 1, source: "vault", platformMediaRef: "222", fileId: null, attachment: 0 },
      { role: "media", position: 0, source: "vault", platformMediaRef: "111", fileId: null, attachment: 0 },
    ],
    ...overrides,
  };
}

describe("OnlyFans publications: when and how", () => {
  it("posts go into OnlyFans' schedule at once however far ahead, or now when minutes away; stories at their time", () => {
    expect(onlyfansDispatchPlan({ kind: "subscriber_post", publishAt: at(8 * DAY), now: NOW })).toEqual({ action: "send", mode: "scheduled" });
    expect(onlyfansDispatchPlan({ kind: "subscriber_post", publishAt: at(120 * DAY), now: NOW })).toEqual({ action: "send", mode: "scheduled" });
    expect(onlyfansDispatchPlan({ kind: "subscriber_post", publishAt: at(6 * DAY), now: NOW })).toEqual({ action: "send", mode: "scheduled" });
    expect(onlyfansDispatchPlan({ kind: "subscriber_post", publishAt: at(MIN), now: NOW })).toEqual({ action: "send", mode: "now" });
    expect(onlyfansDispatchPlan({ kind: "story", publishAt: at(MIN), now: NOW })).toEqual({ action: "wait" });
    expect(onlyfansDispatchPlan({ kind: "story", publishAt: at(-10 * MIN), now: NOW })).toEqual({ action: "send", mode: "story" });
  });

  it("nothing goes out more than 30 minutes late", () => {
    expect(onlyfansDispatchPlan({ kind: "story", publishAt: at(-31 * MIN), now: NOW })).toEqual({ action: "missed" });
    expect(onlyfansDispatchPlan({ kind: "subscriber_post", publishAt: at(-31 * MIN), now: NOW })).toEqual({ action: "missed" });
    expect(onlyfansStillInWindow("story", at(-29 * MIN), NOW)).toBe(true);
    expect(onlyfansStillInWindow("story", at(-31 * MIN), NOW)).toBe(false);
    // A scheduled post's date is frozen in its action: once it is not in the future, it cannot be sent.
    expect(onlyfansStillInWindow("scheduled", at(2 * MIN), NOW)).toBe(true);
    expect(onlyfansStillInWindow("scheduled", at(30_000), NOW)).toBe(false);
  });

  it("the command carries the approved content, the frozen date, whole expiry days and the banned-word stop", () => {
    const post = onlyfansCommandFor(record({ expiresAt: at(5 * DAY) }), "scheduled");
    expect(post).toEqual({
      action: "post_create", pageId: 3, text: "hello", mediaFiles: ["111", "222"],
      scheduledDate: at(2 * DAY).toISOString(), expireDays: 3, blockBannedWords: "strict_ban", reuseProviderOperation: false,
    });
    expect(onlyfansCommandFor(record(), "now")).not.toHaveProperty("scheduledDate");
    const story = onlyfansCommandFor(record({ kind: "story", text: "", media: [{ role: "media", position: 0, source: "vault", platformMediaRef: "333", fileId: null, attachment: 0 }] }), "story");
    expect(story).toEqual({ action: "story_create", pageId: 3, mediaFiles: ["333"], reuseProviderOperation: false });
    expect(() => onlyfansCommandFor(record({ media: [{ role: "media", position: 0, source: "file", platformMediaRef: null, fileId: 4, attachment: 0 }] }), "now"))
      .toThrow(/no uploaded OnlyFans id/);
  });

  it("one action id per publication, approval and kind", () => {
    const id = publicationActionId(7, 9, "create");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(publicationActionId(7, 9, "create")).toBe(id);
    expect(publicationActionId(7, 10, "create")).not.toBe(id);
    expect(publicationActionId(7, 9, "withdraw")).not.toBe(id);
  });
});

describe("OnlyFans publications: what the action's outcome means", () => {
  const intent = (state: string, extra: Partial<{ remoteId: string | null; errorCode: string | null; responseData: unknown }> = {}) =>
    ({ state, remoteId: null, errorCode: null, responseData: null, ...extra });

  it("accepted is scheduled with the platform's id; a story still preparing is processing", () => {
    expect(onlyfansOutcome(intent("confirmed", { remoteId: "700001" }), "scheduled"))
      .toEqual({ kind: "settled", to: "scheduled", platformPostRef: "700001", reason: null, autostop: false });
    expect(onlyfansOutcome(intent("confirmed", { remoteId: "5", responseData: { isReady: false } }), "story"))
      .toMatchObject({ to: "processing", platformPostRef: "5" });
  });

  it("a lost or unexpected answer is unknown, never a retry; an authorization refusal stops the page", () => {
    expect(onlyfansOutcome(intent("prepared"), "now")).toEqual({ kind: "pending" });
    expect(onlyfansOutcome(intent("dispatching"), "now")).toEqual({ kind: "pending" });
    expect(onlyfansOutcome(intent("indeterminate", { errorCode: "vendor_http_502" }), "now")).toMatchObject({ to: "unknown", autostop: false });
    expect(onlyfansOutcome(intent("partial"), "now")).toMatchObject({ to: "unknown" });
    expect(onlyfansOutcome(intent("rejected", { errorCode: "vendor_http_422" }), "now")).toMatchObject({ to: "rejected", autostop: false });
    expect(onlyfansOutcome(intent("rejected", { errorCode: "vendor_http_401" }), "now")).toMatchObject({ to: "rejected", autostop: true });
    expect(onlyfansOutcome(intent("cancelled"), "story")).toMatchObject({ to: "missed" });
  });
});

describe("new files on OnlyFans (plan PR 4c)", () => {
  const upload = (overrides: Partial<PublicationUploadRecord> = {}): PublicationUploadRecord => ({
    id: 1, publicationId: 7, revisionId: 9, role: "media", position: 0, fileId: 5, ofapiMediaSourceId: "s", captureJobId: "j",
    estimatedCredits: 3, createdAt: NOW, jobState: "complete", jobReason: null, uploadStatus: "completed", mediaRef: "ofapi_media_abc", ...overrides,
  });
  const withFile = record({ media: [
    { role: "media", position: 0, source: "file", platformMediaRef: null, fileId: 5, attachment: 0 },
    { role: "media", position: 1, source: "vault", platformMediaRef: "111", fileId: null, attachment: 0 },
  ] });

  it("the post goes with the upload's one-use id in the file's place, vault media by their own", () => {
    const readiness = onlyfansUploadReadiness(withFile, [upload()]);
    expect(readiness.state).toBe("ready");
    const command = onlyfansCommandFor(withFile, "scheduled", readiness.state === "ready" ? readiness.tokens : new Map());
    expect(command).toMatchObject({ action: "post_create", mediaFiles: ["ofapi_media_abc", "111"] });
    expect(() => onlyfansCommandFor(withFile, "scheduled")).toThrow(/no uploaded OnlyFans id/);
  });

  it("waits while an upload runs or the owner paused uploads; a failed or unanswered one fails, never re-sent", () => {
    expect(onlyfansUploadReadiness(withFile, [])).toEqual({ state: "waiting", reason: "upload_not_started" });
    expect(onlyfansUploadReadiness(withFile, [upload({ jobState: "retry_wait", uploadStatus: "processing", mediaRef: null })])).toEqual({ state: "waiting", reason: "uploading" });
    expect(onlyfansUploadReadiness(withFile, [upload({ jobState: "blocked", jobReason: "background_paused", mediaRef: null })]).state).toBe("waiting");
    expect(onlyfansUploadReadiness(withFile, [upload({ jobState: "blocked", jobReason: "upload_failed", uploadStatus: "failed", mediaRef: null })]))
      .toEqual({ state: "failed", reason: "upload_upload_failed" });
    expect(onlyfansUploadReadiness(withFile, [upload({ jobState: "blocked", jobReason: "dispatch_indeterminate", mediaRef: null })]).state).toBe("failed");
  });

  it("an upload is costed by OnlyFansAPI's byte tariff and keyed per file of an approval", () => {
    expect(onlyfansUploadCredits(1)).toBe(1);
    expect(onlyfansUploadCredits(20_000_000)).toBe(60);
    expect(publicationUploadRequestId(7, 9, "media", 0)).toBe(publicationUploadRequestId(7, 9, "media", 0));
    expect(publicationUploadRequestId(7, 10, "media", 0)).not.toBe(publicationUploadRequestId(7, 9, "media", 0));
  });
});

describe("OnlyFans publications: what holds them", () => {
  const OPEN: OnlyfansSending = { publishingEnabled: true, onlyfansEnabled: true, keyCapabilities: null };
  const item = (id: number, publishAt: Date, overrides: Partial<ApprovedOnlyfansPublication> = {}): ApprovedOnlyfansPublication => ({
    id, pageId: 3, kind: "subscriber_post", publishAt, pageEnabled: true, newFiles: true, statusReason: null, ...overrides,
  });
  const plan = (items: ApprovedOnlyfansPublication[], sending: Partial<OnlyfansSending> = {}, creditLimit = 50) => {
    const made = onlyfansMinutePlan(items, { now: NOW, sending: { ...OPEN, ...sending }, creditLimit });
    return { missed: made.missed, locked: made.locked.map(({ item: held, lock }) => `${held.id}:${lock}`), live: made.live.map(({ id }) => id) };
  };

  it("a post past its window is missed before anything is uploaded for it; one inside the window still goes", () => {
    expect(plan([item(1, at(-DAY)), item(2, at(-31 * MIN)), item(3, at(-29 * MIN)), item(4, at(DAY))])).toEqual({
      missed: [{ id: 1, reason: "window_passed" }, { id: 2, reason: "window_passed" }], locked: [], live: [3, 4],
    });
  });

  it("a closed switch leaves no post approved without a word: the late are missed with it named, the rest held", () => {
    expect(plan([item(1, at(-DAY)), item(2, at(DAY))], { onlyfansEnabled: false })).toEqual({
      missed: [{ id: 1, reason: "window_passed after held: onlyfans_posts_off" }], locked: ["2:onlyfans_posts_off"], live: [],
    });
    // The note on the row says what held it while its time passed, even once that is lifted.
    expect(plan([item(1, at(-DAY), { statusReason: "held: onlyfans_posts_off" })]).missed)
      .toEqual([{ id: 1, reason: "window_passed after held: onlyfans_posts_off" }]);
  });

  it("a paused page holds its own posts alone; a credit ceiling of 0 holds them all", () => {
    expect(plan([item(1, at(DAY), { pageEnabled: false }), item(2, at(DAY))])).toEqual({ missed: [], locked: ["1:page_publishing_off"], live: [2] });
    expect(plan([item(1, at(DAY))], {}, 0).locked).toEqual(["1:post_credits_paused"]);
  });

  it("the key's declared scope: a post needs commands, its new files uploads; no declaration refuses nothing", () => {
    const lock = (keyCapabilities: string[] | null, newFiles: boolean) => onlyfansPostLock({ ...OPEN, keyCapabilities }, { newFiles });
    expect(lock(null, true)).toBeNull();
    expect(lock(["reads", "webhooks", "links"], false)).toBe("key_scope_no_posts");
    expect(lock(["reads", "vault"], true)).toBe("key_scope_no_posts");
    expect(lock(["reads", "commands"], true)).toBe("key_scope_no_uploads");
    expect(lock(["reads", "commands"], false)).toBeNull();
    expect(lock(["reads", "commands", "uploads"], true)).toBeNull();
  });

  it("the settings name what stops each page: OnlyFans' own switch leaves a Fansly page alone", () => {
    const on = { enabled: true, autostoppedAt: null };
    const closed = { ...OPEN, onlyfansEnabled: false };
    expect(pagePublishingLock({ platform: "onlyfans" }, on, closed)).toBe("onlyfans_posts_off");
    expect(pagePublishingLock({ platform: "fansly" }, on, closed)).toBeNull();
    expect(pagePublishingLock({ platform: "fansly" }, { enabled: true, autostoppedAt: NOW }, OPEN)).toBe("page_publishing_off");
    expect(pagePublishingLock({ platform: "fansly" }, on, { ...OPEN, publishingEnabled: false })).toBe("publishing_off");
    expect(pagePublishingLock({ platform: "onlyfans" }, on, OPEN)).toBeNull();
  });
});
