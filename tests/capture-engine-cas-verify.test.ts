// Disk plan phase 3: `capture:verify-engine-cas` without a database.
//
//   1. The database half proves each row from the RAW frame: matched only when the frame proves out against
//      its object AND equals the inline body both ways; a tampered frame is corrupt, a gone body missing.
//   2. The run fails on any mismatch, corrupt or missing body or seam fallback, and only `autoDisable`
//      writes — `captureEngineCasMode = off`, through the audited live-config writer.
//   3. The backfill sampler reads a corrupt frame as that row's mismatch, not the whole sample's abort.

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CAPTURE_JSON_CODEC_VERSION,
  canonicalizeCaptureJson,
  type Database,
  digestCapturePayload,
  packCaptureJsonZstd,
  sampleCaptureRewriteParity,
  toPostgresJsonbKeyOrder,
  verifyCaptureEngineCasPage,
} from "@agency_hub_core/db";

const live = vi.hoisted(() => ({
  patches: [] as unknown[],
  mode: "dual" as string,
  openedIncidents: [] as unknown[],
  resolvedIncidents: [] as unknown[],
}));

vi.mock("../apps/runtime/src/services/live-config.ts", () => ({
  applyLiveConfigPatches: async (_app: unknown, input: unknown) => {
    live.patches.push(input);
    return [];
  },
}));
vi.mock("../apps/runtime/src/services/effective-config.ts", () => ({
  loadEffectiveConfigField: async () => live.mode,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", () => ({
  notifyOfapiGlobalIncident: async (_app: unknown, input: unknown) => {
    live.openedIncidents.push(input);
  },
  resolveOfapiGlobalIncident: async (_app: unknown, input: unknown) => {
    live.resolvedIncidents.push(input);
  },
}));

const {
  CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
  captureEngineCasVerifyWindow,
  runCaptureEngineCasVerify,
  runScheduledCaptureEngineCasVerify,
} = await import("../apps/runtime/src/services/capture-engine-cas-verify.ts");
const {
  drainCaptureCasHotZstdFallbackDelta,
  resetCaptureCasReadForTests,
  restoreCaptureCasHotZstdFallbackDelta,
} = await import("../apps/runtime/src/services/payload-reader.ts");

beforeEach(() => {
  live.patches = [];
  live.mode = "dual";
  live.openedIncidents = [];
  live.resolvedIncidents = [];
  resetCaptureCasReadForTests();
});

const BODY = {
  response: Array.from({ length: 120 }, (_, i) => ({ id: String(5_000 + i), text: "the same words again ".repeat(3) })),
  success: true,
};

async function catalogOf(json: unknown) {
  const canonical = canonicalizeCaptureJson(json);
  const packed = await packCaptureJsonZstd({ json, canonicalBytes: canonical });
  if (packed.status !== "packed") throw new Error(`test body did not pack: ${packed.reason}`);
  return {
    frame: packed.frame,
    logicalBytes: canonical.length,
    sha: digestCapturePayload({ representation: "canonical_json", codecVersion: CAPTURE_JSON_CODEC_VERSION, canonicalBytes: canonical }),
  };
}

/** The inline body as node-postgres hands a jsonb column back: jsonb's key order. */
function asJsonb(json: unknown): unknown {
  return toPostgresJsonbKeyOrder(JSON.parse(JSON.stringify(json)));
}

let nextId = 1;

/** One row of the verifier's select. */
async function row(input: {
  inline?: unknown;
  pointerOnly?: boolean;
  noRef?: boolean;
  hasObject?: boolean;
  hasJson?: boolean;
  jsonBody?: unknown;
  frame?: Buffer | null;
  storedJson?: unknown;
  pageId?: number;
  kind?: string;
}) {
  const id = nextId++;
  const catalog = await catalogOf(input.storedJson ?? BODY);
  const hasJson = input.hasJson ?? false;
  return {
    id: String(id),
    received_at: new Date(Date.UTC(2026, 11, 9, 0, 0, id)),
    received_at_text: `2026-12-09 00:00:${String(id).padStart(2, "0")}.000123+00`,
    page_id: String(input.pageId ?? 7),
    kind: input.kind ?? "posts",
    inline_null: input.pointerOnly === true,
    payload: input.pointerOnly === true ? null : asJsonb(input.inline ?? BODY),
    bucket: input.noRef === true ? null : "2026-12-01",
    object_id: input.noRef === true ? null : String(100 + id),
    has_object: input.hasObject ?? input.noRef !== true,
    representation: "canonical_json",
    codec_version: CAPTURE_JSON_CODEC_VERSION,
    logical_bytes: String(catalog.logicalBytes),
    content_sha256: catalog.sha,
    has_json: hasJson,
    json_body: hasJson ? asJsonb(input.jsonBody ?? input.storedJson ?? BODY) : null,
    zstd_body: input.frame === undefined ? (hasJson ? null : catalog.frame) : input.frame,
  };
}

interface StubDbOptions {
  opsMetrics?: Array<{ metric: string; total: string }>;
  seamOverride?: (objectId: string) => unknown;
  failOnKind?: string;
}

/** A handle that plays the database for the verifier. */
function stubDb(rows: Array<Awaited<ReturnType<typeof row>>>, options: StubDbOptions = {}): Database {
  const served = new Set<string>();
  return {
    execute: async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes("ops_metric_samples")) {
        return { rows: options.opsMetrics ?? [] };
      }
      if (text.includes("payload_object_id is null")) {
        const groups = new Map<string, { page_id: string; kind: string; rows: number }>();
        for (const candidate of rows.filter((r) => r.object_id === null)) {
          const key = `${candidate.page_id}:${candidate.kind}`;
          const group = groups.get(key) ?? { page_id: candidate.page_id, kind: candidate.kind, rows: 0 };
          group.rows += 1;
          groups.set(key, group);
        }
        return { rows: [...groups.values()].map((group) => ({ ...group, rows: String(group.rows) })) };
      }
      if (text.includes("fansly-sync:%")) {
        if (options.failOnKind && text.includes(JSON.stringify(options.failOnKind))) {
          throw new Error(`simulated DB error on kind ${options.failOnKind}`);
        }
        const kind = [...new Set(rows.map((r) => r.kind))].find((k) => text.includes(JSON.stringify(k)));
        if (kind === undefined || served.has(kind)) return { rows: [] };
        served.add(kind);
        return { rows: rows.filter((r) => r.kind === kind && r.object_id !== null) };
      }
      // readEnvelopeCapturePayload (the payload seam): the object of the row whose object id it names.
      const target = rows.find((candidate) => candidate.object_id !== null && text.includes(`${candidate.object_id}`));
      if (target !== undefined && options.seamOverride) {
        const overridden = options.seamOverride(target.object_id!);
        if (overridden !== undefined) return overridden;
      }
      if (target === undefined || !target.has_object) return { rows: [] };
      return {
        rows: [{
          representation: target.representation,
          codec_version: target.codec_version,
          logical_bytes: target.logical_bytes,
          content_sha256: target.content_sha256,
          location_tier: target.has_json ? "hot" : "hot_zstd",
          has_json: target.has_json,
          json_body: target.json_body,
          has_zstd: target.zstd_body !== null,
          zstd_body: target.zstd_body,
        }],
      };
    },
  } as unknown as Database;
}

const WINDOW = { from: new Date("2026-12-08T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z") };
const PAGE_INPUT = { kind: "posts", ...WINDOW, after: null, limit: 100 };

describe("the database half: each row from its raw frame", () => {
  it("sorts every shape of row", async () => {
    const tampered = await catalogOf(BODY);
    const flipped = Buffer.from(tampered.frame);
    flipped.writeUInt8(flipped.readUInt8(flipped.length - 1) ^ 0xff, flipped.length - 1);
    const rows = [
      await row({ hasJson: true }),
      await row({}),
      await row({ inline: { ...BODY, success: false } }),
      await row({ frame: flipped }),
      await row({ frame: null }),
      await row({ hasObject: false }),
      await row({ pointerOnly: true }),
    ];
    const page = await verifyCaptureEngineCasPage(stubDb(rows), PAGE_INPUT);
    expect(page.rows.map((r) => r.verdict)).toEqual([
      "hot_json",
      "hot_zstd_matched",
      "hot_zstd_mismatch",
      "hot_zstd_corrupt",
      "hot_zstd_missing",
      "hot_zstd_missing",
      "pointer_only_proved",
    ]);
    expect(page.next).toBeNull();
    expect(page.rows[2]!.detail).toMatch(/canonical bytes differ/);
    // The frame never leaves: only the envelope's own inline body travels.
    expect(JSON.stringify(page.rows)).not.toContain("zstd_body");
  });

  it("never masks a corrupt zstd frame behind a materialized hot jsonb row, and checks hot_json parity", async () => {
    const tampered = await catalogOf(BODY);
    const flipped = Buffer.from(tampered.frame);
    flipped.writeUInt8(flipped.readUInt8(flipped.length - 1) ^ 0xff, flipped.length - 1);
    const corruptBesideJson = await row({ hasJson: true, frame: flipped });
    const mismatchHotJson = await row({ hasJson: true, frame: null, jsonBody: { ...BODY, success: false } });
    const page = await verifyCaptureEngineCasPage(stubDb([corruptBesideJson, mismatchHotJson]), PAGE_INPUT);
    expect(page.rows.map((r) => r.verdict)).toEqual(["hot_zstd_corrupt", "hot_zstd_mismatch"]);
  });

  it("names a frame that holds another body under the right digest as corrupt, never matched", async () => {
    const other = await catalogOf({ ...BODY, success: false });
    const bad = await row({});
    bad.zstd_body = other.frame;
    const page = await verifyCaptureEngineCasPage(stubDb([bad]), PAGE_INPUT);
    expect(page.rows[0]!.verdict).toBe("hot_zstd_corrupt");
  });

  it("keeps the cursor's microseconds", async () => {
    const rows = [await row({}), await row({})];
    const page = await verifyCaptureEngineCasPage(stubDb(rows), { ...PAGE_INPUT, limit: 2 });
    expect(page.next).toEqual({ receivedAt: rows[1]!.received_at_text, id: Number(rows[1]!.id) });
  });
});

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function appOf(db: Database) {
  return { db, config: {} as never, logger: logger as never };
}

describe("the run", () => {
  it("passes a clean window and writes nothing, even with autoDisable", async () => {
    const rows = [await row({}), await row({ pointerOnly: true }), await row({ noRef: true, pageId: 9, kind: "account_me" })];
    const result = await runCaptureEngineCasVerify(appOf(stubDb(rows, {
      opsMetrics: [
        { metric: "counter_sync_capture_engine_cas{outcome=stored_zstd}", total: "2" },
        { metric: "counter_sync_capture_engine_cas{outcome=refused,reason=too_small}", total: "5" },
      ],
    })), { ...WINDOW, autoDisable: true });
    expect(result.verdict).toBe("ok");
    expect(result.overall).toMatchObject({
      totalInScope: 3, hotZstdMatched: 1, pointerOnlyProved: 1, inlineOnly: 1, serveFellBackHotZstd: 0,
    });
    expect(result.writerMetrics).toMatchObject({
      storedZstd: 2, refusedInline: 5, refusedBy: { too_small: 5 },
    });
    expect(result.perPage["7"]).toMatchObject({ totalInScope: 2, hotZstdMatched: 1 });
    expect(result.perKind.account_me).toMatchObject({ totalInScope: 1, inlineOnly: 1 });
    expect(result.autoDisabled).toBe(false);
    expect(live.patches).toEqual([]);
  });

  it("catches seam read_error and object_missing without silent inline fallback and never double-counts matched", async () => {
    const dual = await row({});
    const pointer = await row({ pointerOnly: true });
    const db = stubDb([dual, pointer], {
      seamOverride: (objectId) => {
        if (objectId === dual.object_id) throw new Error("transient PG error during seam read");
        if (objectId === pointer.object_id) return { rows: [] };
        return undefined;
      },
    });
    const result = await runCaptureEngineCasVerify(appOf(db), { ...WINDOW, autoDisable: true });
    expect(result.verdict).toBe("failed");
    expect(result.overall).toMatchObject({
      totalInScope: 2,
      hotZstdMatched: 0,
      pointerOnlyProved: 0,
      serveFellBackHotZstd: 2,
    });
    expect(result.samples.map((s) => s.problem)).toEqual(["serve_fell_back", "serve_fell_back"]);
    expect(result.autoDisabled).toBe(true);
  });

  it("fails and auto-disables when cross-process ops_metric_samples record hot_zstd fallbacks", async () => {
    const result = await runCaptureEngineCasVerify(appOf(stubDb([await row({})], {
      opsMetrics: [
        { metric: "counter_capture_read_hot_zstd_fallback{role=sync}", total: "2" },
        { metric: "counter_capture_read_hot_zstd_fallback{role=worker}", total: "1" },
      ],
    })), { ...WINDOW, autoDisable: true });
    expect(result.verdict).toBe("failed");
    expect(result.overall.serveFellBackHotZstd).toBe(3);
    expect(result.processFallbacksByRole).toEqual({ sync: 2, worker: 1 });
    expect(result.autoDisabled).toBe(true);
    expect(live.patches).toHaveLength(1);
  });

  it("auto-disables immediately on the first confirmed failure even if a later kind throws", async () => {
    const bad = await row({ kind: "earnings_transactions", frame: null });
    const db = stubDb([bad], { failOnKind: "posts" });
    await expect(runCaptureEngineCasVerify(appOf(db), { ...WINDOW, autoDisable: true }))
      .rejects.toThrow(/simulated DB error on kind posts/);
    expect(live.patches).toHaveLength(1);
    expect(live.patches[0]).toMatchObject({
      patches: [{ key: "captureEngineCasMode", value: "off" }],
    });
  });

  it("scheduled nightly runner opens incident and throws on failure, and resolves on clean run", async () => {
    const bad = await row({ frame: null });
    await expect(runScheduledCaptureEngineCasVerify(appOf(stubDb([bad]))))
      .rejects.toThrow(/capture:verify-engine-cas failed/);
    expect(live.patches).toHaveLength(1);
    expect(live.openedIncidents).toHaveLength(1);
    expect(live.openedIncidents[0]).toMatchObject({
      kind: "capture_payload_parity",
      subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
    });

    const clean = await runScheduledCaptureEngineCasVerify(appOf(stubDb([await row({})])));
    expect(clean.verdict).toBe("ok");
    expect(live.resolvedIncidents).toHaveLength(1);
    expect(live.resolvedIncidents[0]).toMatchObject({
      kind: "capture_payload_parity",
      subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
    });
  });

  it("fails on a corrupt frame and writes nothing without autoDisable", async () => {
    const flipped = Buffer.from((await catalogOf(BODY)).frame);
    flipped.writeUInt8(flipped.readUInt8(8) ^ 0xff, 8);
    const result = await runCaptureEngineCasVerify(appOf(stubDb([await row({ frame: flipped })])), WINDOW);
    expect(result.verdict).toBe("failed");
    expect(result.overall.hotZstdCorrupt).toBe(1);
    expect(result.samples[0]).toMatchObject({ problem: "hot_zstd_corrupt" });
    expect(live.patches).toEqual([]);
  });

  it("with autoDisable sets the mode to off on a mismatch, once, with the reason", async () => {
    const rows = [await row({ inline: { ...BODY, success: false } }), await row({ frame: null })];
    const result = await runCaptureEngineCasVerify(appOf(stubDb(rows)), { ...WINDOW, autoDisable: true });
    expect(result).toMatchObject({ verdict: "failed", autoDisabled: true, modeBefore: "dual" });
    expect(result.overall).toMatchObject({ hotZstdMismatch: 1, hotZstdMissing: 1 });
    expect(live.patches).toHaveLength(1);
    expect(live.patches[0]).toMatchObject({
      patches: [{ key: "captureEngineCasMode", value: "off" }],
      note: expect.stringContaining("hot_zstd_mismatch"),
    });
  });

  it("does not write off over off", async () => {
    live.mode = "off";
    const result = await runCaptureEngineCasVerify(appOf(stubDb([await row({ frame: null })])), { ...WINDOW, autoDisable: true });
    expect(result).toMatchObject({ verdict: "failed", autoDisabled: false });
    expect(live.patches).toEqual([]);
  });

  it("drains and restores hot_zstd fallback deltas idempotently", () => {
    expect(drainCaptureCasHotZstdFallbackDelta()).toBe(0);
    restoreCaptureCasHotZstdFallbackDelta(0);
    expect(drainCaptureCasHotZstdFallbackDelta()).toBe(0);
  });

  it("reads its window from hours or an explicit span", () => {
    const now = new Date("2026-12-09T03:00:00Z");
    expect(captureEngineCasVerifyWindow({ now })).toEqual({ from: new Date("2026-12-08T03:00:00Z"), to: now });
    expect(captureEngineCasVerifyWindow({ hours: 2, now })).toEqual({ from: new Date("2026-12-09T01:00:00Z"), to: now });
    expect(captureEngineCasVerifyWindow({ since: "2026-12-01T00:00:00Z", until: "2026-12-02T00:00:00Z" }))
      .toEqual({ from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") });
    expect(() => captureEngineCasVerifyWindow({ since: "2026-12-02T00:00:00Z", until: "2026-12-01T00:00:00Z" })).toThrow();
    expect(() => captureEngineCasVerifyWindow({ since: "yesterday" })).toThrow();
  });
});

describe("the backfill sampler", () => {
  it("reports a corrupt frame as that row's body_corrupt and goes on", async () => {
    const good = await catalogOf(BODY);
    const corrupt = Buffer.from(good.frame);
    corrupt.writeUInt8(corrupt.readUInt8(corrupt.length - 2) ^ 0xff, corrupt.length - 2);
    const sampled = [
      { id: "1", bucket_month: "2026-12-01", object_id: "11", inline: BODY },
      { id: "2", bucket_month: "2026-12-01", object_id: "12", inline: BODY },
    ];
    const objectRow = (objectId: string) => ({
      bucket_month: "2026-12-01", object_id: objectId, platform_account_id: "7", access_class: "ordinary_capture",
      erasure_domain: "fan_subject", representation: "canonical_json", codec_version: 1, content_sha256: good.sha,
      collision_ordinal: 0, logical_bytes: String(good.logicalBytes), content_type: null,
      first_seen_at: new Date(), storage_tier: "hot_zstd",
    });
    let call = 0;
    const db = {
      execute: async () => {
        call += 1;
        if (call === 1) return { rows: sampled };
        // getPayloadObject, then loadJsonBodyRow, per sampled row: the first frame corrupt, the second good.
        if (call === 2) return { rows: [objectRow("11")] };
        if (call === 3) return { rows: [{ tier: "hot_zstd", json_body: null, frame: corrupt }] };
        if (call === 4) return { rows: [objectRow("12")] };
        return { rows: [{ tier: "hot_zstd", json_body: null, frame: good.frame }] };
      },
    } as unknown as Database;
    const report = await sampleCaptureRewriteParity(db, {
      scope: { table: "observations", month: "2026-12" },
      sample: 2,
      census: {
        relation: "observations_2026_12", rows: 2, referenced: 2, unreferencedWithBody: 0, pointerOnly: 0,
        typedColumnGaps: 0, minId: 1, maxId: 2,
      },
    });
    expect(report).toMatchObject({ compared: 2, matched: 1, mismatched: 1 });
    expect(report.mismatches[0]).toMatchObject({ id: 1, reason: "body_corrupt" });
  });
});
