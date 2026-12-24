import { describe, expect, it } from "vitest";

import type { FanPulseHistory } from "@agency_hub_core/contracts";
import { pulseHistoryPage, type PulseChatLine } from "@agency_hub_core/db";
import { conversationEnd } from "../apps/workboard/src/screens/fans/pulse/conversationEnd.ts";

// An open conversation: the archive's pages with the socket's lines among them, and its end read again under a reader.

const START = Date.parse("2026-12-24T12:00:00Z");
/** `second` — how long after the start; the platform's id grows with it. `archived` null — the socket alone has it. */
const line = (second: number, archived: number | null, ref = 5000 + second): PulseChatLine => ({
  id: archived === null ? String(ref) : String(archived), ref: String(ref), archived: archived === null ? null : String(archived), at: new Date(START + second * 1000),
  kind: "fan", deleted: false, sender: null, text: "", media: 0, price: null, member: 1, conversation: "33",
});
/** Archived lines a minute apart, the newest first, as `chatLines` gives them: the archive's id is the minute. */
const archive = (from: number, count: number) => Array.from({ length: count }, (_, i) => line((from - i) * 60, from - i));
const socket = (from: number, count: number) => Array.from({ length: count }, (_, i) => line(from * 60 + count - i, null));

describe("a page of the conversation", () => {
  it("is all the socket has when the archive has nothing", () => {
    const page = pulseHistoryPage(socket(1, 90));
    expect([page.rows.length, page.before]).toEqual([90, null]);
    expect(page.rows[0]!.id).toBe("5061");
  });

  it("walks the archive from its top under however many lines of the socket, by the archive's own id", () => {
    const page = pulseHistoryPage([...socket(200, 100), ...archive(200, 71)]);
    expect([page.rows.length, page.before]).toEqual([170, "131"]);
    expect(page.rows[0]!.id).toBe("131");
  });

  it("leaves a line of the socket to the page it stands on", () => {
    const [same, between] = [line(131 * 60, null, 9_000_000), line(130 * 60 + 30, null, 9_000_001)];
    const lines = [...archive(200, 69), same, ...archive(131, 1), between, ...archive(130, 1)];
    const page = pulseHistoryPage(lines);
    expect(page.before).toBe("131");
    expect(page.rows.slice(0, 2).map((one) => one.id)).toEqual(["131", "9000000"]);
    // What the next page is made of: the lines older than the cursor.
    expect(pulseHistoryPage([between, ...archive(130, 1)])).toMatchObject({ before: null, rows: [{ id: "130" }, { id: "9000001" }] });
  });

  it("keeps two lines of one second in the order they were said, on the socket and in the archive that took the later one first", () => {
    const said = (page: { rows: PulseChatLine[] }) => page.rows.map((one) => one.ref);
    expect(said(pulseHistoryPage([line(5, null, 72), line(5, null, 71)]))).toEqual(["71", "72"]);
    expect(said(pulseHistoryPage([line(5, 12, 71), line(5, 11, 72)]))).toEqual(["71", "72"]);
  });
});

describe("the end of an open conversation, read again", () => {
  /** Hub's answers over a chat of so many lines, three to a page. */
  const hub = (count: number) => {
    const asked: (string | null)[] = [];
    const ask = async (before: string | null): Promise<FanPulseHistory> => {
      asked.push(before);
      const until = before === null ? count : Number(before) - 1;
      const ids = Array.from({ length: Math.min(3, until) }, (_, i) => until - Math.min(3, until) + 1 + i);
      return {
        member: 1, asOf: new Date(START).toISOString(), before: until > 3 ? String(ids[0]) : null,
        messages: ids.map((id) => ({ id: String(id), at: new Date(START + id * 1000).toISOString(), kind: "fan", sender: null, text: "", media: 0, priceMills: null })),
      };
    };
    return { ask, asked };
  };
  const read = async (count: number, opened?: FanPulseHistory) => {
    const { ask, asked } = hub(count);
    const page = await conversationEnd(ask, opened);
    return { page, asked, ids: page.messages.map(({ id }) => Number(id)) };
  };

  it("goes down to the line it began at, whatever has come since", async () => {
    const { page: opened, ids } = await read(10);
    expect([ids, opened.before]).toEqual([[8, 9, 10], "8"]);
    expect((await read(10, opened)).asked).toEqual([null]);
    const two = await read(12, opened);
    expect([two.ids, two.page.before]).toEqual([[8, 9, 10, 11, 12], "8"]);
    const three = await read(13, two.page);
    expect([three.ids, three.page.before]).toEqual([[8, 9, 10, 11, 12, 13], "8"]);
    // More than a page has come: the end as Hub gives it, and the pages before it go on from there.
    expect(await read(14, three.page)).toMatchObject({ ids: [12, 13, 14], page: { before: "12" } });
  });

  it("keeps a conversation that was open whole", async () => {
    const { page: opened } = await read(3);
    expect(opened.before).toBeNull();
    expect(await read(5, opened)).toMatchObject({ ids: [1, 2, 3, 4, 5], page: { before: null } });
  });
});
