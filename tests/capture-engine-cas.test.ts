// Disk plan phase 3: the Sync Engine's `hot_zstd` catalog writer, without a database.
//
//   1. The kind list is exact, holds no excluded kind, and no kind of it is read by SQL that digs into a
//      journal body (`observations.payload`, `capture_json_hot_bodies`) instead of the payload seam.
//   2. The two live settings validate as the registry says, and `off` is inert: one settings reading per
//      interval, never one per capture, and no catalog statement.
//   3. The write before the capture transaction: `hot_zstd` or nothing, text jsonb cannot hold refused
//      before any statement, every failure an inline-only capture.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CaptureJsonZstdRefusedError,
  type Database,
  putPayloadObject,
  type PutPayloadObjectInput,
  type PutPayloadObjectResult,
} from "@agency_hub_core/db";
import { FANSLY_WIRE_IDS, fanslyWireSpec } from "@agency_hub_core/fansly";
import {
  type AppConfig,
  captureEngineCasPageInScope,
  getDescriptor,
  loadConfig,
  parseCaptureEngineCasPages,
  validateConfigOverride,
} from "@agency_hub_core/shared";

import {
  CAPTURE_ENGINE_CAS_EXCLUDED_KINDS,
  CAPTURE_ENGINE_CAS_KINDS,
  CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS,
  captureEngineCasModeFor,
  getCaptureEngineCasCounters,
  noteCaptureEngineCasCommitted,
  prepareCaptureEngineCas,
  resetCaptureEngineCasForTests,
} from "../apps/runtime/src/services/capture-engine-cas.ts";
import type { SettingsSource } from "../apps/runtime/src/sync/engine/ports.ts";

beforeEach(() => {
  resetCaptureEngineCasForTests();
});

// ── 1. the kinds ─────────────────────────────────────────────────────────────

const EXPECTED_KINDS = [
  "earnings_transactions", "dm_conversations", "creator_stats_media_top", "creator_stats_media", "followers",
  "notifications", "vault_media", "creator_stats_summary", "media_offer_stats", "posts", "creator_stats_series",
  "subscribers", "account_me", "account_lookup", "account_lists", "account_walls", "account_media_batch",
  "account_media_bundle_batch", "account_stats", "account_tip_goals",
];

function excluded(kind: string): boolean {
  return Object.keys(CAPTURE_ENGINE_CAS_EXCLUDED_KINDS).some((entry) => (
    entry.endsWith("*") ? kind.startsWith(entry.slice(0, -1)) : kind === entry
  ));
}

describe("the kind list", () => {
  it("is exactly the twenty named kinds, each a Sync Engine wire kind, with no mask", () => {
    expect([...CAPTURE_ENGINE_CAS_KINDS].sort()).toEqual([...EXPECTED_KINDS].sort());
    expect(new Set(CAPTURE_ENGINE_CAS_KINDS).size).toBe(CAPTURE_ENGINE_CAS_KINDS.length);
    const wireKinds = new Set(FANSLY_WIRE_IDS.map((id) => fanslyWireSpec(id).kind).filter((kind) => kind !== null));
    for (const kind of CAPTURE_ENGINE_CAS_KINDS) {
      expect(kind).toMatch(/^[a-z_]+$/);
      expect(wireKinds.has(kind), kind).toBe(true);
    }
  });

  it("holds none of the excluded kinds", () => {
    for (const kind of [
      "account_lookup_public", "fan_earnings_stats", "fan_earnings_monthly", "dm_messages", "purchase_history",
      "purchase_history_items", "posts_scheduled",
    ]) {
      expect(excluded(kind), kind).toBe(true);
      expect(CAPTURE_ENGINE_CAS_KINDS as readonly string[]).not.toContain(kind);
    }
    for (const kind of CAPTURE_ENGINE_CAS_KINDS) expect(excluded(kind), kind).toBe(false);
  });
});

// The direct-SQL guard. A file whose SQL digs into a journal body — a column of `observations.payload`
// taken apart in SQL, a `capture_json_hot_bodies` join — reads bytes a `hot_zstd` or pointer-only row does
// not have there. No such file may name a kind of the list. Every literal of the list a body-reading file
// names must be one of the reviewed hits below, each with why it is not a body read of that kind.

const ROOTS = ["apps/runtime/src", "packages/db/src"];
const BODY_SQL = /\b[a-z]{1,8}\.payload\b(?![_A-Za-z])\s*(?:->|#>|::|,|\s+as\b|\s+from\b|\s+is\b|$)|\bpayload\s*(?:->>?|#>>?)|\bselect\b[\s\S]{0,160}\bpayload\b(?![_A-Za-z])[\s\S]{0,160}\bfrom\s+observations\b|capture_json_hot_bodies/im;

const REVIEWED: Record<string, Record<string, { why: string; holds?: RegExp }>> = {
  "apps/runtime/src/services/fansly-page-profile-backfill.ts": {
    account_me: { why: "read through the payload seam with its reference", holds: /resolveCapturePayloadRow\(/ },
  },
  "apps/runtime/src/services/onlyfans-registration-backfill.ts": {
    dm_conversations: { why: "OnlyFans rows only; the engine journals Fansly", holds: /o\.platform = 'onlyfans'/ },
  },
  "packages/db/src/repositories/agent-read.ts": {
    posts: { why: "the parse-debt probe reads parse_version, never the body" },
  },
  "packages/db/src/repositories/onlyfans-feed.ts": {
    subscribers: { why: "a feed poll cursor's name, not an observation kind" },
  },
};

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (path.endsWith(".ts")) yield path;
  }
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Extract `sql\`...\`` bodies with balanced `${ ... }` nesting so nested `sql\`...\`` fragments do not
 *  truncate the enclosing query. */
function sqlOf(text: string): string {
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    const idx = text.indexOf("sql`", i);
    if (idx < 0) break;
    let pos = idx + 4;
    let body = "";
    const scanTemplate = () => {
      while (pos < text.length) {
        const ch = text[pos]!;
        if (ch === "\\") {
          body += text.slice(pos, pos + 2);
          pos += 2;
          continue;
        }
        if (ch === "`") {
          pos += 1;
          return;
        }
        if (ch === "$" && text[pos + 1] === "{") {
          pos += 2;
          body += " ";
          let depth = 1;
          while (pos < text.length && depth > 0) {
            const c = text[pos]!;
            if (c === "\\") { pos += 2; continue; }
            if (c === "`") {
              pos += 1;
              scanTemplate();
              continue;
            }
            if (c === "{") depth += 1;
            else if (c === "}") depth -= 1;
            pos += 1;
          }
          continue;
        }
        body += ch;
        pos += 1;
      }
    };
    scanTemplate();
    chunks.push(body);
    i = pos;
  }
  for (const m of text.matchAll(/sql\.raw\(([\s\S]*?)\)/g)) chunks.push(m[1]!);
  return chunks.join("\n");
}

describe("no kind of the list is read by SQL from a journal body", () => {
  const kinds = new Set<string>(CAPTURE_ENGINE_CAS_KINDS);
  const readers = ROOTS.flatMap((root) => [...sourceFiles(root)]).filter((file) => BODY_SQL.test(sqlOf(readFileSync(file, "utf8"))));

  it("finds the known direct readers", () => {
    for (const file of [
      "packages/db/src/repositories/fansly-public-lookup.ts",
      "packages/db/src/repositories/shift-review.ts",
      "packages/db/src/repositories/onlyfans-feed.ts",
      "packages/db/src/repositories/sync/live-messages.ts",
      "packages/db/src/repositories/sync/observability.ts",
      "packages/db/src/repositories/observations.ts",
      "apps/runtime/src/services/onlyfans-registration-backfill.ts",
    ]) {
      expect(readers, file).toContain(file);
    }
  });

  for (const root of ROOTS) {
    it(`under ${root}`, () => {
      for (const file of readers.filter((path) => path.startsWith(root))) {
        const text = withoutComments(readFileSync(file, "utf8"));
        const named = new Set([...text.matchAll(/['"`]([a-z0-9_]+)['"`]/g)].map((m) => m[1]!).filter((k) => kinds.has(k)));
        for (const kind of named) {
          const reviewed = REVIEWED[file]?.[kind];
          expect(reviewed, `${file} names the allowlisted kind "${kind}" next to SQL that reads a journal body`).toBeDefined();
          if (reviewed?.holds !== undefined) expect(text, `${file}: ${reviewed.why}`).toMatch(reviewed.holds);
        }
      }
    });
  }

  it("keeps account_lookup_public out: its reader takes o.payload as it is", () => {
    const text = readFileSync("packages/db/src/repositories/fansly-public-lookup.ts", "utf8");
    expect(text).toMatch(/o\.payload/);
    expect(excluded("account_lookup_public")).toBe(true);
  });
});

// ── 2. the settings ──────────────────────────────────────────────────────────

describe("the live settings", () => {
  it("default to off and no page", () => {
    const config = loadConfig({
      DATABASE_URL: "postgres://localhost/x",
      APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    }, { loadDotEnv: false });
    expect(config.captureEngineCasMode).toBe("off");
    expect(config.captureEngineCasPages).toBe("");
    expect(getDescriptor("captureEngineCasMode")).toMatchObject({ default: "off", runtimeApply: "live", editability: "editable" });
    expect(getDescriptor("captureEngineCasPages")).toMatchObject({ default: "", runtimeApply: "live", editability: "editable" });
  });

  it("refuse an env value the writer cannot read", () => {
    const base = { DATABASE_URL: "postgres://localhost/x", APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
    expect(() => loadConfig({ ...base, CAPTURE_ENGINE_CAS_MODE: "on" }, { loadDotEnv: false })).toThrow();
    expect(() => loadConfig({ ...base, CAPTURE_ENGINE_CAS_PAGES: "dev-page-1" }, { loadDotEnv: false })).toThrow();
    expect(loadConfig({ ...base, CAPTURE_ENGINE_CAS_MODE: "dual", CAPTURE_ENGINE_CAS_PAGES: "*" }, { loadDotEnv: false }))
      .toMatchObject({ captureEngineCasMode: "dual", captureEngineCasPages: "*" });
  });

  it("validate overrides: the three modes, * or page ids, and empty string", () => {
    for (const mode of ["off", "dual", "pointer_only"]) {
      expect(validateConfigOverride("captureEngineCasMode", mode)).toEqual({ ok: true, value: mode });
    }
    expect(validateConfigOverride("captureEngineCasMode", "on").ok).toBe(false);
    expect(validateConfigOverride("captureEngineCasMode", true).ok).toBe(false);
    expect(validateConfigOverride("captureEngineCasPages", "*")).toEqual({ ok: true, value: "*" });
    expect(validateConfigOverride("captureEngineCasPages", "")).toEqual({ ok: true, value: "" });
    expect(validateConfigOverride("captureEngineCasPages", " 12, 17 ")).toEqual({ ok: true, value: "12, 17" });
    for (const bad of ["dev-page-1", "12,dev-page-1", "0", "-3", "1.5", "*,12", "12,,17", "9007199254740993"]) {
      expect(validateConfigOverride("captureEngineCasPages", bad).ok, bad).toBe(false);
    }
  });

  it("name the pages in scope", () => {
    const all = parseCaptureEngineCasPages("*");
    const some = parseCaptureEngineCasPages("12, 17");
    const none = parseCaptureEngineCasPages("");
    expect(all.ok && captureEngineCasPageInScope(all.value, 99)).toBe(true);
    expect(some.ok && captureEngineCasPageInScope(some.value, 17)).toBe(true);
    expect(some.ok && captureEngineCasPageInScope(some.value, 18)).toBe(false);
    expect(none.ok && captureEngineCasPageInScope(none.value, 12)).toBe(false);
  });
});

/** A settings source that answers from a map and counts its readings. */
function stubSettings(values: Partial<AppConfig>, options: { fail?: boolean } = {}) {
  const reads: string[] = [];
  const settings: SettingsSource = {
    field: async (key) => {
      reads.push(key);
      if (options.fail === true) throw new Error("the database is gone");
      return values[key] as never;
    },
    read: async () => {
      reads.push("read");
      if (options.fail === true) throw new Error("the database is gone");
      return { ...values } as AppConfig;
    },
  };
  return { settings, reads };
}

describe("the mode a page's capture gets", () => {
  it("is off without settings, with the mode off, or for a page out of scope", async () => {
    expect(await captureEngineCasModeFor(undefined, 1)).toBe("off");
    const off = stubSettings({ captureEngineCasMode: "off", captureEngineCasPages: "*" });
    expect(await captureEngineCasModeFor(off.settings, 1)).toBe("off");
    const elsewhere = stubSettings({ captureEngineCasMode: "dual", captureEngineCasPages: "5" });
    expect(await captureEngineCasModeFor(elsewhere.settings, 1)).toBe("off");
    expect(await captureEngineCasModeFor(elsewhere.settings, 5)).toBe("dual");
    const nothing = stubSettings({ captureEngineCasMode: "pointer_only", captureEngineCasPages: "" });
    expect(await captureEngineCasModeFor(nothing.settings, 5)).toBe("off");
  });

  it("reads one atomic snapshot per interval, however many captures", async () => {
    const off = stubSettings({ captureEngineCasMode: "off", captureEngineCasPages: "*" });
    const t0 = 1_000_000;
    for (let i = 0; i < 50; i += 1) await captureEngineCasModeFor(off.settings, 1, t0 + i);
    expect(off.reads).toEqual(["read"]);
    await captureEngineCasModeFor(off.settings, 1, t0 + CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS);
    expect(off.reads).toEqual(["read", "read"]);
  });

  it("reads mode and pages atomically so a (pointer_only, 7) -> (dual, *) flip never yields pointer_only for page 17", async () => {
    let state: Partial<AppConfig> = { captureEngineCasMode: "pointer_only", captureEngineCasPages: "7" };
    let fieldCalled = false;
    const settings: SettingsSource = {
      field: async () => {
        fieldCalled = true;
        throw new Error("must not call settings.field separately");
      },
      read: async () => {
        const snap = { ...state };
        state = { captureEngineCasMode: "dual", captureEngineCasPages: "*" };
        return snap as AppConfig;
      },
    };
    const t0 = 2_000_000;
    expect(await captureEngineCasModeFor(settings, 17, t0)).toBe("off");
    expect(await captureEngineCasModeFor(settings, 7, t0)).toBe("pointer_only");
    expect(await captureEngineCasModeFor(settings, 17, t0 + CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS)).toBe("dual");
    expect(fieldCalled).toBe(false);
  });

  it("is off for the interval when the settings cannot be read", async () => {
    const broken = stubSettings({}, { fail: true });
    expect(await captureEngineCasModeFor(broken.settings, 1, 5)).toBe("off");
    expect(await captureEngineCasModeFor(broken.settings, 1, 6)).toBe("off");
    expect(broken.reads).toHaveLength(1);
  });
});

// ── 3. the write before the capture transaction ──────────────────────────────

/** A JSON body well over 4 KiB that zstd shrinks a lot. */
function bigBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    response: Array.from({ length: 120 }, (_, i) => ({ id: String(1_000 + i), text: "the same words again ".repeat(3) })),
  };
}

function stored(overrides: Partial<PutPayloadObjectResult> = {}): PutPayloadObjectResult {
  return {
    bucketMonth: "2026-12-01",
    objectId: 42,
    accessClass: "ordinary_capture",
    erasureDomain: "fan_subject",
    representation: "canonical_json",
    codecVersion: 1,
    contentSha256: Buffer.alloc(32),
    collisionOrdinal: 0,
    logicalBytes: 9_000,
    created: true,
    storageTier: "hot_zstd",
    zstdRefusal: null,
    ...overrides,
  };
}

/** A handle with no database behind it: any statement fails the test. */
const NO_DB = {
  execute: async () => {
    throw new Error("no statement may run here");
  },
} as unknown as Database;

describe("prepareCaptureEngineCas", () => {
  const on = (mode: "dual" | "pointer_only", pages = "7") => stubSettings({ captureEngineCasMode: mode, captureEngineCasPages: pages });

  it("does nothing while off: no write, no counter", async () => {
    const put = vi.fn();
    const off = stubSettings({ captureEngineCasMode: "off", captureEngineCasPages: "*" });
    expect(await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: bigBody() }, { settings: off.settings, put })).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(getCaptureEngineCasCounters().engineCasAttempted).toBe(0);
  });

  it("skips every kind outside the list without reading the settings", async () => {
    const put = vi.fn();
    const dual = on("dual");
    for (const kind of ["account_lookup_public", "fan_earnings_stats", "dm_messages", "posts:failed", "posts:unconfirmed", "posts:late"]) {
      expect(await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind, payload: bigBody() }, { settings: dual.settings, put })).toBeNull();
    }
    expect(put).not.toHaveBeenCalled();
    expect(dual.reads).toEqual([]);
  });

  it("dual: asks for hot_zstd or nothing, for the page's ordinary capture lane, and keeps the inline body", async () => {
    const put = vi.fn(async (_db: Database, _input: PutPayloadObjectInput) => stored());
    const write = await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: bigBody() }, { settings: on("dual").settings, put });
    expect(write).toEqual({ ref: { bucketMonth: "2026-12-01", objectId: 42 }, omitInlinePayload: false });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![1]).toMatchObject({
      representation: "canonical_json",
      storageTier: "hot_zstd",
      onZstdRefusal: "refuse",
      lane: "platform_capture",
      platformAccountId: 7,
    });
    expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasAttempted: 1, engineCasStoredZstd: 1 });
  });

  it("pointer_only: asks the insert to leave the inline body out", async () => {
    const put = vi.fn(async () => stored());
    const write = await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "account_me", payload: bigBody() }, { settings: on("pointer_only", "*").settings, put });
    expect(write?.omitInlinePayload).toBe(true);
  });

  it("refuses U+0000 and unpaired surrogates before any catalog statement", async () => {
    // Uses the real `putPayloadObject` against `NO_DB`: any SQL statement would throw and count as a failure,
    // not a `postgres_unstorable` refusal.
    for (const payload of [bigBody({ note: "a\u0000b" }), bigBody({ ["k\uD800"]: 1 }), bigBody({ note: "x\uDC00" })]) {
      expect(await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload }, { settings: on("dual").settings })).toBeNull();
    }
    expect(getCaptureEngineCasCounters()).toMatchObject({
      engineCasRefusedInline: 3,
      engineCasRefusedBy: { postgres_unstorable: 3 },
      engineCasFailedInline: 0,
    });
  });

  it("writes no jsonb copy for a body zstd refuses: the real writer throws before its first statement", async () => {
    // NO_DB fails on any statement: a jsonb fallback write would surface as a failure, not a refusal.
    const small = await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: { response: [1, 2, 3] } }, { settings: on("dual").settings });
    expect(small).toBeNull();
    const lowSavings = vi.fn(async () => {
      throw new CaptureJsonZstdRefusedError("low_savings");
    });
    expect(await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: bigBody() }, { settings: on("dual").settings, put: lowSavings })).toBeNull();
    expect(getCaptureEngineCasCounters()).toMatchObject({
      engineCasRefusedInline: 2,
      engineCasRefusedBy: { too_small: 1, low_savings: 1 },
      engineCasFailedInline: 0,
    });
  });

  it("the real writer refuses with CaptureJsonZstdRefusedError and writes nothing", async () => {
    await expect(putPayloadObject(NO_DB, {
      representation: "canonical_json",
      json: { a: 1 },
      storageTier: "hot_zstd",
      onZstdRefusal: "refuse",
      captureInstant: new Date("2026-12-09T00:00:00Z"),
      lane: "platform_capture",
      platformAccountId: 7,
    })).rejects.toBeInstanceOf(CaptureJsonZstdRefusedError);
  });

  it("falls open to inline on any catalog failure, and says so", async () => {
    const warn = vi.fn();
    const put = vi.fn(async () => {
      throw new Error("relation capture_payload_objects_2031_01 does not exist");
    });
    const write = await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: bigBody() }, {
      settings: on("pointer_only").settings,
      put,
      logger: { warn },
    });
    expect(write).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasFailedInline: 1, engineCasStoredZstd: 0 });
  });

  it("counts a body that deduped onto an existing jsonb object apart", async () => {
    const put = vi.fn(async () => stored({ storageTier: "hot", created: false }));
    const write = await prepareCaptureEngineCas(NO_DB, { pageId: 7, kind: "posts", payload: bigBody() }, { settings: on("dual").settings, put });
    expect(write?.ref).toEqual({ bucketMonth: "2026-12-01", objectId: 42 });
    expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasDedupedHot: 1, engineCasStoredZstd: 0 });
  });

  it("counts what the insert did with the reference", () => {
    const write = { ref: { bucketMonth: "2026-12-01", objectId: 1 }, omitInlinePayload: true };
    noteCaptureEngineCasCommitted(write, { inserted: true, payloadRefVanished: false });
    noteCaptureEngineCasCommitted(write, { inserted: true, payloadRefVanished: true });
    noteCaptureEngineCasCommitted(write, { inserted: false, payloadRefVanished: false });
    noteCaptureEngineCasCommitted({ ...write, omitInlinePayload: false }, { inserted: true, payloadRefVanished: false });
    expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasPointerOnly: 1, engineCasRefVanished: 1 });
  });
});
