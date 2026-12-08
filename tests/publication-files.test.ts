import { describe, expect, it } from "vitest";

import {
  detectPublicationFileMime,
  isPublicationFileDue,
  PUBLICATION_FINISHED_STATUSES,
  publicationFileLimitBytes,
  publicationFileRetainUntil,
  publicationFileUploadRefusal,
  type PublicationFileUse,
} from "@agency_hub_core/shared";

import type { PublicationFileUseRecord } from "@agency_hub_core/db";

import {
  cleanPublicationFileName,
  publicationFilePath,
  retentionLogDue,
  tallyHeldByUnfinished,
  type PublicationFileRetentionSummary,
  type PublicationFilesHeldByUnfinished,
} from "../apps/runtime/src/services/publication-files.ts";

// Files of publications (docs/plans/2026-10-23-wall-posts, spec §7, plan PR 3):
// when Hub may delete a file's bytes, what a new upload may be, and the limits.
// The disk and row-lock half (upload, dedupe, deletion under the lock) is in
// publication-files.integration.test.ts.

const DAY = 24 * 60 * 60 * 1000;
const UPLOADED = new Date("2026-10-01T10:00:00Z");
const at = (days: number) => new Date(UPLOADED.getTime() + days * DAY);
const use = (status: PublicationFileUse["status"], days: number): PublicationFileUse => ({ status, statusChangedAt: at(days) });

describe("publication files: retention (spec §7)", () => {
  it("finished means a status nothing follows", () => {
    expect([...PUBLICATION_FINISHED_STATUSES].sort()).toEqual(
      ["cancelled", "missed", "not_published", "published", "rejected", "withdrawn"],
    );
  });

  it("a file no publication used goes 7 days after its upload", () => {
    expect(publicationFileRetainUntil({ storedAt: UPLOADED, uses: [] })).toEqual(at(7));
    expect(isPublicationFileDue({ storedAt: UPLOADED, uses: [] }, at(6.9))).toBe(false);
    expect(isPublicationFileDue({ storedAt: UPLOADED, uses: [] }, at(7))).toBe(true);
  });

  it("any publication that is not finished keeps the bytes, however old", () => {
    for (const status of ["draft", "approved", "submitting", "scheduled", "processing", "unknown"] as const) {
      const uses = [use("published", 1), use(status, 2)];
      expect(publicationFileRetainUntil({ storedAt: UPLOADED, uses })).toBeNull();
      expect(isPublicationFileDue({ storedAt: UPLOADED, uses }, at(400))).toBe(false);
    }
  });

  it("7 days after the last finished publication, not the first", () => {
    const uses = [use("published", 3), use("cancelled", 20), use("not_published", 10)];
    expect(publicationFileRetainUntil({ storedAt: UPLOADED, uses })).toEqual(at(27));
    expect(isPublicationFileDue({ storedAt: UPLOADED, uses }, at(26))).toBe(false);
    expect(isPublicationFileDue({ storedAt: UPLOADED, uses }, at(27))).toBe(true);
  });

  it("a new upload of the same bytes starts the 7 days again", () => {
    const uses = [use("published", 3)];
    expect(publicationFileRetainUntil({ storedAt: at(30), uses })).toEqual(at(37));
  });
});

describe("publication files: what unfinished publications hold", () => {
  const fileUse = (fileId: number, publicationId: number, status: PublicationFileUse["status"], days: number): PublicationFileUseRecord => ({
    fileId,
    publicationId,
    status,
    statusChangedAt: at(days),
    pageLabel: "dev-page-1",
    publishAt: at(days + 1),
  });
  const empty = (): PublicationFilesHeldByUnfinished => ({ files: 0, bytes: 0, oldestStatusChangedAt: null, byStatus: {} });

  it("counts each held file and its bytes once, however many publications and statuses hold it", () => {
    const held = empty();
    // File 1: two drafts and an unknown outcome. File 2: a draft and a published post.
    tallyHeldByUnfinished(held, { storedAt: UPLOADED, byteSize: 1000 }, [
      fileUse(1, 10, "draft", 5),
      fileUse(1, 11, "draft", 3),
      fileUse(1, 12, "unknown", 8),
    ]);
    tallyHeldByUnfinished(held, { storedAt: UPLOADED, byteSize: 500 }, [
      fileUse(2, 13, "published", 1),
      fileUse(2, 14, "draft", 9),
    ]);
    // File 3: finished only; file 4: no publication; file 5: held, its size unknown.
    tallyHeldByUnfinished(held, { storedAt: UPLOADED, byteSize: 7000 }, [fileUse(3, 15, "cancelled", 2)]);
    tallyHeldByUnfinished(held, { storedAt: UPLOADED, byteSize: 9000 }, []);
    tallyHeldByUnfinished(held, { storedAt: UPLOADED, byteSize: null }, [fileUse(5, 16, "approved", 4)]);
    expect(held).toEqual({
      files: 3,
      bytes: 1500,
      // The published post of file 2 finished earlier, but only unfinished ones say how long files wait.
      oldestStatusChangedAt: at(3),
      byStatus: { draft: 2, unknown: 1, approved: 1 },
    });
  });

  it("logs a pass that did something, a change of what is held, and once a day otherwise", () => {
    const now = new Date("2026-12-08T10:23:00Z");
    const pass = (overrides: Partial<PublicationFileRetentionSummary> = {}): PublicationFileRetentionSummary => ({
      checked: 4,
      deleted: 0,
      freedBytes: 0,
      incomingRemoved: 0,
      failed: 0,
      heldByUnfinished: { files: 2, bytes: 1500, oldestStatusChangedAt: at(3), byStatus: { draft: 2 } },
      ...overrides,
    });
    const first = retentionLogDue(pass(), null, now);
    expect(first.log).toBe(true);
    const hourLater = new Date(now.getTime() + 60 * 60 * 1000);
    expect(retentionLogDue(pass(), first.next, hourLater)).toEqual({ log: false, next: first.next });
    expect(retentionLogDue(pass({ deleted: 1, freedBytes: 10 }), first.next, hourLater).log).toBe(true);
    expect(retentionLogDue(pass({ failed: 1 }), first.next, hourLater).log).toBe(true);
    const changed = pass({ heldByUnfinished: { files: 2, bytes: 1500, oldestStatusChangedAt: at(3), byStatus: { draft: 1, unknown: 1 } } });
    const afterChange = retentionLogDue(changed, first.next, hourLater);
    expect(afterChange.log).toBe(true);
    expect(afterChange.next.loggedAt).toBe(hourLater.getTime());
    expect(retentionLogDue(pass(), first.next, new Date(now.getTime() + DAY - 1)).log).toBe(false);
    expect(retentionLogDue(pass(), first.next, new Date(now.getTime() + DAY)).log).toBe(true);
  });
});

describe("publication files: what an upload may be", () => {
  const bytes = (...values: Array<number | string>) => Uint8Array.from(values.flatMap((value) =>
    typeof value === "string" ? [...value].map((char) => char.charCodeAt(0)) : [value]));
  const ftyp = (brand: string) => bytes(0, 0, 0, 0x20, "ftyp", brand, 0, 0, 0, 0);

  it("reads the type from the bytes: photos and videos both platforms take", () => {
    expect(detectPublicationFileMime(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(detectPublicationFileMime(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a))).toBe("image/png");
    expect(detectPublicationFileMime(bytes("GIF89a"))).toBe("image/gif");
    expect(detectPublicationFileMime(bytes("RIFF", 0, 0, 0, 0, "WEBP"))).toBe("image/webp");
    expect(detectPublicationFileMime(ftyp("isom"))).toBe("video/mp4");
    expect(detectPublicationFileMime(ftyp("qt  "))).toBe("video/quicktime");
    expect(detectPublicationFileMime(bytes(0x1a, 0x45, 0xdf, 0xa3))).toBe("video/webm");
  });

  it("refuses sound, HEIC/AVIF pictures, documents and the empty file", () => {
    expect(detectPublicationFileMime(ftyp("M4A "))).toBeNull();
    expect(detectPublicationFileMime(ftyp("heic"))).toBeNull();
    expect(detectPublicationFileMime(ftyp("avif"))).toBeNull();
    expect(detectPublicationFileMime(bytes("RIFF", 0, 0, 0, 0, "WAVE"))).toBeNull();
    expect(detectPublicationFileMime(bytes("ID3", 3, 0))).toBeNull();
    expect(detectPublicationFileMime(bytes("%PDF-1.7"))).toBeNull();
    expect(detectPublicationFileMime(bytes())).toBeNull();
  });

  it("keeps a person's file name for people only", () => {
    expect(cleanPublicationFileName("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(cleanPublicationFileName("clip\n01.mp4")).toBe("clip_01.mp4");
    expect(cleanPublicationFileName("   ")).toBeNull();
    expect(cleanPublicationFileName(undefined)).toBeNull();
  });

  it("puts bytes only under the root, by model and sha256", () => {
    const sha = "a".repeat(64);
    expect(publicationFilePath("/files", { modelId: 7, contentSha256: sha })).toBe(`/files/7/${sha}`);
    expect(() => publicationFilePath("/files", { modelId: 7, contentSha256: "../x" })).toThrow();
    expect(() => publicationFilePath("/files", { modelId: 0, contentSha256: sha })).toThrow();
  });
});

describe("publication files: limits", () => {
  const { fileMaxBytes, totalMaxBytes } = publicationFileLimitBytes({ fileMaxMb: 500, totalMaxGb: 20 });

  it("are decimal units", () => {
    expect(fileMaxBytes).toBe(500_000_000);
    expect(totalMaxBytes).toBe(20_000_000_000);
  });

  it("refuse a file over its limit, and a new one that would pass the total", () => {
    const base = { fileMaxBytes, totalMaxBytes, alreadyStored: false };
    expect(publicationFileUploadRefusal({ ...base, byteSize: 500_000_001, storedTotalBytes: 0 })).toBe("file_too_large");
    expect(publicationFileUploadRefusal({ ...base, byteSize: 500_000_000, storedTotalBytes: 0 })).toBeNull();
    expect(publicationFileUploadRefusal({ ...base, byteSize: 2, storedTotalBytes: totalMaxBytes - 1 })).toBe("storage_full");
    expect(publicationFileUploadRefusal({ ...base, byteSize: 1, storedTotalBytes: totalMaxBytes - 1 })).toBeNull();
  });

  it("let the same bytes in again when they are kept already: a duplicate adds nothing", () => {
    expect(publicationFileUploadRefusal({
      fileMaxBytes, totalMaxBytes, alreadyStored: true, byteSize: 100, storedTotalBytes: totalMaxBytes,
    })).toBeNull();
  });
});
