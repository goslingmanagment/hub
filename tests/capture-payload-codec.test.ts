import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

// Imported from the module, not the @agency_hub_core/db barrel: this codec is
// pure and its unit test must not drag the schema (or a database) in with it.
import {
  CAPTURE_EXACT_BYTES_CODEC_VERSION,
  CAPTURE_JSON_CODEC_VERSION,
  CapturePayloadCodecError,
  canonicalizeCaptureJson,
  capturePayloadCodecVersionFor,
  digestCapturePayload,
} from "../packages/db/src/capture-payload-codec.ts";
import {
  CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES,
  CAPTURE_JSON_ZSTD_MIN_LOGICAL_BYTES,
  CaptureJsonZstdCorruptError,
  compressCaptureJsonZstd,
  packCaptureJsonZstd,
  readCaptureJsonZstd,
  toPostgresJsonbKeyOrder,
  unpackCaptureJsonZstd,
} from "../packages/db/src/capture-payload-zstd.ts";
import type { Database } from "../packages/db/src/client.ts";
import {
  CapturePayloadErasureIncompleteError,
  capturePayloadErasureSubject,
  scanCapturePayloadObjectsForErasureSubject,
} from "../packages/db/src/repositories/capture-payload-erasure.ts";

function canonicalText(value: unknown): string {
  return canonicalizeCaptureJson(value).toString("utf8");
}

function jsonDigest(value: unknown): string {
  return digestCapturePayload({
    representation: "canonical_json",
    codecVersion: CAPTURE_JSON_CODEC_VERSION,
    canonicalBytes: canonicalizeCaptureJson(value),
  }).toString("hex");
}

describe("canonical capture JSON — key order", () => {
  it("emits object keys in the frozen order regardless of insertion order", () => {
    const inserted = { b: 2, a: 1, c: 3 };
    const reordered = { c: 3, a: 1, b: 2 };
    expect(canonicalText(inserted)).toBe('{"a":1,"b":2,"c":3}');
    expect(canonicalText(reordered)).toBe(canonicalText(inserted));
    expect(jsonDigest(reordered)).toBe(jsonDigest(inserted));
  });

  it("sorts nested objects too, and never reorders arrays", () => {
    const value = { outer: { z: [3, 1, 2], a: { y: 1, x: 2 } } };
    expect(canonicalText(value)).toBe('{"outer":{"a":{"x":2,"y":1},"z":[3,1,2]}}');
  });

  it("is stable across a jsonb-style round trip — the dedup comparison depends on it", () => {
    // Postgres hands a jsonb body back with its own key order; the writer
    // re-canonicalizes it and compares octets. That only works if canonicalize
    // is idempotent over JSON.parse.
    const original = canonicalizeCaptureJson({ z: 1, a: { m: [1, { q: 2, b: 3 }] } });
    const reparsed = canonicalizeCaptureJson(JSON.parse(original.toString("utf8")));
    expect(Buffer.compare(reparsed, original)).toBe(0);
  });
});

describe("canonical capture JSON — value rules", () => {
  it("drops undefined object members and nulls undefined array slots", () => {
    expect(canonicalText({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalText([1, undefined, 3])).toBe("[1,null,3]");
  });

  it("normalizes -0 and rejects non-finite numbers", () => {
    expect(canonicalText({ n: -0 })).toBe('{"n":0}');
    expect(() => canonicalizeCaptureJson({ n: Number.NaN })).toThrow(CapturePayloadCodecError);
    expect(() => canonicalizeCaptureJson({ n: Number.POSITIVE_INFINITY })).toThrow(/non-finite/);
  });

  it("refuses values that cannot round-trip through JSON, loudly", () => {
    expect(() => canonicalizeCaptureJson({ n: 1n })).toThrow(/bigint/);
    expect(() => canonicalizeCaptureJson({ d: new Date(0) })).toThrow(/not a plain JSON object/);
    expect(() => canonicalizeCaptureJson({ m: new Map() })).toThrow(/not a plain JSON object/);
    expect(() => canonicalizeCaptureJson({ b: Buffer.from("x") })).toThrow(/not a plain JSON object/);
    expect(() => canonicalizeCaptureJson(undefined)).toThrow(/undefined/);
  });

  it("rejects cycles instead of recursing forever", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => canonicalizeCaptureJson(cyclic)).toThrow(/cyclic/);
  });

  it("escapes control characters and passes ordinary Unicode through as UTF-8", () => {
    expect(canonicalText({ s: "a\u0001b\n" })).toBe('{"s":"a\\u0001b\\n"}');
    // Explicit UTF-8: the cyrillic string is 4 code points / 8 octets.
    const bytes = canonicalizeCaptureJson("тест");
    expect(bytes.length).toBe(10); // 8 payload octets + 2 quotes
    expect(bytes.toString("utf8")).toBe('"тест"');
  });

  it("keeps lone surrogates distinguishable instead of collapsing them to U+FFFD", () => {
    // Buffer.from(s, "utf8") turns every unpaired surrogate into U+FFFD, so a
    // naive codec would give these two payloads the SAME digest.
    const high = { s: "\ud800" };
    const low = { s: "\udc00" };
    expect(canonicalText(high)).toBe('{"s":"\\ud800"}');
    expect(canonicalText(low)).toBe('{"s":"\\udc00"}');
    expect(jsonDigest(high)).not.toBe(jsonDigest(low));

    // A well-formed pair is left as literal UTF-8, not escaped.
    expect(canonicalText({ s: "😀" })).toBe('{"s":"😀"}');
  });
});

describe("capture payload digest", () => {
  it("is a 32-byte sha256 over [representation tag][codec version][content]", () => {
    const canonicalBytes = canonicalizeCaptureJson({ a: 1 });
    const digest = digestCapturePayload({
      representation: "canonical_json",
      codecVersion: CAPTURE_JSON_CODEC_VERSION,
      canonicalBytes,
    });
    expect(digest).toHaveLength(32);

    const prefix = Buffer.alloc(3);
    prefix.writeUInt8(1, 0);
    prefix.writeUInt16BE(CAPTURE_JSON_CODEC_VERSION, 1);
    const expected = createHash("sha256").update(prefix).update(canonicalBytes).digest();
    expect(Buffer.compare(digest, expected)).toBe(0);
  });

  it("changes when the codec version is bumped, for byte-identical content", () => {
    const canonicalBytes = canonicalizeCaptureJson({ a: 1 });
    const v1 = digestCapturePayload({
      representation: "canonical_json",
      codecVersion: CAPTURE_JSON_CODEC_VERSION,
      canonicalBytes,
    });
    const v2 = digestCapturePayload({
      representation: "canonical_json",
      codecVersion: CAPTURE_JSON_CODEC_VERSION + 1,
      canonicalBytes,
    });
    expect(v1.toString("hex")).not.toBe(v2.toString("hex"));
  });

  it("separates the two representations of identical octets", () => {
    const canonicalBytes = Buffer.from('{"a":1}', "utf8");
    const asJson = digestCapturePayload({
      representation: "canonical_json",
      codecVersion: 0,
      canonicalBytes,
    });
    const asBytes = digestCapturePayload({
      representation: "exact_bytes",
      codecVersion: 0,
      canonicalBytes,
    });
    expect(asJson.toString("hex")).not.toBe(asBytes.toString("hex"));
  });

  it("rejects a codec version that cannot be a smallint", () => {
    const canonicalBytes = canonicalizeCaptureJson(null);
    expect(() => digestCapturePayload({
      representation: "canonical_json",
      codecVersion: -1,
      canonicalBytes,
    })).toThrow(CapturePayloadCodecError);
    expect(() => digestCapturePayload({
      representation: "canonical_json",
      codecVersion: 1.5,
      canonicalBytes,
    })).toThrow(/smallint-safe/);
  });

  it("pins the version constants each representation records", () => {
    expect(capturePayloadCodecVersionFor("canonical_json")).toBe(CAPTURE_JSON_CODEC_VERSION);
    expect(capturePayloadCodecVersionFor("exact_bytes")).toBe(CAPTURE_EXACT_BYTES_CODEC_VERSION);
    expect(CAPTURE_JSON_CODEC_VERSION).toBe(1);
    expect(CAPTURE_EXACT_BYTES_CODEC_VERSION).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The hot_zstd body codec (0458)
// ---------------------------------------------------------------------------

/** A repetitive capture-like body well above the 4 KiB floor. */
function largeBody(rows = 200) {
  return {
    list: Array.from({ length: rows }, (_, index) => ({
      id: String(1_000_000 + index),
      username: `fan_${index % 7}`,
      text: "same words again and again",
      price: index % 5,
    })),
  };
}

function expectedOf(value: unknown) {
  const canonicalBytes = canonicalizeCaptureJson(value);
  return {
    canonicalBytes,
    expected: {
      codecVersion: CAPTURE_JSON_CODEC_VERSION,
      logicalBytes: canonicalBytes.length,
      contentSha256: digestCapturePayload({
        representation: "canonical_json",
        codecVersion: CAPTURE_JSON_CODEC_VERSION,
        canonicalBytes,
      }),
    },
  };
}

async function packed(value: unknown) {
  const { canonicalBytes, expected } = expectedOf(value);
  const result = await packCaptureJsonZstd({ json: value, canonicalBytes });
  if (result.status !== "packed") {
    throw new Error(`expected a frame, got ${result.reason}`);
  }
  return { frame: result.frame, canonicalBytes, expected };
}

/** Deterministic text zstd cannot shrink by 15 %: ASCII and two-byte UTF-8
 *  characters mixed so the byte histogram is nearly flat. */
function incompressibleText(chars: number): string {
  let state = 0x2545f491;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let out = "";
  for (let index = 0; index < chars; index += 1) {
    if (next() < 0.5) {
      const code = 0x23 + Math.floor(next() * (0x7e - 0x23));
      out += String.fromCharCode(code === 0x5c ? 0x21 : code);
    } else {
      out += String.fromCharCode(0x80 + Math.floor(next() * (0x7ff - 0x80)));
    }
  }
  return out;
}

describe("hot_zstd codec — packing", () => {
  it("packs a large body into a smaller frame that decompresses to the identical canonical bytes", async () => {
    const value = largeBody();
    const { frame, canonicalBytes, expected } = await packed(value);

    expect(canonicalBytes.length).toBeGreaterThan(CAPTURE_JSON_ZSTD_MIN_LOGICAL_BYTES);
    expect(frame.length).toBeLessThan(canonicalBytes.length * 0.85);
    // The zstd frame magic, little-endian.
    expect(frame.readUInt32LE(0)).toBe(0xfd2fb528);

    const unpacked = await unpackCaptureJsonZstd(frame, expected);
    expect(Buffer.compare(unpacked, canonicalBytes)).toBe(0);
    expect(await readCaptureJsonZstd(frame, expected)).toEqual(value);
    expect(await compressCaptureJsonZstd({ json: value, canonicalBytes })).toBeInstanceOf(Buffer);
  });

  it("refuses bodies below 4 KiB and above 8 MiB", async () => {
    const small = { a: "b".repeat(100) };
    expect(await packCaptureJsonZstd({ json: small, canonicalBytes: canonicalizeCaptureJson(small) }))
      .toEqual({ status: "refused", reason: "too_small" });

    const large = { a: "b".repeat(CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES) };
    expect(await packCaptureJsonZstd({ json: large, canonicalBytes: canonicalizeCaptureJson(large) }))
      .toEqual({ status: "refused", reason: "too_large" });
    expect(await compressCaptureJsonZstd({ json: large, canonicalBytes: canonicalizeCaptureJson(large) }))
      .toBeNull();
  });

  it("refuses a frame that saves less than 15 %", async () => {
    const value = { noise: incompressibleText(12_000) };
    const canonicalBytes = canonicalizeCaptureJson(value);
    expect(canonicalBytes.length).toBeGreaterThan(CAPTURE_JSON_ZSTD_MIN_LOGICAL_BYTES);
    expect(await packCaptureJsonZstd({ json: value, canonicalBytes }))
      .toEqual({ status: "refused", reason: "low_savings" });
  });

  it("refuses U+0000 and unpaired surrogates anywhere — values and keys — because jsonb cannot hold them", async () => {
    const filler = "x".repeat(6000);
    const cases: unknown[] = [
      { text: `${filler}\u0000` },
      { text: `${filler}\ud800` },
      { text: `${filler}\udc00 tail` },
      { nested: [{ [`key\u0000`]: filler }] },
      { [`\udbff`]: filler },
    ];
    for (const value of cases) {
      expect(await packCaptureJsonZstd({ json: value, canonicalBytes: canonicalizeCaptureJson(value) }))
        .toEqual({ status: "refused", reason: "postgres_unstorable" });
    }
    // A whole surrogate pair is ordinary text.
    const emoji = { text: `${filler}😀` };
    expect((await packCaptureJsonZstd({ json: emoji, canonicalBytes: canonicalizeCaptureJson(emoji) })).status)
      .toBe("packed");
  });
});

describe("hot_zstd codec — proof on read", () => {
  it("rejects a flipped byte, a wrong digest, a wrong length, an unknown codec and a non-zstd body", async () => {
    const { frame, expected } = await packed(largeBody());

    const flipped = Buffer.from(frame);
    flipped[Math.floor(flipped.length / 2)]! ^= 0xff;
    await expect(unpackCaptureJsonZstd(flipped, expected)).rejects.toBeInstanceOf(CaptureJsonZstdCorruptError);

    await expect(unpackCaptureJsonZstd(frame, { ...expected, contentSha256: Buffer.alloc(32, 1) }))
      .rejects.toThrow(/sha256/);
    await expect(unpackCaptureJsonZstd(frame, { ...expected, logicalBytes: expected.logicalBytes + 1 }))
      .rejects.toBeInstanceOf(CaptureJsonZstdCorruptError);
    await expect(unpackCaptureJsonZstd(frame, { ...expected, logicalBytes: expected.logicalBytes - 1 }))
      .rejects.toBeInstanceOf(CaptureJsonZstdCorruptError);
    await expect(unpackCaptureJsonZstd(frame, { ...expected, codecVersion: 2 }))
      .rejects.toThrow(/codec v2/);
    await expect(unpackCaptureJsonZstd(Buffer.from("{\"not\":\"zstd\"}"), expected))
      .rejects.toThrow(/not a zstd frame/);
  });

  it("keeps an own \"__proto__\" key as data, never as the prototype", async () => {
    const parsed = JSON.parse(`{"__proto__":{"polluted":true},"filler":${JSON.stringify(largeBody().list)}}`) as object;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);

    const { frame, expected } = await packed(parsed);
    const read = await readCaptureJsonZstd(frame, expected) as Record<string, unknown>;

    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(Object.hasOwn(read, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(read, "__proto__")).toMatchObject({
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(read)).toContain('"__proto__":{"polluted":true}');
  });
});

describe("hot_zstd codec — jsonb key order", () => {
  it("orders keys like jsonb: shorter UTF-8 first, then by bytes, at every depth", () => {
    const value = {
      "😀": 1,
      "Я": 2,
      "ä": 3,
      bb: 4,
      ab: 5,
      z: 6,
      a: 7,
      nested: [{ "ёж": 1, "b": 2, "яя": 3, "aa": 4 }],
    };
    const ordered = toPostgresJsonbKeyOrder(value) as Record<string, unknown>;

    // "ä" (C3 A4) and "Я" (D0 AF) are two UTF-8 bytes each, so they sort with
    // the two-letter ASCII keys, after them by byte value; "😀" is four bytes.
    // UTF-16 order would put "😀" before "Я" — jsonb does not.
    expect(Object.keys(ordered)).toEqual(["a", "z", "ab", "bb", "ä", "Я", "😀", "nested"]);
    const inner = (ordered.nested as Array<Record<string, unknown>>)[0]!;
    // "я" is U+044F (D1 8F), "ё" U+0451 (D1 91): the bytes decide.
    expect(Object.keys(inner)).toEqual(["b", "aa", "яя", "ёж"]);
    expect(ordered).toEqual(value);
  });

  it("leaves integer-like keys where JS itself puts them, as a jsonb read does", () => {
    const ordered = toPostgresJsonbKeyOrder({ b: 1, "10": 2, "2": 3 });
    expect(JSON.stringify(ordered)).toBe('{"2":3,"10":2,"b":1}');
  });

  it("serves a frame in jsonb order, not in the codec's UTF-16 order", async () => {
    const value = { ...largeBody(), "Я": "cyrillic", "😀": "emoji", "zz": "ascii" };
    const { frame, canonicalBytes, expected } = await packed(value);

    // The canonical bytes (and so the frame) use the frozen UTF-16 order …
    const canonicalKeys = Object.keys(JSON.parse(canonicalBytes.toString("utf8")) as object);
    expect(canonicalKeys).toEqual(["list", "zz", "Я", "😀"]);
    // … and the read answers in jsonb's.
    expect(Object.keys(await readCaptureJsonZstd(frame, expected) as object))
      .toEqual(["zz", "Я", "list", "😀"]);
  });

  it("refuses corrupt catalog metadata claiming logicalBytes above the 8 MiB ceiling", async () => {
    const { frame, expected } = await packed(largeBody());
    await expect(
      unpackCaptureJsonZstd(frame, { ...expected, logicalBytes: CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES + 1 }),
    ).rejects.toThrow(CaptureJsonZstdCorruptError);
    await expect(
      unpackCaptureJsonZstd(frame, { ...expected, logicalBytes: 0 }),
    ).rejects.toThrow(CaptureJsonZstdCorruptError);
  });
});

describe("hot_zstd erasure — sanitized SQL errors and final-page cap", () => {
  it("never leaks decompressed body text when the VALUES match query fails", async () => {
    const sentinel = "BYSTANDER_PRIVATE_TEXT_99887766";
    const body = { ...largeBody(), note: sentinel };
    const { frame, expected } = await packed(body);
    let call = 0;
    const fakeTx = {
      execute: async () => {
        call += 1;
        if (call === 1) return { rows: [] }; // set_config log_min_duration_statement
        if (call === 2) return { rows: [] }; // Pass 1: capture_json_hot_bodies
        if (call === 3) {
          return {
            rows: [{
              bucket_month: "2026-12-01",
              object_id: "42",
              platform_account_id: "1",
              access_class: "ordinary_capture",
              erasure_domain: "fan_subject",
              representation: "canonical_json",
              logical_bytes: String(expected.logicalBytes),
              content_sha256: expected.contentSha256.toString("hex"),
              codec_version: expected.codecVersion,
            }],
          };
        }
        if (call === 4) {
          return { rows: [{ bucket_month: "2026-12-01", object_id: "42", body: frame }] };
        }
        const err = Object.assign(
          new Error(`Failed query: select ... params: 2026-12-01,42,${JSON.stringify(body)}`),
          { cause: { code: "57014" } },
        );
        throw err;
      },
    };
    const fakeDb = {
      transaction: async <T,>(fn: (tx: typeof fakeTx) => Promise<T>) => fn(fakeTx),
    } as unknown as Database;

    let caught: unknown;
    try {
      await scanCapturePayloadObjectsForErasureSubject(fakeDb, {
        platformAccountIds: [1],
        includeUnmappedAccounts: false,
        erasureDomains: ["fan_subject"],
        subject: capturePayloadErasureSubject("fan_target_1"),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CapturePayloadErasureIncompleteError);
    const msg = caught instanceof Error ? caught.message : String(caught);
    expect(msg).toContain("SQLSTATE 57014");
    expect(msg).not.toContain(sentinel);
    expect((caught as { cause?: unknown }).cause).toBeUndefined();
  });

  it("refuses an unbounded plan when a final partial page crosses maxObjects", async () => {
    let call = 0;
    const makeRow = (id: number) => ({
      bucket_month: "2026-12-01",
      object_id: String(id),
      platform_account_id: "1",
      access_class: "ordinary_capture",
      erasure_domain: "fan_subject",
      representation: "canonical_json",
      logical_bytes: "12",
      content_sha256: "0".repeat(64),
    });
    const fakeTx = {
      execute: async () => {
        call += 1;
        if (call === 1) return { rows: [] };
        return { rows: [makeRow(1), makeRow(2), makeRow(3)] };
      },
    };
    const fakeDb = {
      transaction: async <T,>(fn: (tx: typeof fakeTx) => Promise<T>) => fn(fakeTx),
    } as unknown as Database;

    await expect(
      scanCapturePayloadObjectsForErasureSubject(fakeDb, {
        platformAccountIds: [1],
        includeUnmappedAccounts: false,
        erasureDomains: ["fan_subject"],
        subject: capturePayloadErasureSubject("fan_target_1"),
        pageSize: 10,
        maxObjects: 2,
      }),
    ).rejects.toThrow(/exceeded 2 objects/);
  });
});
