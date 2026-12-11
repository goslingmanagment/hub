// Disk plan phase 3: `capture:verify-engine-cas` without a database.
//
//   1. The database half proves each row from the RAW frame: matched only when the frame proves out against
//      its object AND equals the inline body both ways; a tampered frame is corrupt, a gone body missing. A
//      jsonb body readers would be served instead must equal the frame, or prove out against the object.
//   2. The run fails on any mismatch, corrupt or missing body, seam fallback or seam read error; only a body
//      proved wrong, with `autoDisable`, writes — `captureEngineCasMode = off`, through the audited live-config
//      writer. A body proved wrong opens the incident even when the walk then stops or the mode cannot be
//      written. The incident resolves only on a clean night that proved rows received after it, with the writer
//      on. The nightly counters cover the last 24 h only; the queue retries a lost night once.
//   3. The seam reads a page's proved rows eight to a statement, each distinct object once.
//   4. The backfill sampler reads a corrupt frame as that row's mismatch, not the whole sample's abort.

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
  /** Live-config writes still to refuse (each throws, writing nothing). */
  failPatches: 0,
}));

vi.mock("../apps/runtime/src/services/live-config.ts", () => ({
  // As production: the patch IS the mode the next run reads.
  applyLiveConfigPatches: async (_app: unknown, input: unknown) => {
    if (live.failPatches > 0) {
      live.failPatches -= 1;
      throw new Error("the live config write failed");
    }
    live.patches.push(input);
    for (const patch of (input as { patches: Array<{ key: string; value: unknown }> }).patches) {
      if (patch.key === "captureEngineCasMode") live.mode = String(patch.value);
    }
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
  CAPTURE_ENGINE_CAS_VERIFY_QUEUE,
  CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
  captureEngineCasVerifyWindow,
  ensureCaptureEngineCasVerifyQueue,
  runCaptureEngineCasVerify,
  runScheduledCaptureEngineCasVerify,
  scheduledCaptureEngineCasVerifyWindow,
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
  live.failPatches = 0;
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

type StubRow = Awaited<ReturnType<typeof row>>;

interface StubDbOptions {
  opsMetrics?: Array<{ metric: string; total: string }>;
  /** The seam's answer for one object: undefined — the stored object; `{ rows: [] }` — no object; `{ rows: [row] }`
   *  — that catalog row; a throw — the statement throws (a batch naming the object fails whole). */
  seamOverride?: (objectId: string) => unknown;
  failOnKind?: string;
  /** Counts the seam's statements. */
  seamStatements?: { batch: number; single: number };
  /** The bound parameters of each `ops_metric_samples` read. */
  opsMetricsParams?: unknown[][];
}

/** The bound parameters of a Drizzle query, in order (its text chunks skipped). */
function sqlParams(chunk: unknown, out: unknown[] = []): unknown[] {
  if (chunk === null || typeof chunk !== "object") {
    out.push(chunk);
    return out;
  }
  const node = chunk as { queryChunks?: unknown[]; value?: unknown };
  if (Array.isArray(node.queryChunks)) {
    for (const child of node.queryChunks) sqlParams(child, out);
    return out;
  }
  if (chunk.constructor.name === "StringChunk") return out;
  out.push(chunk.constructor.name === "Param" ? node.value : chunk);
  return out;
}

/** What the seam's statements select for one stored object: the zstd body joins only beside no jsonb body. */
function catalogRowOf(target: StubRow) {
  return {
    representation: target.representation,
    codec_version: target.codec_version,
    logical_bytes: target.logical_bytes,
    content_sha256: target.content_sha256,
    location_tier: target.has_json ? "hot" : "hot_zstd",
    has_json: target.has_json,
    json_body: target.json_body,
    has_zstd: !target.has_json && target.zstd_body !== null,
    zstd_body: target.has_json ? null : target.zstd_body,
  };
}

/** A handle that plays the database for the verifier. */
function stubDb(rows: StubRow[], options: StubDbOptions = {}): Database {
  const served = new Set<string>();
  /** The catalog rows the seam reads for one object id (the override may throw). */
  const seamRows = (objectId: string): Array<Record<string, unknown>> => {
    const overridden = options.seamOverride?.(objectId) as { rows: Array<Record<string, unknown>> } | undefined;
    if (overridden !== undefined) return overridden.rows;
    const target = rows.find((candidate) => candidate.object_id === objectId);
    return target === undefined || !target.has_object ? [] : [catalogRowOf(target)];
  };
  return {
    execute: async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes("ops_metric_samples")) {
        options.opsMetricsParams?.push(sqlParams(query));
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
      if (text.includes("requested(position")) {
        // readEnvelopeCapturePayloadBatch: (position, bucket_month, object_id) per ref, one row each, by position.
        if (options.seamStatements) options.seamStatements.batch += 1;
        const params = sqlParams(query);
        const answered: Array<Record<string, unknown>> = [];
        for (let at = 0; at < params.length; at += 3) {
          const position = Number(params[at]);
          const found = seamRows(String(params[at + 2]))[0];
          if (found === undefined) {
            answered.push({
              position, representation: null, codec_version: null, logical_bytes: null, content_sha256: null,
              location_tier: null, has_json: null, json_body: null, has_zstd: null, zstd_body: null, deferred: null,
            });
            continue;
          }
          const deferred = Number(found.logical_bytes) > 524_288;
          answered.push({
            ...found,
            position,
            json_body: deferred ? null : found.json_body,
            zstd_body: deferred ? null : found.zstd_body,
            deferred,
          });
        }
        return { rows: answered.sort((a, b) => Number(a.position) - Number(b.position)) };
      }
      // readEnvelopeCapturePayload (the payload seam): the object its last parameter names.
      if (options.seamStatements) options.seamStatements.single += 1;
      return { rows: seamRows(String(sqlParams(query).at(-1))) };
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

  it("proves a jsonb body beside a pointer-only frame against the frame, and a frameless one against its object", async () => {
    const { frame } = await catalogOf(BODY);
    // Readers are served the jsonb body first: beside a proved frame it must be the very same bytes.
    const twinDiffers = await row({ pointerOnly: true, hasJson: true, frame, jsonBody: { ...BODY, success: false } });
    const twinSame = await row({ pointerOnly: true, hasJson: true, frame });
    // No frame: the jsonb body is the copy, and it must prove out against the object it is referenced as.
    const frameless = await row({ pointerOnly: true, hasJson: true });
    const framelessWrong = await row({ pointerOnly: true, hasJson: true, jsonBody: { ...BODY, success: false } });
    const page = await verifyCaptureEngineCasPage(
      stubDb([twinDiffers, twinSame, frameless, framelessWrong]),
      PAGE_INPUT,
    );
    expect(page.rows.map((r) => r.verdict)).toEqual([
      "hot_zstd_mismatch",
      "pointer_only_proved",
      "hot_json",
      "hot_zstd_corrupt",
    ]);
    expect(page.rows[0]!.detail).toMatch(/differs from the proved frame/);
    expect(page.rows[3]!.detail).toMatch(/does not prove out against its object/);
    // The object's identity travels for the seam's check, never its bytes.
    expect(page.rows[2]!.object).toMatchObject({ codecVersion: CAPTURE_JSON_CODEC_VERSION });
  });

  it("never proves a frameless jsonb body under a codec this build does not write", async () => {
    const unknownCodec = await row({ pointerOnly: true, hasJson: true });
    unknownCodec.codec_version = CAPTURE_JSON_CODEC_VERSION + 1;
    const page = await verifyCaptureEngineCasPage(stubDb([unknownCodec]), PAGE_INPUT);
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

  it("keeps the mode on a seam read_error that persists, and switches it off on object_missing", async () => {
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
      serveFellBackHotZstd: 1,
      seamReadErrors: 1,
    });
    expect(result.samples.map((s) => s.problem)).toEqual(["seam_read_error", "serve_fell_back"]);
    // object_missing proves a body wrong; the read_error alone would not have.
    expect(result.autoDisabled).toBe(true);
  });

  it("proves a row whose seam read_error clears on the retry", async () => {
    const pointer = await row({ pointerOnly: true });
    let reads = 0;
    const seamStatements = { batch: 0, single: 0 };
    const db = stubDb([pointer], {
      seamStatements,
      seamOverride: () => {
        reads += 1;
        // The batch, then the single read, fail; the retry of the single read succeeds.
        if (reads <= 2) throw new Error("connection terminated");
        return undefined;
      },
    });
    const result = await runCaptureEngineCasVerify(appOf(db), { ...WINDOW, autoDisable: true });
    expect(result.verdict).toBe("ok");
    expect(result.overall).toMatchObject({ pointerOnlyProved: 1, seamReadErrors: 0, serveFellBackHotZstd: 0 });
    expect(seamStatements).toEqual({ batch: 1, single: 2 });
    expect(live.patches).toEqual([]);
  });

  it("fails the night on a persistent seam read_error but keeps the mode, and a later clean night resolves", async () => {
    const unreadable = await row({ pointerOnly: true });
    await expect(runScheduledCaptureEngineCasVerify(appOf(stubDb([unreadable], {
      seamOverride: () => {
        throw new Error("statement timeout");
      },
    })))).rejects.toThrow(/1 seam read error/);
    expect(live.patches).toEqual([]);
    expect(live.mode).toBe("dual");
    expect(live.openedIncidents).toHaveLength(1);
    expect(live.openedIncidents[0]).toMatchObject({
      errorSummary: expect.stringContaining("captureEngineCasMode kept"),
    });

    const clean = await runScheduledCaptureEngineCasVerify(appOf(stubDb([await row({ pointerOnly: true })])));
    expect(clean.verdict).toBe("ok");
    expect(live.resolvedIncidents).toHaveLength(1);
  });

  it("reads a page's proved rows through the seam once per distinct object, at most eight to a statement", async () => {
    const rows = [];
    for (let index = 0; index < 20; index += 1) rows.push(await row({ pointerOnly: index % 2 === 0 }));
    // Two observations, one object.
    rows[19]!.object_id = rows[18]!.object_id;
    const seamStatements = { batch: 0, single: 0 };
    const result = await runCaptureEngineCasVerify(appOf(stubDb(rows, { seamStatements })), { ...WINDOW, autoDisable: true });
    expect(result.verdict).toBe("ok");
    expect(result.overall.hotZstdMatched + result.overall.pointerOnlyProved).toBe(20);
    expect(seamStatements).toEqual({ batch: Math.ceil(19 / 8), single: 0 });
  });

  it("reads a body the batch defers (over 512 KiB) singly, and still proves it", async () => {
    const large = {
      response: Array.from({ length: 6_000 }, (_, i) => ({ id: String(i), text: "the same words again ".repeat(4) })),
    };
    const big = await row({ pointerOnly: true, storedJson: large });
    expect(Number(big.logical_bytes)).toBeGreaterThan(524_288);
    const small = await row({ pointerOnly: true });
    const seamStatements = { batch: 0, single: 0 };
    const result = await runCaptureEngineCasVerify(appOf(stubDb([big, small], { seamStatements })), WINDOW);
    expect(result.verdict).toBe("ok");
    expect(result.overall.pointerOnlyProved).toBe(2);
    expect(seamStatements).toEqual({ batch: 1, single: 1 });
  });

  it("proves a pointer-only jsonb row through the seam, and catches the seam serving another jsonb body", async () => {
    const twin = await row({ pointerOnly: true, hasJson: true });
    const ok = await runCaptureEngineCasVerify(appOf(stubDb([twin])), { ...WINDOW, autoDisable: true });
    expect(ok.verdict).toBe("ok");
    expect(ok.overall).toMatchObject({ hotJson: 1, hotZstdMismatch: 0 });

    const servedOther = await row({ pointerOnly: true, hasJson: true });
    const mismatch = await runCaptureEngineCasVerify(appOf(stubDb([servedOther], {
      seamOverride: (objectId) => objectId === servedOther.object_id
        ? { rows: [{ ...catalogRowOf(servedOther), json_body: asJsonb({ ...BODY, success: false }) }] }
        : undefined,
    })), { ...WINDOW, autoDisable: true });
    expect(mismatch).toMatchObject({ verdict: "failed", autoDisabled: true });
    expect(mismatch.overall).toMatchObject({ hotJson: 0, hotZstdMismatch: 1 });
    expect(mismatch.samples[0]).toMatchObject({ problem: "serve_mismatch" });
  });

  it("switches the mode off on a frameless jsonb body that does not prove out", async () => {
    const wrong = await row({ pointerOnly: true, hasJson: true, jsonBody: { ...BODY, success: false } });
    const result = await runCaptureEngineCasVerify(appOf(stubDb([wrong])), { ...WINDOW, autoDisable: true });
    expect(result).toMatchObject({ verdict: "failed", autoDisabled: true });
    expect(result.overall.hotZstdCorrupt).toBe(1);
    expect(live.patches[0]).toMatchObject({ patches: [{ key: "captureEngineCasMode", value: "off" }] });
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

  it("opens the incident on a proved corruption even when a later kind throws", async () => {
    const bad = await row({ kind: "earnings_transactions", frame: null });
    const db = stubDb([bad], { failOnKind: "posts" });
    await expect(runCaptureEngineCasVerify(appOf(db), { ...WINDOW, autoDisable: true, notifyIncident: true }))
      .rejects.toThrow(/simulated DB error on kind posts/);
    expect(live.patches).toHaveLength(1);
    expect(live.openedIncidents).toHaveLength(1);
  });

  it("opens the incident on a proved corruption even when the mode cannot be switched off", async () => {
    live.failPatches = 2;
    await expect(runScheduledCaptureEngineCasVerify(appOf(stubDb([await row({ frame: null })]))))
      .rejects.toThrow(/capture:verify-engine-cas failed/);
    expect(live.mode).toBe("dual");
    expect(live.patches).toEqual([]);
    expect(live.openedIncidents).toHaveLength(1);
  });

  it("counts the nightly cross-process counters over the last 24 hours only", async () => {
    const opsMetricsParams: unknown[][] = [];
    const result = await runScheduledCaptureEngineCasVerify(
      appOf(stubDb([await row({})], { opsMetricsParams })),
      { now: new Date("2026-12-10T01:15:27Z") },
    );
    // The rows overlap the night before by half an hour; the counters start where that night's ended.
    expect(result.window).toEqual({ from: "2026-12-09T00:30:00.000Z", to: "2026-12-10T01:00:00.000Z" });
    expect(opsMetricsParams).toEqual([["2026-12-09T01:00:00.000Z", "2026-12-10T01:00:00.000Z"]]);
  });

  it("after an auto-disable the incident stays open until the owner turns the writer on and a night proves rows", async () => {
    // Night 1: a body is gone — the writer goes off, the incident opens, the job throws.
    await expect(runScheduledCaptureEngineCasVerify(appOf(stubDb([await row({ frame: null })]))))
      .rejects.toThrow(/capture:verify-engine-cas failed/);
    expect(live.mode).toBe("off");
    expect(live.openedIncidents).toHaveLength(1);
    expect(live.openedIncidents[0]).toMatchObject({
      kind: "capture_payload_parity",
      subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
      errorSummary: expect.stringContaining("automatically switched to off"),
    });

    // Night 2: the writer is off. New rows carry no reference; rows written before the switch, still inside the
    // window's overlap, prove clean — and still resolve nothing while the mode is off.
    const quiet = await runScheduledCaptureEngineCasVerify(appOf(stubDb([
      await row({ noRef: true }),
      await row({ pointerOnly: true }),
    ])));
    expect(quiet.verdict).toBe("ok");
    expect(quiet.overall.pointerOnlyProved).toBe(1);
    expect(live.resolvedIncidents).toEqual([]);

    // The owner turns it back on; night 3 proves new rows clean.
    live.mode = "pointer_only";
    const fresh = await row({ pointerOnly: true });
    const proved = await runScheduledCaptureEngineCasVerify(appOf(stubDb([fresh])));
    expect(proved.verdict).toBe("ok");
    expect(live.resolvedIncidents).toHaveLength(1);
    // Recovered as of the newest proved row's receipt, never the run's clock.
    expect(live.resolvedIncidents[0]).toMatchObject({
      kind: "capture_payload_parity",
      subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
      recoveredAt: fresh.received_at,
    });
    expect(live.patches).toHaveLength(1);
  });

  it("a run of one page counts no process fallbacks and never judges the incident", async () => {
    const result = await runCaptureEngineCasVerify(appOf(stubDb([await row({ pageId: 7 })], {
      opsMetrics: [{ metric: "counter_capture_read_hot_zstd_fallback{role=sync}", total: "3" }],
    })), { ...WINDOW, pageId: 7, autoDisable: true, notifyIncident: true });
    expect(result).toMatchObject({
      verdict: "ok",
      processFallbacksCounted: false,
      processFallbacksByRole: { sync: 3 },
    });
    expect(result.overall.serveFellBackHotZstd).toBe(0);
    expect(live.patches).toEqual([]);
    expect(live.openedIncidents).toEqual([]);
    expect(live.resolvedIncidents).toEqual([]);

    // A body of THIS page proved wrong still switches the (global) writer off — and still opens nothing.
    const broken = await runCaptureEngineCasVerify(appOf(stubDb([await row({ pageId: 7, frame: null })], {
      opsMetrics: [{ metric: "counter_capture_read_hot_zstd_fallback{role=sync}", total: "3" }],
    })), { ...WINDOW, pageId: 7, autoDisable: true, notifyIncident: true });
    expect(broken).toMatchObject({ verdict: "failed", autoDisabled: true });
    expect(live.mode).toBe("off");
    expect(live.openedIncidents).toEqual([]);
  });

  it("reports cross-process catalog read failures without failing on them", async () => {
    const result = await runCaptureEngineCasVerify(appOf(stubDb([await row({})], {
      opsMetrics: [{ metric: "counter_capture_read_catalog_failed{role=api}", total: "4" }],
    })), { ...WINDOW, autoDisable: true });
    expect(result).toMatchObject({ verdict: "ok", processCatalogFailuresByRole: { api: 4 }, processFallbacksByRole: {} });
    expect(live.patches).toEqual([]);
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

  it("ends the nightly window on the 15-minute grid and overlaps the night before by half an hour", () => {
    expect(scheduledCaptureEngineCasVerifyWindow(new Date("2026-12-10T01:15:27Z"))).toEqual({
      from: new Date("2026-12-09T00:30:00Z"),
      to: new Date("2026-12-10T01:00:00Z"),
    });
    const previousTo = new Date("2026-12-10T01:00:00Z");
    expect(scheduledCaptureEngineCasVerifyWindow(new Date("2026-12-11T01:15:13Z")).from.getTime())
      .toBeLessThanOrEqual(previousTo.getTime());
    // A start half an hour late still leaves no gap behind the night before.
    expect(scheduledCaptureEngineCasVerifyWindow(new Date("2026-12-11T01:45:00Z"))).toEqual({
      from: new Date("2026-12-10T01:00:00Z"),
      to: new Date("2026-12-11T01:30:00Z"),
    });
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

describe("the nightly queue", () => {
  /** pg-boss's queue table as the lifecycle client sees it: createQueue is INSERT … ON CONFLICT DO NOTHING,
   *  updateQueue COALESCEs what it is given. */
  function fakeBoss(existing: Record<string, unknown> | null, options: { swallowUpdates?: boolean } = {}) {
    const queues = new Map<string, Record<string, unknown>>();
    if (existing) queues.set(CAPTURE_ENGINE_CAS_VERIFY_QUEUE, { name: CAPTURE_ENGINE_CAS_VERIFY_QUEUE, ...existing });
    return {
      queues,
      createQueue: async (name: string, queueOptions?: Record<string, unknown>) => {
        if (!queues.has(name)) queues.set(name, { name, retryLimit: 2, ...queueOptions });
      },
      updateQueue: async (name: string, update: Record<string, unknown>) => {
        if (options.swallowUpdates) return;
        const queue = queues.get(name);
        if (!queue) return;
        for (const [key, value] of Object.entries(update)) if (value !== undefined) queue[key] = value;
      },
      getQueue: async (name: string) => (queues.get(name) ?? null) as never,
    };
  }

  const WANTED = { policy: "exclusive", retryLimit: 1, retryDelay: 600, expireInSeconds: 1800 };
  const PRODUCTION_BORN = { policy: "exclusive", retryLimit: 2, retryDelay: 0, expireInSeconds: 900 };

  it("brings a queue production created with other values to one retry after ten minutes", async () => {
    const boss = fakeBoss(PRODUCTION_BORN);
    await ensureCaptureEngineCasVerifyQueue(boss);
    expect(boss.queues.get(CAPTURE_ENGINE_CAS_VERIFY_QUEUE)).toMatchObject(WANTED);
  });

  it("creates a new queue with one retry after ten minutes", async () => {
    const boss = fakeBoss(null);
    await ensureCaptureEngineCasVerifyQueue(boss, new Set());
    expect(boss.queues.get(CAPTURE_ENGINE_CAS_VERIFY_QUEUE)).toMatchObject(WANTED);
  });

  it("refuses to start when the retry settings did not take", async () => {
    await expect(ensureCaptureEngineCasVerifyQueue(fakeBoss(PRODUCTION_BORN, { swallowUpdates: true })))
      .rejects.toThrow(/configuration drift/);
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
