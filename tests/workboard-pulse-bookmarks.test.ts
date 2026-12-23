import { afterEach, expect, it, vi } from "vitest";

import { readBookmarks, writeBookmarks } from "../apps/workboard/src/screens/fans/pulse/bookmarks.ts";
import type { Row } from "../apps/workboard/src/screens/fans/pulse/model.ts";

const row = (version: string) => ({ version }) as unknown as Row;

afterEach(() => vi.unstubAllGlobals());

it("keeps a reading position in memory alone, per viewer and page, and drops it when the row changed", () => {
  const touched = vi.fn();
  const storage = new Proxy({}, { get: touched, set: touched });
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("localStorage", storage);
  const rows = [row("a1"), row("b1")];
  expect(writeBookmarks(1, "page", rows, new Map([["a1", "seen"], ["b1", "later"], ["gone", "seen"]])))
    .toEqual(new Map([["a1", "seen"], ["b1", "later"]]));
  expect(readBookmarks(1, "page", rows)).toEqual(new Map([["a1", "seen"], ["b1", "later"]]));
  expect(readBookmarks(1, "page", [row("a2"), row("b1")])).toEqual(new Map([["b1", "later"]]));
  expect(readBookmarks(2, "page", rows).size).toBe(0);
  expect(readBookmarks(1, "other", rows).size).toBe(0);
  expect(touched).not.toHaveBeenCalled();
});

it("leaves the marks of the people outside the part of the queue on screen", () => {
  const all = [row("p1"), row("p2"), row("p3")];
  writeBookmarks(3, "page", all, new Map([["p1", "seen"], ["p3", "later"]]));
  writeBookmarks(3, "page", all.slice(0, 2), new Map([["p2", "seen"]]), false);
  expect(readBookmarks(3, "page", all)).toEqual(new Map([["p2", "seen"], ["p3", "later"]]));
});
