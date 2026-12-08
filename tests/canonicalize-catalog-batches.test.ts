import { describe, expect, it } from "vitest";

import type { Database } from "@agency_hub_core/db";
import {
  catalogBatchEpochCovers,
  catalogBatchEpochsTransitionError,
  parseCatalogBatchEpochs,
  type CatalogBatchEpoch,
  type CatalogBatchEpochValue,
} from "@agency_hub_core/shared";

import {
  ALBUM_MEMBERSHIP_BATCH_EVENT,
  batchCatalogDrafts,
  CATALOG_BATCH_MAX_BYTES,
  CATALOG_BATCH_MAX_ITEMS,
  catalogBatchContentHash,
  catalogBatchItems,
  CatalogBatchMalformedError,
  MEDIA_FILES_BATCH_EVENT,
} from "../apps/runtime/src/services/canonicalize/catalog-batches.ts";
import { CANONICALIZER_FAMILIES } from "../apps/runtime/src/services/canonicalize/index.ts";
import type { CanonicalEventDraft, CanonicalizableObservation } from "../apps/runtime/src/services/canonicalize/types.ts";
import { buildCanonicalDrafts } from "../apps/runtime/src/services/canonicalize-drafts.ts";
import {
  canonicalizeObservationInTransaction,
  DriverOnlyCanonicalizationError,
} from "../apps/runtime/src/sync/engine/canonicalize.ts";

// Catalog batch events (canonicalize/catalog-batches.ts): inside a `catalogBatchEpochs` epoch one observation's
// raw-file and album-member rows travel as batch events; outside every epoch nothing changes. What is pinned here
// is what would mint duplicates or lose a head if it broke: the epoch boundaries, the write rule of the setting,
// the chunk limits and splits, the reader's refusal of a corrupt batch, and that applying a batch's items lands
// on the same heads as applying the singles.

const CATALOG = CANONICALIZER_FAMILIES.find((family) => family.lane === "catalog")!;
const PAGE = 7;
const AT = new Date("2026-12-20T10:00:00.000Z");

interface Row { media: string; album?: string; name?: string }

function vaultMedia(id: number, receivedAt: Date, rows: readonly Row[]): CanonicalizableObservation {
  return {
    id, source: "pull", producer: "fansly-sync:vault", platform: "fansly", accountId: PAGE, kind: "vault_media",
    observedAt: null, receivedAt,
    payload: {
      albumMedia: rows.map((row) => ({
        id: `member-${row.media}`, albumId: row.album ?? "album-1", mediaId: row.media,
        customFilename: row.name ?? null, createdAt: 1_765_000_000_000,
      })),
      media: rows.map((row) => ({
        id: row.media, accountId: "own", mimetype: "video/mp4", filename: row.name ?? `${row.media}.mp4`,
        createdAt: 1_765_000_000, metadata: JSON.stringify({ duration: 5 }),
      })),
    },
  };
}

function drafts(observation: CanonicalizableObservation, epochs?: readonly CatalogBatchEpoch[]) {
  return buildCanonicalDrafts(CATALOG, observation, {
    nativeAccountRefByAccountId: new Map(),
    now: AT,
    ...(epochs === undefined ? {} : { catalogBatchEpochs: epochs }),
  }, { accepted: true, parsed: undefined }).drafts;
}

const rowsOf = (count: number, name = (index: number) => `file-${index}`): Row[] =>
  Array.from({ length: count }, (_, index) => ({ media: `m${index}`, name: name(index) }));

const OPEN: CatalogBatchEpoch[] = [{ from: "2026-12-01T00:00:00Z" }];

describe("catalog batches: the epochs", () => {
  it("leaves every draft byte for byte as it was with [] or with no epoch covering the observation", () => {
    const observation = vaultMedia(1, AT, rowsOf(5));
    const legacy = JSON.stringify(drafts(observation));
    expect(JSON.stringify(drafts(observation, []))).toBe(legacy);
    expect(JSON.stringify(drafts(observation, [{ from: "2026-12-21T00:00:00Z" }]))).toBe(legacy);
    expect(JSON.stringify(drafts(observation, [{ from: "2026-12-01T00:00:00Z", to: AT }]))).toBe(legacy);
    const singles = drafts(observation);
    expect(batchCatalogDrafts(observation, singles, [])).toBe(singles);
  });

  it("covers [from, to) by the observation's receipt time, open epochs to infinity, several epochs", () => {
    const at = (iso: string) => new Date(iso);
    const epochs: CatalogBatchEpoch[] = [
      { from: "2026-12-01T00:00:00Z", to: "2026-12-05T00:00:00Z" },
      { from: new Date("2026-12-10T00:00:00Z"), to: null },
    ];
    expect(catalogBatchEpochCovers(epochs, at("2026-11-30T23:59:59.999Z"))).toBe(false);
    expect(catalogBatchEpochCovers(epochs, at("2026-12-01T00:00:00.000Z"))).toBe(true);
    expect(catalogBatchEpochCovers(epochs, at("2026-12-04T23:59:59.999Z"))).toBe(true);
    expect(catalogBatchEpochCovers(epochs, at("2026-12-05T00:00:00.000Z"))).toBe(false);
    expect(catalogBatchEpochCovers(epochs, at("2026-12-09T23:59:59.999Z"))).toBe(false);
    expect(catalogBatchEpochCovers(epochs, at("2026-12-10T00:00:00.000Z"))).toBe(true);
    expect(catalogBatchEpochCovers(epochs, at("2099-01-01T00:00:00.000Z"))).toBe(true);

    const types = (receivedAt: string) => drafts(vaultMedia(1, at(receivedAt), rowsOf(2)), epochs).map((d) => d.type);
    expect(types("2026-12-07T00:00:00Z")).toEqual(
      ["vault.album_membership_observed", "vault.album_membership_observed", "media.file_observed", "media.file_observed"],
    );
    expect(types("2026-12-12T00:00:00Z")).toEqual([ALBUM_MEMBERSHIP_BATCH_EVENT, MEDIA_FILES_BATCH_EVENT]);
  });

  it("parses only sorted, non-overlapping epochs with zones, the open one last", () => {
    expect(parseCatalogBatchEpochs("[]")).toEqual({ ok: true, value: [] });
    expect(parseCatalogBatchEpochs(`[{"from":"2026-12-01T00:00:00Z","to":"2026-12-02T00:00:00+03:00"},{"from":"2026-12-03T00:00:00Z"}]`))
      .toEqual({ ok: true, value: [
        { from: "2026-12-01T00:00:00.000Z", to: "2026-12-01T21:00:00.000Z" },
        { from: "2026-12-03T00:00:00.000Z", to: null },
      ] });
    for (const bad of [
      "{}", `[{"from":"2026-12-01T00:00:00"}]`, `[{"from":"2026-12-01T00:00:00Z","x":1}]`,
      `[{"from":"2026-12-02T00:00:00Z","to":"2026-12-01T00:00:00Z"}]`,
      `[{"from":"2026-12-01T00:00:00Z"},{"from":"2026-12-03T00:00:00Z"}]`,
      `[{"from":"2026-12-01T00:00:00Z","to":"2026-12-05T00:00:00Z"},{"from":"2026-12-04T00:00:00Z"}]`,
    ]) expect(parseCatalogBatchEpochs(bad).ok, bad).toBe(false);
  });

  it("writes only the future: a new epoch or a closing end at least 10 minutes ahead, the past never changes", () => {
    const now = new Date("2026-12-20T10:00:00.000Z");
    const iso = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
    const open: CatalogBatchEpochValue[] = [{ from: "2026-12-01T00:00:00.000Z", to: null }];
    const check = (previous: CatalogBatchEpochValue[], next: CatalogBatchEpochValue[]) =>
      catalogBatchEpochsTransitionError(previous, next, now);

    expect(check([], [{ from: iso(10), to: null }])).toBeNull();
    expect(check([], [{ from: iso(9), to: null }])).toMatch(/new epoch/);
    expect(check(open, [{ from: open[0]!.from, to: iso(10) }])).toBeNull();
    expect(check(open, [{ from: open[0]!.from, to: iso(5) }])).toMatch(/closes only/);
    expect(check(open, [])).toMatch(/never removed/);
    expect(check(open, [{ from: "2026-12-02T00:00:00.000Z", to: null }])).toMatch(/from never changes/);
    const closed: CatalogBatchEpochValue[] = [{ from: "2026-12-01T00:00:00.000Z", to: iso(60) }];
    expect(check(closed, [{ from: closed[0]!.from, to: iso(120) }])).toMatch(/closed epoch never changes/);
    expect(check(closed, [...closed, { from: iso(90), to: null }])).toBeNull();
    expect(check(closed, closed)).toBeNull();
  });

  it("refuses an inline run that names no epochs for catalog rows, before touching the transaction", async () => {
    await expect(canonicalizeObservationInTransaction({} as Database, CATALOG, vaultMedia(1, AT, rowsOf(1)), {
      nativeAccountRefByAccountId: new Map(),
      now: AT,
    })).rejects.toBeInstanceOf(DriverOnlyCanonicalizationError);
  });
});

describe("catalog batches: the chunks", () => {
  it("packs at most 128 items per batch, in order, under deterministic keys", () => {
    const observation = vaultMedia(42, AT, rowsOf(300));
    const singles = drafts(observation);
    const batched = drafts(observation, OPEN);
    expect(batched.map((d) => [d.type, (d.data.items as unknown[]).length])).toEqual([
      [ALBUM_MEMBERSHIP_BATCH_EVENT, 128], [ALBUM_MEMBERSHIP_BATCH_EVENT, 128], [ALBUM_MEMBERSHIP_BATCH_EVENT, 44],
      [MEDIA_FILES_BATCH_EVENT, 128], [MEDIA_FILES_BATCH_EVENT, 128], [MEDIA_FILES_BATCH_EVENT, 44],
    ]);
    for (const type of [ALBUM_MEMBERSHIP_BATCH_EVENT, MEDIA_FILES_BATCH_EVENT]) {
      const items = batched.filter((d) => d.type === type).flatMap((d) => catalogBatchItems(type, d.data));
      const itemType = type === MEDIA_FILES_BATCH_EVENT ? "media.file_observed" : "vault.album_membership_observed";
      expect(items).toEqual(singles.filter((d) => d.type === itemType).map((d) => d.data));
    }
    for (const draft of batched) {
      expect(draft.occurredAt).toEqual(AT);
      expect(draft.dedupKey).toMatch(new RegExp(`^(rawmediabatch|albummembatch):v1:${PAGE}:obs:42:[0-2]:[0-9a-f]{64}$`));
    }
    expect(new Set(batched.map((d) => d.dedupKey)).size).toBe(batched.length);
    expect(drafts(observation, OPEN).map((d) => d.dedupKey)).toEqual(batched.map((d) => d.dedupKey));
    expect(CATALOG_BATCH_MAX_ITEMS).toBe(128);
  });

  it("closes a batch before it would pass 256 KiB of JSON", () => {
    const observation = vaultMedia(1, AT, rowsOf(120, (index) => `${index}-${"x".repeat(5_000)}`));
    const batched = drafts(observation, OPEN);
    const sizes = batched.map((d) => Buffer.byteLength(JSON.stringify(d.data), "utf8"));
    expect(batched.length).toBeGreaterThan(2);
    for (const [index, size] of sizes.entries()) {
      expect(size).toBeLessThanOrEqual(CATALOG_BATCH_MAX_BYTES);
      const next = batched[index + 1];
      if (next?.type === batched[index]!.type) {
        // Full: the next item would not have fit (the bound counts `count` as three digits).
        const first = Buffer.byteLength(JSON.stringify((next.data.items as unknown[])[0]), "utf8");
        expect(size + 1 + first).toBeGreaterThan(CATALOG_BATCH_MAX_BYTES - 3);
      }
    }
  });

  it("keeps an item too big for any batch as the legacy single, in its place", () => {
    const rows = [...rowsOf(3), { media: "huge", name: "h".repeat(CATALOG_BATCH_MAX_BYTES) }, { media: "m9" }];
    const observation = vaultMedia(1, AT, rows);
    const batched = drafts(observation, OPEN);
    const singles = drafts(observation);
    expect(batched.map((d) => d.type)).toEqual([
      ALBUM_MEMBERSHIP_BATCH_EVENT, "vault.album_membership_observed", ALBUM_MEMBERSHIP_BATCH_EVENT,
      MEDIA_FILES_BATCH_EVENT, "media.file_observed", MEDIA_FILES_BATCH_EVENT,
    ]);
    const single = batched[1]!;
    expect(single).toEqual(singles.find((d) => d.dedupKey === single.dedupKey));
    expect((batched[0]!.data.items as unknown[]).length).toBe(3);
    expect((batched[2]!.data.items as unknown[]).length).toBe(1);
  });

  it("splits a batch where one identity comes back with other content, and drops what the ledger would dedupe", () => {
    // One album member seen as A, then B, then A again in ONE observation: the singles are A, B and a duplicate
    // of A's key that the ledger drops — the head ends at B.
    const observation = vaultMedia(1, AT, [
      { media: "m1", name: "A" }, { media: "m2", name: "other" }, { media: "m1", name: "B" }, { media: "m1", name: "A" },
    ]);
    const batched = drafts(observation, OPEN).filter((d) => d.type === ALBUM_MEMBERSHIP_BATCH_EVENT);
    expect(batched.map((d) => (d.data.items as Array<{ customFilename: string }>).map((item) => item.customFilename)))
      .toEqual([["A", "other"], ["B"]]);
  });
});

describe("catalog batches: replay parity", () => {
  /** creator_raw_media / creator_vault_album_members' rule: the newer (observedAt, accountSeq) wins. */
  function fold(events: readonly CanonicalEventDraft[], seenKeys = new Set<string>(), heads = new Map<string, string>(),
    seq = { value: 0 }) {
    for (const event of events) {
      if (seenKeys.has(event.dedupKey)) continue;
      seenKeys.add(event.dedupKey);
      seq.value += 1;
      const items = event.type === ALBUM_MEMBERSHIP_BATCH_EVENT || event.type === MEDIA_FILES_BATCH_EVENT
        ? catalogBatchItems(event.type, event.data).map((data) => ({ type: event.type, data }))
        : [{ type: event.type, data: event.data }];
      for (const { type, data } of items) {
        const kind = type.startsWith("media") ? "file" : "member";
        const identity = `${kind}:${String(data.albumRef ?? "")}:${String(data.mediaRef)}`;
        // The tuple is (observedAt, seq); heads hold the newest, ties keep the incumbent.
        const stamp = `${event.occurredAt.toISOString()}#${String(seq.value).padStart(9, "0")}`;
        const current = heads.get(identity);
        if (current === undefined || current.split("|")[0]! < stamp) heads.set(identity, `${stamp}|${String(data.contentHash)}`);
      }
    }
    return { heads, seenKeys, seq };
  }
  const contentOf = (heads: Map<string, string>) =>
    new Map([...heads].map(([key, value]) => [key, `${value.split("|")[1]}@${value.split("#")[0]}`]));

  it("lands on the singles' heads and last_observed_at across looks A → B → A, within a look, and on a replay", () => {
    const looks = [
      vaultMedia(1, new Date("2026-12-20T10:00:00Z"), [{ media: "m1", name: "A" }, { media: "m2" }]),
      vaultMedia(2, new Date("2026-12-20T11:00:00Z"), [{ media: "m1", name: "B" }, { media: "m2" }]),
      vaultMedia(3, new Date("2026-12-20T12:00:00Z"), [{ media: "m1", name: "A" }, { media: "m1", name: "C" }]),
    ];
    const singles = fold(looks.flatMap((look) => drafts(look)));
    const batched = fold(looks.flatMap((look) => drafts(look, OPEN)));
    expect(contentOf(batched.heads)).toEqual(contentOf(singles.heads));
    expect([...contentOf(batched.heads).values()].some((value) => value.endsWith("12:00:00.000Z"))).toBe(true);

    // A rollback to an image with the same code reads the same setting: the replay re-mints the same keys.
    const before = batched.seq.value;
    fold(looks.flatMap((look) => drafts(look, OPEN)), batched.seenKeys, batched.heads, batched.seq);
    expect(batched.seq.value).toBe(before);

    // An epoch opening between looks: older looks stay singles, newer ones batch, the heads agree.
    const mixed = fold(looks.flatMap((look) => drafts(look, [{ from: "2026-12-20T11:00:00Z" }])));
    expect(contentOf(mixed.heads)).toEqual(contentOf(singles.heads));
  });
});

describe("catalog batches: the reader", () => {
  const batch = () => drafts(vaultMedia(1, AT, rowsOf(3)), OPEN).find((d) => d.type === ALBUM_MEMBERSHIP_BATCH_EVENT)!;
  const corrupt = (change: (data: Record<string, unknown>) => void) => {
    const data = structuredClone(batch().data);
    change(data);
    return () => catalogBatchItems(ALBUM_MEMBERSHIP_BATCH_EVENT, data);
  };
  const items = (data: Record<string, unknown>) => data.items as Array<Record<string, unknown>>;

  it("returns the items of a sound batch, its hash recomputed", () => {
    const { data } = batch();
    expect(catalogBatchItems(ALBUM_MEMBERSHIP_BATCH_EVENT, data)).toHaveLength(3);
    expect(data.contentHash).toBe(catalogBatchContentHash(items(data).map((item) => item.contentHash as string)));
  });

  it("throws on any malformed part instead of skipping it", () => {
    for (const broken of [
      corrupt((data) => { items(data)[1]!.contentHash = "abc"; }),
      corrupt((data) => { items(data)[1]!.contentHash = "A".repeat(64); }),
      corrupt((data) => { delete items(data)[2]!.mediaRef; }),
      corrupt((data) => { items(data)[2]!.vaultKind = "other"; }),
      corrupt((data) => { items(data)[2]!.mediaRef = items(data)[0]!.mediaRef; }),
      corrupt((data) => { items(data).push(items(data)[0]!); }),
      corrupt((data) => { data.count = 2; }),
      corrupt((data) => { data.items = []; }),
      corrupt((data) => { data.items = "nope"; }),
      corrupt((data) => { data.itemType = "media.file_observed"; }),
      corrupt((data) => { data.itemSchemaVersion = 2; }),
      corrupt((data) => { data.contentHash = "0".repeat(64); }),
      corrupt((data) => { items(data).reverse(); }),
    ]) expect(broken).toThrow(CatalogBatchMalformedError);
    expect(() => catalogBatchItems("vault.album_observed", batch().data)).toThrow(CatalogBatchMalformedError);
  });
});
