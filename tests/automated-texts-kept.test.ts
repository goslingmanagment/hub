import type { Database, PageStretch } from "@agency_hub_core/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readAutomatedSentTexts } from "../apps/runtime/src/services/automated-texts.ts";

// The automated messages' texts a day's sales are computed by, kept by the process: a page's text unknown for a while is a
// sale with no author, and money that waits.

const archive = vi.hoisted(() => ({ templates: ["Thank you for following"], texts: new Map<string, string[]>(), read: [] as string[], long: 0 }));
const nameOf = ({ pageId, from }: PageStretch) => `${pageId} ${from.toISOString().slice(0, 10)}`;
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<object>(),
  listAllAutomatedTexts: async () => archive.templates,
  countArchivedMessages: async (_db: Database, stretches: PageStretch[]) => stretches.map((one) => archive.texts.get(nameOf(one))?.length ?? 0),
  listAutomatedTextCandidatesOf: async (_db: Database, { stretches }: { stretches: PageStretch[] }) => stretches.map((one) => {
    archive.read.push(nameOf(one));
    return [...archive.texts.get(nameOf(one)) ?? []];
  }),
  listAutomatedTextCandidates: async () => {
    archive.long += 1;
    return [];
  },
}));

const NOW = new Date("2026-12-22T15:00:00Z");
/** Each asks on a connection of its own, as every day's refresh does. */
const texts = (page: number, from: string, to: string) => readAutomatedSentTexts({} as Database, { from: new Date(from), to: new Date(to), pages: [page] });
const readSince = () => archive.read.splice(0);
let page = 0;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  page += 1;
  archive.templates = ["Thank you for following"];
  archive.texts.clear();
  archive.read = [];
});
afterEach(() => {
  vi.useRealTimers();
});

it("reads today's texts anew every minute, a past day's when the archive has other messages of it", async () => {
  archive.texts.set(`${page} 2026-12-20`, ["thank you for following!"]);
  const ask = () => texts(page, "2026-12-20T09:00:00Z", "2026-12-22T15:00:00Z");
  expect(await ask()).toEqual(["thank you for following!"]);
  expect(readSince()).toEqual([`${page} 2026-12-20`, `${page} 2026-12-21`, `${page} 2026-12-22`]);
  // Another window over the same days, another connection: what is kept.
  expect(await texts(page, "2026-12-21T21:00:00Z", "2026-12-22T14:00:00Z")).toEqual([]);
  expect(readSince()).toEqual([]);

  archive.texts.set(`${page} 2026-12-22`, ["Thank you for following, dear"]);
  vi.setSystemTime(NOW.getTime() + 61_000);
  expect((await ask()).sort()).toEqual(["Thank you for following, dear", "thank you for following!"]);
  expect(readSince()).toEqual([`${page} 2026-12-22`]);

  // Days late, a page's history is walked: the past day is read again at once.
  archive.texts.set(`${page} 2026-12-21`, ["Thank you for following. Hi", "a word to somebody"]);
  expect(await ask()).toContain("Thank you for following. Hi");
  expect(readSince()).toEqual([`${page} 2026-12-21`]);
  vi.setSystemTime(NOW.getTime() + 6 * 3_600_000 + 61_000);
  await ask();
  expect(readSince()).toHaveLength(3);
});

it("reads everything anew by other templates, and a long window as one", async () => {
  archive.texts.set(`${page} 2026-12-20`, ["thank you for following!", "welcome to my page"]);
  const ask = () => texts(page, "2026-12-20T09:00:00Z", "2026-12-20T15:00:00Z");
  expect(await ask()).toEqual(["thank you for following!"]);
  archive.templates = ["Welcome to my page"];
  expect(await ask()).toEqual(["welcome to my page"]);
  expect(archive.long).toBe(0);
  await texts(page, "2026-08-20T09:00:00Z", "2026-12-20T15:00:00Z");
  expect(archive.long).toBe(1);
});
