import { describe, expect, it } from "vitest";

import type { FanslyWriteCommandRecord, PageFanslyVaultAlbum } from "@agency_hub_core/db";
import { buildFanslyWireBody } from "@agency_hub_core/fansly";

import { canParseFanslyCatalogObservation } from "../apps/runtime/src/services/canonicalize/fansly-catalog.ts";
import {
  decideVaultAlbumRemoval,
  storedDeleteOf,
  vaultAlbumCommandStanding,
  VAULT_ALBUM_REMOVAL_CONFIRM_WAIT_MS,
} from "../apps/runtime/src/services/vault-album-removals.ts";
import {
  albumCommandIdOfSubject,
  albumOfListing,
  albumReadProved,
  albumWalkProofPayload,
  fanslyAlbumVerifySubject,
  nextAlbumRead,
  readAlbumPage,
  type FanslyAlbumReads,
} from "../apps/runtime/src/sync/fansly/publish/album-reads.ts";
import { readWriteAnswer } from "../apps/runtime/src/sync/fansly/publish/answers.ts";
import { deriveFanslyAlbumRemovalCommand } from "../apps/runtime/src/sync/fansly/publish/derive.ts";

// An agent's removal of cards from a Fansly vault album and its delete of one
// (0477): the requests and answers as the site's «Remove» and «Delete Album»
// showed them live (2026-12-21), when a removal is answered from the command
// Hub holds, and what Hub's own reads after the answer make of it.

const ASKED = new Date("2026-12-21T15:30:00Z");
const SETTLED = new Date("2026-12-21T15:31:00Z");
const T3 = "971156012134322176";
const T4 = "971157373332762624";
const T5 = "991421032055189504";

function removal(overrides: Partial<FanslyWriteCommandRecord> & { mediaRefs?: string[] | null } = {}): FanslyWriteCommandRecord {
  const { mediaRefs = [T3, T4], ...rest } = overrides;
  return {
    id: 700, pageId: 7, dispatchId: null, publicationId: null, step: "album_media_remove", item: "", priority: "background",
    notBefore: ASKED, notAfter: null, state: "queued", stateReason: null, workId: 1, attemptId: null, notSentCount: 0,
    request: null, requestFingerprint: null, result: null, httpStatus: null, observationId: null,
    createdAt: ASKED, admittedAt: null, settledAt: null, postRef: null,
    albumRemoval: { albumRef: "991419537482080256", albumTitle: "CG-TEST remove", mediaRefs },
    ...rest,
  };
}

function albumReads(overrides: Partial<FanslyAlbumReads> = {}): FanslyAlbumReads {
  return { v: 1, kind: "album", commandId: 700, albumRef: "991419537482080256", mode: "cards", startedAt: "2026-12-21T15:31:30.000Z", ...overrides };
}

function work(result: unknown, overrides: { createdAt?: Date; closedAt?: Date | null } = {}) {
  return { id: 90, createdAt: overrides.createdAt ?? new Date(SETTLED.getTime() + 1_000), closedAt: overrides.closedAt === undefined ? new Date(SETTLED.getTime() + 20_000) : overrides.closedAt, result };
}

describe("the requests and their answers (live 2026-12-21)", () => {
  it("sends the album and all the cards at once, each once, at most 100; a delete the album alone", () => {
    expect(JSON.parse(buildFanslyWireBody("publish.vault_album_media_remove", { albumId: "11", mediaIds: [T3, T4] })!)).toEqual({ albumId: "11", mediaIds: [T3, T4] });
    expect(() => buildFanslyWireBody("publish.vault_album_media_remove", { albumId: "11", mediaIds: [T3, T3] })).toThrow(RangeError);
    expect(() => buildFanslyWireBody("publish.vault_album_media_remove", { albumId: "11", mediaIds: [] })).toThrow(RangeError);
    expect(() => buildFanslyWireBody("publish.vault_album_media_remove", { albumId: "11", mediaIds: Array.from({ length: 101 }, (_, i) => String(i + 1)) })).toThrow(RangeError);
    expect(JSON.parse(buildFanslyWireBody("publish.vault_album_delete", { albumId: "11" })!)).toEqual({ albumId: "11" });
    expect(() => buildFanslyWireBody("publish.vault_album_delete", { albumId: " " })).toThrow(RangeError);
  });

  it("reads a removal's answer as the ids asked (a card that was not there too), and a delete's by its deletedAt", () => {
    const params = { albumId: "11", mediaIds: [T3, T4] };
    const echoed = [{ mediaId: T3, albumId: "11", accountId: "1" }, { mediaId: T4, albumId: "11", accountId: "1" }];
    expect(readWriteAnswer("album_media_remove", echoed, params)).toEqual({ ok: true, result: { albumId: "11", named: 2 } });
    expect(readWriteAnswer("album_media_remove", echoed.slice(0, 1), params)).toEqual({ ok: false, reason: "answer_media_differ" });
    expect(readWriteAnswer("album_media_remove", echoed.map((row) => ({ ...row, albumId: "12" })), params)).toEqual({ ok: false, reason: "answer_album_differs" });
    const deleted = { id: "11", accountId: "1", pos: 6, title: "CG-TEST", description: "", type: null, status: 0, version: 1, deletedAt: 1797867603509 };
    expect(readWriteAnswer("album_delete", deleted, { albumId: "11" })).toEqual({ ok: true, result: { albumId: "11", deletedAtMs: 1797867603509 } });
    expect(readWriteAnswer("album_delete", { ...deleted, deletedAt: undefined }, { albumId: "11" })).toEqual({ ok: false, reason: "answer_without_deleted_at" });
    expect(readWriteAnswer("album_delete", { ...deleted, id: "12" }, { albumId: "11" })).toEqual({ ok: false, reason: "answer_album_differs" });
  });

  it("is derived from the command's own row, and only for a removal or a delete", () => {
    expect(deriveFanslyAlbumRemovalCommand({ command: removal() })).toMatchObject({
      ok: true, request: { spec: "publish.vault_album_media_remove", params: { albumId: "991419537482080256", mediaIds: [T3, T4] } },
    });
    expect(deriveFanslyAlbumRemovalCommand({ command: removal({ step: "album_delete", mediaRefs: null }) })).toMatchObject({
      ok: true, request: { spec: "publish.vault_album_delete", params: { albumId: "991419537482080256" } },
    });
    expect(deriveFanslyAlbumRemovalCommand({ command: removal({ albumRemoval: null }) })).toEqual({ ok: false, reason: "no_album" });
    expect(deriveFanslyAlbumRemovalCommand({ command: removal({ step: "album_edit" }) })).toEqual({ ok: false, reason: "step_needs_publication" });
  });
});

describe("whether a removal goes", () => {
  const decide = (mediaRefs: string[], commands: FanslyWriteCommandRecord[] = []) => decideVaultAlbumRemoval({ commands, mediaRefs });

  it("goes when the album has none; the same cards under way answer from it, others wait for it", () => {
    expect(decide([T3, T4])).toEqual({ kind: "go" });
    const queued = removal();
    expect(decide([T4, T3], [queued])).toEqual({ kind: "repeat", command: queued });
    expect(decide([T3], [queued])).toEqual({ kind: "refused", reason: "remove_in_progress" });
    // A refused one never went: it holds nothing back.
    expect(decide([T3], [removal({ state: "refused", stateReason: "publishing_off" })])).toEqual({ kind: "go" });
  });

  it("never sends the same cards again after an unknown end; after an answer, while it is the album's latest", () => {
    const lost = removal({ id: 701, state: "unknown", stateReason: "no_answer:timeout", settledAt: SETTLED });
    const other = removal({ id: 702, state: "answered", settledAt: SETTLED, mediaRefs: [T5] });
    expect(decide([T3, T4], [other, lost])).toEqual({ kind: "repeat", command: lost });
    const answered = removal({ id: 703, state: "answered", settledAt: SETTLED });
    expect(decide([T3, T4], [answered])).toEqual({ kind: "repeat", command: answered });
    // Another removal came after it: the same cards again are a new ask (they came back).
    expect(decide([T3, T4], [other, answered])).toEqual({ kind: "go" });
    // Fansly said no: the cards stayed, the same ask goes again.
    expect(decide([T3, T4], [removal({ state: "rejected", stateReason: "fansly_http_400", settledAt: SETTLED })])).toEqual({ kind: "go" });
  });
});

describe("where a removal or a delete stands", () => {
  const answered = removal({ state: "answered", settledAt: SETTLED });
  const at = (ms: number) => new Date(SETTLED.getTime() + ms);
  const stand = (command: FanslyWriteCommandRecord, w: ReturnType<typeof work> | null, now = at(60_000)) => vaultAlbumCommandStanding({ command, work: w, now });

  it("is the command's state until Fansly answered", () => {
    expect(stand(removal(), null)).toMatchObject({ outcome: "accepted", reason: "command_queued", askRead: false });
    expect(stand(removal({ state: "rejected", stateReason: "fansly_http_400" }), null)).toMatchObject({ outcome: "rejected", reason: "fansly_http_400" });
    expect(stand(removal({ state: "refused", stateReason: "window_passed" }), null)).toMatchObject({ outcome: "not_sent", reason: "window_passed" });
  });

  it("after the answer, waits for Hub's own read of the album, asked for after it", () => {
    expect(stand(answered, null)).toMatchObject({ outcome: "accepted", reason: "remove_answered_read_pending", askRead: true });
    // A read from before the answer says nothing of it.
    expect(stand(answered, work(albumReads(), { createdAt: new Date(SETTLED.getTime() - 1_000) }))).toMatchObject({ outcome: "accepted", askRead: true });
    expect(stand(answered, work(albumReads(), { closedAt: null }))).toMatchObject({ outcome: "accepted", askRead: false });
    // None within 30 minutes: unknown, and no more asking.
    expect(stand(answered, null, at(VAULT_ALBUM_REMOVAL_CONFIRM_WAIT_MS + 1))).toMatchObject({ outcome: "unknown", reason: "remove_unconfirmed_read_failed", askRead: false });
  });

  it("is removed only when the whole album read after it shows none of the cards; else unknown, naming the ones still there", () => {
    const listing = { listed: true, itemCount: 4, lastItemRef: "1" };
    const whole = (cards: string[]) => work(albumReads({ listing, cards, ended: true, pages: 2 }));
    expect(stand(answered, whole(["1", "2", T5]))).toMatchObject({ outcome: "removed", reason: "removed_confirmed_by_read", stillInAlbum: null });
    expect(stand(answered, whole(["1", T4]))).toMatchObject({ outcome: "unknown", reason: "still_in_album:1", stillInAlbum: [T4] });
    expect(stand(answered, work(albumReads({ listing, cards: ["1"], failed: "page_cap" })))).toMatchObject({ outcome: "unknown", reason: "remove_unconfirmed_read_page_cap" });
    expect(stand(answered, work(albumReads({ listing: { listed: false, itemCount: null, lastItemRef: null } })))).toMatchObject({ outcome: "unknown", reason: "remove_unconfirmed_album_not_listed" });
    // A lost answer is read like an answered one: a read that shows none of the cards says they are gone.
    const lost = removal({ state: "unknown", stateReason: "no_answer:timeout", settledAt: SETTLED });
    expect(stand(lost, null)).toMatchObject({ outcome: "unknown", reason: "remove_no_answer:timeout:read_pending", askRead: true });
    expect(stand(lost, whole(["1"]))).toMatchObject({ outcome: "removed" });
  });

  it("a delete is deleted only when the page's album list after it no longer has the album", () => {
    const deleted = removal({ step: "album_delete", mediaRefs: null, state: "answered", settledAt: SETTLED });
    const listed = (yes: boolean) => work(albumReads({ mode: "listed", listing: { listed: yes, itemCount: yes ? 3 : null, lastItemRef: null } }));
    expect(stand(deleted, null)).toMatchObject({ outcome: "accepted", reason: "delete_answered_read_pending", askRead: true });
    expect(stand(deleted, listed(false))).toMatchObject({ outcome: "deleted", reason: "deleted_confirmed_by_read" });
    expect(stand(deleted, listed(true))).toMatchObject({ outcome: "unknown", reason: "delete_still_listed" });
    expect(stand({ ...deleted, state: "unknown", stateReason: "answer_without_deleted_at" }, listed(false))).toMatchObject({ outcome: "deleted" });
  });
});

describe("a delete Hub holds already", () => {
  const album = (albumRef: string, title: string): PageFanslyVaultAlbum => ({ albumRef, title, description: "", lastObservedAt: ASKED });
  const deleteOf = (albumRef: string, title: string, state: FanslyWriteCommandRecord["state"] = "answered") =>
    removal({ step: "album_delete", state, mediaRefs: null, albumRemoval: { albumRef, albumTitle: title, mediaRefs: null } });

  it("by its id; by the title of an album Hub no longer lists, when one; a refused one is none", () => {
    const gone = deleteOf("21", "PPV-018 старое");
    expect(storedDeleteOf([gone], [], { albumRef: "21" })).toBe(gone);
    expect(storedDeleteOf([gone], [], { title: " PPV-018 старое " })).toBe(gone);
    // Still listed (the delete did not take): its title names the album, not the command.
    expect(storedDeleteOf([gone], [album("21", "PPV-018 старое")], { title: "PPV-018 старое" })).toBeNull();
    // Two deleted albums of one title: Hub cannot tell which.
    expect(storedDeleteOf([gone, deleteOf("22", "PPV-018 старое")], [], { title: "PPV-018 старое" })).toBeNull();
    expect(storedDeleteOf([deleteOf("23", "X", "refused")], [], { albumRef: "23" })).toBeNull();
  });
});

describe("Hub's own reads after a removal or a delete", () => {
  const listingAnswer = {
    albums: [
      { id: "726541241117847553", title: null, type: 38000, itemCount: 243, lastItemId: "5" },
      { id: "991419537482080256", title: "CG-TEST remove 2026-12-21", type: null, itemCount: 2, lastItemId: "991421049381863424" },
    ],
    aggregationData: {},
  };
  const page = (ids: Array<[string, string]>) => ({
    albumMedia: ids.map(([id, mediaId]) => ({ id, mediaId, albumId: "991419537482080256", createdAt: 1797867557416, customFilename: `${mediaId}.jpeg` })),
    media: [],
  });

  it("read the album list first, then (a removal) the album from its head to an empty page", () => {
    expect(fanslyAlbumVerifySubject(700)).toBe("vault-album:700");
    expect(albumCommandIdOfSubject({ subject: "vault-album:700" })).toBe(700);
    expect(albumCommandIdOfSubject({ subject: "post:700" })).toBeNull();
    expect(nextAlbumRead(albumReads())).toEqual({ spec: "vault.albums" });
    expect(albumOfListing(listingAnswer, "991419537482080256")).toEqual({ listed: true, itemCount: 2, lastItemRef: "991421049381863424" });
    expect(albumOfListing(listingAnswer, "1")).toEqual({ listed: false, itemCount: null, lastItemRef: null });
    expect(albumOfListing({ nope: [] }, "1")).toBeNull();
    const listed = albumReads({ listing: albumOfListing(listingAnswer, "991419537482080256")! });
    expect(nextAlbumRead(listed)).toEqual({ spec: "vault.media", before: "0" });
    expect(nextAlbumRead({ ...listed, mode: "listed" })).toBeNull();
    expect(nextAlbumRead(albumReads({ listing: { listed: false, itemCount: null, lastItemRef: null } }))).toBeNull();
  });

  it("a read that saw exactly the list's count proves the album whole, as the catalog's walk journals it", () => {
    const listed = albumReads({ listing: { listed: true, itemCount: 2, lastItemRef: "991421049381863424" } });
    let reads = readAlbumPage(listed, { response: page([["991421049381863424", T5], ["991419596781133826", T4]]), before: "0", observationId: 41 });
    expect(reads).toMatchObject({ pages: 1, cards: [T5, T4], before: "991419596781133826" });
    expect(nextAlbumRead(reads)).toEqual({ spec: "vault.media", before: "991419596781133826" });
    reads = readAlbumPage(reads, { response: page([]), before: "991419596781133826", observationId: 42 });
    expect(reads).toMatchObject({ pages: 2, ended: true });
    expect(nextAlbumRead(reads)).toBeNull();
    expect(albumReadProved(reads)).toBe(true);
    const payload = albumWalkProofPayload(reads, "2026-12-21T15:32:00.000Z")!;
    expect(payload).toMatchObject({ albumRef: "991419537482080256", vaultKind: "creator", pages: 2, expectedCount: 2, seenMediaRefs: [T5, T4], observationRefs: [41, 42] });
    // The catalog family takes it as a whole walk (its own parser).
    expect(canParseFanslyCatalogObservation({ kind: "vault_album_walk_completed", payload, accountId: 7 })).toBe(true);
    // A count that does not add up proves nothing: nothing is journaled.
    const short = readAlbumPage(readAlbumPage({ ...listed, listing: { ...listed.listing!, itemCount: 3 } }, { response: page([["9", T5]]), before: "0", observationId: 43 }), { response: page([]), before: "9", observationId: 44 });
    expect(short.ended).toBe(true);
    expect(albumWalkProofPayload(short, "2026-12-21T15:32:00.000Z")).toBeNull();
  });

  it("an empty first page of an album the list counts cards in, or a cursor that does not move, stops the read", () => {
    const listed = albumReads({ listing: { listed: true, itemCount: 2, lastItemRef: "1" } });
    expect(readAlbumPage(listed, { response: page([]), before: "0", observationId: 1 })).toMatchObject({ failed: "empty_first_page_on_non_empty_album" });
    expect(readAlbumPage({ ...listed, listing: { listed: true, itemCount: 0, lastItemRef: null } }, { response: page([]), before: "0", observationId: 1 })).toMatchObject({ ended: true });
    expect(readAlbumPage(listed, { response: page([["5", T3]]), before: "5", observationId: 1 })).toMatchObject({ failed: "repeat_request" });
    expect(readAlbumPage(listed, { response: { nope: true }, before: "0", observationId: 1 })).toMatchObject({ failed: "album_page_unreadable" });
  });
});
