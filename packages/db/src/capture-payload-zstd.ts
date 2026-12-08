// The `hot_zstd` body codec of the capture catalog (migration 0458).
//
// A `hot_zstd` object is an ordinary canonical_json object (codec v1, the same
// identity, digest and logical_bytes as its jsonb twin would have) whose body
// row holds ONE zstd frame of the canonical bytes instead of a jsonb value.
// This module is the only place that makes or reads such a frame. It is pure
// apart from node:zlib — no database, no clock, no config — and it adds no
// dependency: zstd is in node:zlib since Node 22.15.
//
// WHAT A FRAME MAY HOLD, and why each refusal exists. `packCaptureJsonZstd`
// says `refused` (the caller stores the body as jsonb, exactly as before) when:
//
//   too_small            < 4 KiB of canonical bytes: the frame header and the
//                        lost queryability cost more than the bytes saved.
//   too_large            > 8 MiB: one body read must stay a bounded allocation,
//                        and the erasure scan decompresses in bounded batches.
//   postgres_unstorable  the value holds U+0000 or an unpaired surrogate. jsonb
//                        refuses both, and the erasure scan turns every frame
//                        back into jsonb to apply the one subject predicate —
//                        a frame jsonb cannot hold would be a body erasure
//                        cannot read (22P05), so it is never written.
//   low_savings          the frame is not at least 15 % smaller.
//   round_trip_mismatch  the frame did not decompress to the identical bytes.
//                        Never expected; it is the last check before a write
//                        whose only copy may be this frame.
//
// THE FRAME: level 6, the zstd content checksum on, no dictionary (a frame is
// self-contained, so no shared state can make a body unreadable).
//
// READING: `unpackCaptureJsonZstd` proves the frame against the OBJECT it
// belongs to — codec version, exact length and the object's own sha256 — and
// throws `CaptureJsonZstdCorruptError` on any difference. `readCaptureJsonZstd`
// then parses the canonical text and rebuilds every object in the key order a
// jsonb value has (`toPostgresJsonbKeyOrder`), so a reader cannot tell which
// tier served it: even `JSON.stringify` over a `hot_zstd` read and a jsonb read
// of the same content agree, which the rejournal path depends on.

import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";

import { countPostgresUnstorableDeep } from "@agency_hub_core/shared";

import { CAPTURE_JSON_CODEC_VERSION, digestCapturePayload } from "./capture-payload-codec.ts";

export const CAPTURE_JSON_ZSTD_LEVEL = 6;
export const CAPTURE_JSON_ZSTD_MIN_LOGICAL_BYTES = 4 * 1024;
export const CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES = 8 * 1024 * 1024;
/** The frame must be at least this share smaller than the canonical bytes. */
export const CAPTURE_JSON_ZSTD_MIN_SAVINGS = 0.15;

/** The zstd frame magic number, little-endian on the wire (RFC 8878 §3.1.1). */
const ZSTD_FRAME_MAGIC = 0xfd2fb528;

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

export type CaptureJsonZstdRefusal =
  | "too_small"
  | "too_large"
  | "postgres_unstorable"
  | "low_savings"
  | "round_trip_mismatch";

export type CaptureJsonZstdPack =
  | { status: "packed"; frame: Buffer }
  | { status: "refused"; reason: CaptureJsonZstdRefusal };

export interface CaptureJsonZstdPackInput {
  /** The parsed value: what the U+0000 / surrogate check walks. */
  json: unknown;
  /** `canonicalizeCaptureJson(json)` — what the frame holds. */
  canonicalBytes: Buffer;
}

/** A frame that cannot be proved to be the object's body: unknown codec, not a
 *  zstd frame, a frame zstd rejects, a wrong length or a wrong digest. */
export class CaptureJsonZstdCorruptError extends Error {
  override readonly name = "CaptureJsonZstdCorruptError";
}

/** A writer that asked for `hot_zstd` or nothing (`onZstdRefusal: "refuse"`, capture-payloads.ts) and whose
 *  body the codec refused: thrown before any statement, so nothing of the object was written. */
export class CaptureJsonZstdRefusedError extends Error {
  override readonly name = "CaptureJsonZstdRefusedError";

  constructor(readonly reason: CaptureJsonZstdRefusal) {
    super(`hot_zstd refused the body (${reason}); nothing was written`);
  }
}

export async function packCaptureJsonZstd(input: CaptureJsonZstdPackInput): Promise<CaptureJsonZstdPack> {
  const canonical = input.canonicalBytes;
  if (canonical.length < CAPTURE_JSON_ZSTD_MIN_LOGICAL_BYTES) {
    return { status: "refused", reason: "too_small" };
  }
  if (canonical.length > CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES) {
    return { status: "refused", reason: "too_large" };
  }
  const unstorable = countPostgresUnstorableDeep(input.json);
  if (unstorable.nul + unstorable.loneSurrogates > 0) {
    return { status: "refused", reason: "postgres_unstorable" };
  }
  const frame = await compress(canonical, {
    params: {
      [constants.ZSTD_c_compressionLevel]: CAPTURE_JSON_ZSTD_LEVEL,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });
  if (frame.length > canonical.length * (1 - CAPTURE_JSON_ZSTD_MIN_SAVINGS)) {
    return { status: "refused", reason: "low_savings" };
  }
  let roundTrip: Buffer;
  try {
    roundTrip = await decompress(frame, { maxOutputLength: canonical.length });
  } catch {
    return { status: "refused", reason: "round_trip_mismatch" };
  }
  if (Buffer.compare(roundTrip, canonical) !== 0) {
    return { status: "refused", reason: "round_trip_mismatch" };
  }
  return { status: "packed", frame };
}

/** `packCaptureJsonZstd` for a caller that only needs the frame: `null` means
 *  refused, and the body is stored as jsonb. */
export async function compressCaptureJsonZstd(input: CaptureJsonZstdPackInput): Promise<Buffer | null> {
  const packed = await packCaptureJsonZstd(input);
  return packed.status === "packed" ? packed.frame : null;
}

/** What the catalog row says the body is: the frame must agree on all three. */
export interface CaptureJsonZstdExpected {
  codecVersion: number;
  logicalBytes: number;
  contentSha256: Buffer;
}

/** The canonical bytes inside a frame, proved against the object's identity. */
export async function unpackCaptureJsonZstd(
  frame: Buffer,
  expected: CaptureJsonZstdExpected,
): Promise<Buffer> {
  if (expected.codecVersion !== CAPTURE_JSON_CODEC_VERSION) {
    throw new CaptureJsonZstdCorruptError(
      `hot_zstd body under canonical codec v${expected.codecVersion}; only v${CAPTURE_JSON_CODEC_VERSION} is known`,
    );
  }
  if (
    !Number.isSafeInteger(expected.logicalBytes)
    || expected.logicalBytes < 1
    || expected.logicalBytes > CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES
  ) {
    throw new CaptureJsonZstdCorruptError(
      `hot_zstd object logicalBytes ${expected.logicalBytes} is outside 1..${CAPTURE_JSON_ZSTD_MAX_LOGICAL_BYTES}`,
    );
  }
  if (frame.length < 4 || frame.readUInt32LE(0) !== ZSTD_FRAME_MAGIC) {
    throw new CaptureJsonZstdCorruptError("hot_zstd body is not a zstd frame");
  }
  let canonical: Buffer;
  try {
    canonical = await decompress(frame, { maxOutputLength: expected.logicalBytes });
  } catch (error) {
    throw new CaptureJsonZstdCorruptError(
      `hot_zstd frame does not decompress: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (canonical.length !== expected.logicalBytes) {
    throw new CaptureJsonZstdCorruptError(
      `hot_zstd frame holds ${canonical.length} bytes, the object ${expected.logicalBytes}`,
    );
  }
  const digest = digestCapturePayload({
    representation: "canonical_json",
    codecVersion: expected.codecVersion,
    canonicalBytes: canonical,
  });
  if (!digest.equals(expected.contentSha256)) {
    throw new CaptureJsonZstdCorruptError("hot_zstd frame does not match the object's sha256");
  }
  return canonical;
}

/** Parse already-verified canonical bytes into the JS value a jsonb read returns. */
export function parseCaptureJsonZstdCanonical(canonical: Buffer): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonical.toString("utf8"));
  } catch (error) {
    throw new CaptureJsonZstdCorruptError(
      `hot_zstd body is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return toPostgresJsonbKeyOrder(parsed);
}

/** A `hot_zstd` body as the value a jsonb read of the same content returns. */
export async function readCaptureJsonZstd(
  frame: Buffer,
  expected: CaptureJsonZstdExpected,
): Promise<unknown> {
  const canonical = await unpackCaptureJsonZstd(frame, expected);
  return parseCaptureJsonZstdCanonical(canonical);
}

interface JsonbKey {
  key: string;
  bytes: Buffer;
}

/** jsonb's own key order (`lengthCompareJsonbString`): the shorter UTF-8 key
 *  first, equal lengths by their bytes. */
function compareJsonbKeys(left: JsonbKey, right: JsonbKey): number {
  if (left.bytes.length !== right.bytes.length) {
    return left.bytes.length - right.bytes.length;
  }
  return Buffer.compare(left.bytes, right.bytes);
}

/**
 * A deep copy of a parsed JSON value whose objects have their keys inserted in
 * the order a Postgres jsonb value stores them — so the object a jsonb column
 * hands back through node-postgres (JSON.parse of jsonb's output) and this copy
 * enumerate the same way. Integer-like keys are enumerated first by JS itself,
 * on both sides alike.
 *
 * Keys are defined with `Object.defineProperty`, never assigned: a parsed own
 * key `"__proto__"` stays an own, enumerable data property, exactly as
 * JSON.parse made it, instead of replacing the copy's prototype.
 */
export function toPostgresJsonbKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toPostgresJsonbKeyOrder(item));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  const keys: JsonbKey[] = Object.keys(record).map((key) => ({ key, bytes: Buffer.from(key, "utf8") }));
  keys.sort(compareJsonbKeys);
  const out: Record<string, unknown> = {};
  for (const { key } of keys) {
    Object.defineProperty(out, key, {
      value: toPostgresJsonbKeyOrder(record[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
