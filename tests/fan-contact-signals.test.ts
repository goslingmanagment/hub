import { describe, expect, it } from "vitest";
import type { ContactFragment, ContactRecord } from "@agency_hub_core/db";
import type { ContactReading, ContactWork } from "@agency_hub_core/shared";
import { contactForViewer, contactSignals, type ContactInput } from "../apps/runtime/src/services/fan-contact-signals.ts";
import { bySection, contactRow, roster } from "../apps/workboard/src/screens/fans/pulse/contact/model.ts";
import type { Order } from "../apps/workboard/src/screens/fans/pulse/contact/data.ts";
import type { PulseBoard, Row } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { writeBookmarks } from "../apps/workboard/src/screens/fans/pulse/bookmarks.ts";

const asOf = "2026-02-13T21:15:00Z";
const now = Date.parse(asOf);
const line = (ref: string, hours: number, side: ContactFragment[2], text: string, media = 0, reply: string | null = null): ContactFragment =>
  [ref, now - hours * 3_600_000, side, side === "us" ? "team" : null, text, media, reply];
const read = (fragments: ContactFragment[], more: Partial<ContactInput> = {}, work: ContactWork = {}): ContactReading => ({
  ...contactSignals({ fragments, events: [], complete: true, task: { lastTask: null }, custom: false, ...more }, now), work,
});
const board = { asOf, page: { pageLabel: "test" } } as PulseBoard;
const row = (member = 1, priority = 1) => ({
  member, ref: String(member), version: "v" + member, account: "seen", hasChat: true, metrics: { regular: false },
  lane: "personal", reason: "topic", shift: true, reconnect: true, dispatch: "none", lastIn: "2026-02-05T00:00:00Z",
  lastOut: null, nextCheck: null, priority,
}) as Row;
const order: Order = { due: "2026-02-20", next: null, code: "K1", state: "open", version: 1 };

describe("the two parallel views of a chat", () => {
  it("keeps a question before a captionless attachment, ignores later broadcasts, and keeps personal and team dates distinct", () => {
    const exchange = [line("a", 39, "us", "How is the new puppy?"), line("b", 38, "fan", "Which photo?"),
      line("c", 37, "fan", "", 2), line("d", 14, "mass", "News?"), line("e", 13, "auto", "Hello")];
    const work = { remind: { revision: 1, day: "2026-02-22" } };
    const r = read(exchange, {}, work);
    const p = contactRow(board, { ...row(), teamDate: { revision: 1, schedule: { purpose: "topic", day: "2026-02-25" } } }, r, []);
    expect(r.fan).toMatchObject({ last: "c", count: 2, question: "b", questions: 1, attachment: "c", media: 2 });
    expect(p).toMatchObject({ question: true, attached: true, flags: { today: true, incoming: true, pauses: true, care: false },
      other: { ref: "e" }, us: { ref: "a" } });
    expect(read(exchange.slice(0, 3)).signature).toBe(r.signature);
    expect(read([...exchange, line("f", 1, "us", "The first one.")]).signature).not.toBe(r.signature);
  });

  it("retains the evidence behind a short reply without claiming that it answered the question", () => {
    const r = read([line("a", 60, "us", "How was your day?"), line("b", 59, "fan", "Fine"),
      line("c", 2, "task", "Check this out")], { instructions: { condition: null, goal: null, why: "Только если сам попросит ссылку", scenario: {} } });
    expect(r).toMatchObject({ asked: { ref: "a", reply: "b", match: "unclear" }, latest: "fan", other: "c", taskRule: "on_request" });
    expect(contactRow(board, row(), r, [])).toMatchObject({ main: "incoming", held: false, following: true });
    expect(JSON.stringify(r)).not.toContain("попросит");
  });

  it("separates direct replies, repeated approaches and an earlier topic even in an old conversation", () => {
    const r = read([line("a", 120, "fan", "I'm in London for work"), line("b", 99, "us", "Have a great day", 0, "a"),
      line("c", 68, "us", "How was the trip?"), line("d", 67, "us", "I was thinking of you"), line("e", 36, "us", "Back yet?")]);
    expect(r).toMatchObject({ attempts: 2, questions: 2, topic: { ref: "a" }, earlier: [{ ref: "c" }] });
    expect(contactRow(board, row(), r, []).flags).toMatchObject({ care: false, written: true });
    const old = read([line("f", 3000, "fan", "I play the piano"), line("g", 2600, "us", "Hello"), line("h", 2400, "us", "Hey")]);
    expect(contactRow(board, row(), old, []).flags).toMatchObject({ old: true, care: false, today: false });
    expect(old.attempts).toBe(2);
  });

  it("distinguishes a human boundary, an apparent request for distance, sleep, and a private detail", () => {
    const p = (text: string) => contactRow(board, row(), read([line("a", 200, "fan", text)]), []);
    expect(p("I'm going to sleep, I'll message you when I wake up").disputed).toBe(false);
    expect(p("I'll message you myself if I need anything")).toMatchObject({ disputed: true, limit: null, flags: { check: true, care: false } });
    expect(p("Money is tight at the moment")).toMatchObject({ held: false, nuance: { kind: "budget" } });
    const bounded = read([line("a", 1, "fan", "Did you check?")], {}, { boundary: { condition: "stop", revision: 2, by: null, at: asOf } });
    expect(contactRow(board, row(), bounded, [order]).flags).toMatchObject({ care: false, incoming: true, pauses: true, promises: true });
  });

  it("keeps the team's tentative weekend anchored to the speaker's Moscow day and checks the order independently", () => {
    const r = read([line("a", 23, "us", "I'll try to have it ready this weekend")], { custom: true });
    expect(r.promise).toMatchObject({ kind: "try", day: "2026-02-14", through: "2026-02-15" });
    expect(contactRow(board, row(), r, [order]).conflict).toBe(true);
    expect(contactRow(board, row(), r, [{ ...order, due: "2026-02-15" }]).conflict).toBe(false);
    const other = read([line("b", 25, "fan", "Please message me tomorrow")]);
    expect(other.request?.day).toBe("2026-02-13");
  });

  it("uses a reply to a quote as private context only with nearby evidence", () => {
    const reply = line("b", 50, "fan", "Sorry, that’s too much.");
    const quote = line("a", 50.25, "us", "The price is in the post");
    const p = contactRow(board, row(), read([quote, reply]), []);
    expect(p).toMatchObject({ held: false, nuance: { kind: "budget", line: { ref: "b" }, context: "a" } });
    expect(read([reply]).nuances).toEqual([]);
    expect(read([quote, line("c", 50.1, "us", "Was the walk too long?"), reply]).nuances).toEqual([]);
    expect(read([line("a", 53, "us", quote[4]), reply]).nuances).toEqual([]);
    expect(read([line("d", 3, "fan", "I'm on a tight budget this week")]).nuances[0]?.kind).toBe("budget");
  });

  it("keeps a team dismissal distinct from the fan's wishes, incoming messages and open work", () => {
    const exchange = [line("a", 220, "fan", "I am learning to play the piano")];
    const dismissed = { at: now - 1000, by: "team" };
    const r = read(exchange, { dismissed });
    expect(contactRow(board, row(), r, [])).toMatchObject({ held: false, flags: { care: false, pauses: true } });
    expect(r.dismissed?.by).toBe("team");
    const active = read([...exchange, line("b", 0, "fan", "Any news?")], { dismissed });
    expect(contactRow(board, row(), active, [order]).flags).toMatchObject({ incoming: true, promises: true, pauses: true, care: false });
    const restored = read(exchange, { dismissed: null });
    expect(restored.signature).not.toBe(r.signature);
    expect(contactRow(board, row(), restored, []).flags).toMatchObject({ care: true, pauses: false });
  });

  it("links a refusal to a specific request and distinguishes service issues from ordinary disappointment", () => {
    const a = line("a", 2, "fan", "Would you share your phone number?");
    const b = line("b", 1.5, "us", "No.");
    expect(read([a, line("t", 1.9, "us", "Thanks"), b]).nuances).toContainEqual({ kind: "consent", ref: "a", context: "b" });
    expect(read([a, line("t", 1.9, "fan", "Did you finish your book?"), b]).nuances).toEqual([]);
    for (const text of ["I'm disappointed by the weather", "My customer asked for a refund", "I've never been disappointed by you"]) {
      expect(read([line("a", 3, "fan", text)]).nuances, text).toEqual([]);
    }
    expect(read([line("a", 2, "fan", "I want a refund for that order")]).nuances).toEqual([{ ref: "a", kind: "complaint" }]);
  });

  it("requires a commitment and keeps unrelated dates out of the comparison", () => {
    for (const text of ["Hope you feel better by tomorrow", "Are you ready for Christmas?",
      "I'm getting ready for class before Christmas break", "I'll send it if you buy the set", "I hope your flight goes by fast",
      "Maybe I'll finish it tomorrow", "We’ll finish this later", "I'm trying to get ready this weekend"]) {
      const r = read([line("a", 2, "us", text)], { custom: true });
      expect([r.promise, r.dates], text).toEqual([undefined, undefined]);
    }
    const note = read([line("a", 2, "us", "I'll check with the team tomorrow.")], { custom: true });
    expect(note.promise?.day).toBe("2026-02-14");
    expect(contactRow(board, row(), note, [order]).conflict).toBe(false);
    const mixed = read([line("a", 2, "us", "I work tomorrow. I will film the video soon.")], { custom: true });
    expect(mixed.promise?.kind).toBe("commitment");
    expect(mixed.dates).toBeUndefined();
  });

  it("retains an open delivery, respects a correction and retires older evidence after delivery", () => {
    const a = line("a", 2, "us", "Your video will be ready this weekend.");
    const b = line("b", 1, "fan", "Can I get my video by Friday?");
    const active = read([a, b], { custom: true });
    expect(active.dates?.map((d) => d.kind)).toEqual(["request", "date"]);
    expect(contactRow(board, row(), active, [order]).conflict).toBe(true);
    expect(contactRow(board, row(), active, [order, { ...order, due: "2026-02-14" }]).conflict).toBe(false);
    const corrected = { ...active, work: { promise: { revision: 1, by: null, at: asOf, line: active.lines[0]! } } };
    expect(contactRow(board, row(), corrected, [order])).toMatchObject({ conflict: false, dates: [{ ref: "b" }] });
    const done = read([a, b], { completedAt: now });
    expect(done.promise).toBeUndefined();
    expect(contactRow(board, row(), done, []).flags.promises).toBe(false);
    const next = read([a, b, line("c", 0.1, "us", "I'll try my best to send it tomorrow")],
      { custom: true, completedAt: now - 1_800_000 });
    expect(next.dates).toMatchObject([{ ref: "c", kind: "try" }]);
  });

  it("keeps funding out of personal topics and requires an actual, uncancelled request for the date", () => {
    const topic = read([line("a", 9, "fan", "I was in London with my friends"), line("b", 4, "fan", "I donated to your trip to the mountains")]);
    expect(topic.topic?.ref).toBe("a");
    expect(topic.related).toBeUndefined();
    for (const text of ["I could barely walk", "I like your mountains", "I can make it work for you", "I wish you a happy holiday"]) {
      expect(read([line("a", 9, "fan", text)]).topic).toBeUndefined();
    }
    expect(read([line("a", 4, "fan", "I contributed to your trip to the mountains")]).topic).toBeUndefined();
    const two = read([line("a", 4, "fan", "Text me anytime. I have an exam tomorrow")]);
    expect(two.request).toBeUndefined();
    expect(two.event?.day).toBe("2026-02-14");
    expect(read([line("a", 4, "fan", "Remind me tomorrow"), line("b", 3, "fan", "Actually, never mind")]).request).toBeUndefined();
    expect(read([line("a", 80, "fan", "Remind me tomorrow"), line("b", 3, "us", "How was your day?")]).request).toBeUndefined();
  });

  it("does not reveal a different page or another login's bookmarks, and retires a hand after an actual team reply", () => {
    const r = read([line("a", 2, "fan", "Hi")]);
    const entry = { member: 1, by: "private", revision: 1, page: 2, label: "hidden", at: asOf, author: 43 };
    const rows: ContactRecord[] = [
      { ...entry, slot: "holder", name: "private", holder: 43, active: true },
      { ...entry, slot: "boundary", condition: "stop", memo: "private" },
      { ...entry, slot: "remind", page: 1, day: "2026-02-21" },
      { ...entry, slot: "seen", page: 1, basis: "private" },
    ];
    const viewer = { userId: 31, chatPages: new Set([1]) };
    const shown = contactForViewer(r, rows, [2], 1, viewer);
    expect(shown.work).toEqual({ restricted: true, holder: { hidden: true, revision: 1, active: true } });
    expect(shown.beside).toBe(true);
    const after = read([line("b", 0, "us", "Hi")]);
    const hand = { ...rows[0]!, page: 1, at: new Date(now - 1000).toISOString() };
    expect(contactForViewer(after, [hand], [], 1, viewer).work.holder?.active).toBe(false);
    expect(contactForViewer(r, [hand], [], 1, viewer).work.holder?.active).toBe(true);
  });

  it("compares the two full queues with original page ranks, bookmarks and independent sort orders", () => {
    const rows = [row(1, 50), row(2, 20), row(3, 10), { ...row(4), shift: false }];
    const readings = new Map(rows.map(({ member }) => [member, read([line("a", member * 200, "fan", "I play the piano")])]));
    const slice = { board: { ...board, rows }, readings, orders: new Map() };
    writeBookmarks(57, "test", rows, new Map([["v2", "seen"]]));
    const { people, ranks } = roster([slice], 57, "shift");
    expect(ranks.get("test.1")).toEqual({ before: 1, after: 4 });
    expect(ranks.get("test.2")).toEqual({ after: 3 });
    expect(ranks.get("test.3")).toEqual({ before: 2, after: 2 });
    expect(ranks.get("test.4")).toEqual({ after: 1 });
    expect(people.sort(bySection("care")).map((p) => p.row.member)).toEqual([4, 3, 2, 1]);
    expect(roster([slice], 58, "shift").ranks.get("test.2")?.before).toBe(2);
  });
});
