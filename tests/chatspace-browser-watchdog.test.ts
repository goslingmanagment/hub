import { describe, expect, it } from "vitest";

import {
  decodeMozLz4,
  isOnlyMonsterPanelUrl,
  isStuckOnOnlyMonsterPanel,
  sessionTabUrls,
} from "../apps/chatspace-browser/watchdog/session.mjs";

const MAGIC = Buffer.from("mozLz40\0", "ascii");

function packMozLz4(uncompressedSize: number, block: Uint8Array): Buffer {
  const header = Buffer.alloc(12);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(uncompressedSize, 8);
  return Buffer.concat([header, Buffer.from(block)]);
}

function encodeLiteralOnlyMozLz4(payload: Buffer): Buffer {
  const chunks: number[] = [];
  if (payload.length < 15) {
    chunks.push(payload.length << 4);
  } else {
    chunks.push(15 << 4);
    let rem = payload.length - 15;
    while (rem >= 255) {
      chunks.push(255);
      rem -= 255;
    }
    chunks.push(rem);
  }
  return packMozLz4(payload.length, Buffer.concat([Buffer.from(chunks), payload]));
}

describe("chatspace-browser watchdog session reader", () => {
  it("decodes literal-only mozLz40 payloads of short, medium, and >270-byte lengths", () => {
    for (const text of ["", "{}", JSON.stringify({ windows: [{ tabs: [{ index: 1, entries: [{ url: "https://onlymonster.ai/panel/creators" }] }] }] }), "a".repeat(600)]) {
      const expected = Buffer.from(text, "utf8");
      const encoded = encodeLiteralOnlyMozLz4(expected);
      const decoded = decodeMozLz4(encoded);
      expect(decoded?.toString("utf8")).toBe(text);
    }
  });

  it("decodes LZ4 matches including overlapping RLE copies and extended match lengths", () => {
    // Literal "ab" (len 2), match offset 2 len 6 -> "abababab"
    const rle = packMozLz4(8, new Uint8Array([
      (2 << 4) | (6 - 4),
      0x61, 0x62,
      2, 0,
    ]));
    expect(decodeMozLz4(rle)?.toString("utf8")).toBe("abababab");

    // Literal "x" (len 1), match offset 1 len 25 (4 + 15 + 6) -> "x" * 26
    const longMatch = packMozLz4(26, new Uint8Array([
      (1 << 4) | 15,
      0x78,
      1, 0,
      6,
    ]));
    expect(decodeMozLz4(longMatch)?.toString("utf8")).toBe("x".repeat(26));
  });

  it("rejects corrupt, truncated, or oversized mozLz40 buffers without throwing", () => {
    expect(decodeMozLz4(Buffer.from("not-lz4"))).toBeNull();
    expect(decodeMozLz4(Buffer.concat([Buffer.from("badMagic"), Buffer.alloc(4)]))).toBeNull();
    // Uncompressed size exceeds maxOutputBytes
    expect(decodeMozLz4(packMozLz4(1024, new Uint8Array()), 64)).toBeNull();
    // Offset = 0
    expect(decodeMozLz4(packMozLz4(5, new Uint8Array([(1 << 4) | 0, 0x41, 0, 0])))).toBeNull();
    // Offset past current output cursor
    expect(decodeMozLz4(packMozLz4(5, new Uint8Array([(1 << 4) | 0, 0x41, 5, 0])))).toBeNull();
    // Truncated extended literal length
    expect(decodeMozLz4(packMozLz4(300, new Uint8Array([15 << 4, 255])))).toBeNull();
    // Declared uncompressed size does not match decoded length
    expect(decodeMozLz4(packMozLz4(10, new Uint8Array([2 << 4, 0x61, 0x62])))).toBeNull();
  });

  it("extracts the active entry URL (1-based index) of each open tab", () => {
    const urls = sessionTabUrls({
      windows: [
        {
          tabs: [
            {
              index: 5,
              entries: [
                { url: "https://chat.onlymonster.ai/" },
                { url: "https://chat.onlymonster.ai/sign-in" },
                { url: "https://onlymonster.ai/auth/signin?redirect_url=https%3A%2F%2Fonlymonster.ai%2Fpanel#/?redirect_url=https%3A%2F%2Fchat.onlymonster.ai%2Fsign-in" },
                { url: "https://onlymonster.ai/auth/signin#/factor-one" },
                { url: "https://onlymonster.ai/panel/creators" },
              ],
            },
            {
              entries: [{ url: "moz-extension://1234/options.html#account" }],
            },
          ],
        },
      ],
    });
    expect(urls).toEqual([
      "https://onlymonster.ai/panel/creators",
      "moz-extension://1234/options.html#account",
    ]);
    expect(sessionTabUrls(null)).toBeNull();
    expect(sessionTabUrls({})).toBeNull();
  });
});

describe("chatspace-browser OnlyMonster panel trap detection", () => {
  it("matches OnlyMonster's logged-in panel URLs and rejects auth/redirect bounces", () => {
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/panel/creators")).toBe(true);
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/panel")).toBe(true);
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/panel/")).toBe(true);
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/panel/analytics?tab=sales")).toBe(true);

    // Transient bounce from chat.onlymonster.ai/sign-in -> onlymonster.ai/panel#/?sign_in_fallback_redirect_url=...
    expect(
      isOnlyMonsterPanelUrl(
        "https://onlymonster.ai/panel#/?sign_in_fallback_redirect_url=https%3A%2F%2Fchat.onlymonster.ai%2F&redirect_url=https%3A%2F%2Fchat.onlymonster.ai%2Fsign-in",
      ),
    ).toBe(false);
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/auth/signin?redirect_url=https%3A%2F%2Fonlymonster.ai%2Fpanel")).toBe(false);
    expect(isOnlyMonsterPanelUrl("https://chat.onlymonster.ai/")).toBe(false);
    expect(isOnlyMonsterPanelUrl("https://onlymonster.ai/")).toBe(false);
  });

  it("flags the post-login panel landing when no ChatSpace, auth, or extension tab is open", () => {
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators"],
        title: "Accounts | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(true);
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel"],
        title: "Аккаунты | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(true);
  });

  it("does not trigger during sign-in, when ChatSpace or ChatGoose settings are open, or when the live title disagrees", () => {
    // Still on sign-in / 2FA
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/auth/signin?redirect_url=https%3A%2F%2Fonlymonster.ai%2Fpanel#/factor-one"],
        title: "Sign In | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(false);
    // Live ChatSpace tab already exists alongside the panel
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators", "https://chat.onlymonster.ai/"],
        title: "Accounts | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(false);
    // ChatGoose sign-in tab open
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators", "moz-extension://abcd/options.html#account"],
        title: "Accounts | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(false);
    // Stale recovery.jsonlz4 while X11 window already shows ChatSpace or Sign In
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators"],
        title: "Accounts Overview | ChatSpace — Mozilla Firefox",
      }),
    ).toBe(false);
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators"],
        title: "Sign In | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(false);
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators"],
        title: "Вход | OnlyMonster — Mozilla Firefox",
      }),
    ).toBe(false);
    expect(
      isStuckOnOnlyMonsterPanel({
        tabUrls: ["https://onlymonster.ai/panel/creators"],
        title: null,
      }),
    ).toBe(false);
  });
});
