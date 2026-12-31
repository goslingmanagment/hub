import { describe, expect, it } from "vitest";
import type { ContactFragment, ContactRecord } from "@agency_hub_core/db";
import type { ContactReading, ContactWork } from "@agency_hub_core/shared";
import { contactForViewer, contactSignals, type ContactInput, type ContactPeer } from "../apps/runtime/src/services/fan-contact-signals.ts";
import { bySection, contactRow, roster } from "../apps/workboard/src/screens/fans/pulse/contact/model.ts";
import type { Order } from "../apps/workboard/src/screens/fans/pulse/contact/data.ts";
import type { PulseBoard, Row } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { writeBookmarks } from "../apps/workboard/src/screens/fans/pulse/bookmarks.ts";

const asOf = "2026-02-13T21:15:00Z";
const now = Date.parse(asOf);
const line = (ref: string, hours: number, side: ContactFragment[2], text: string, media = 0, reply: string | null = null): ContactFragment =>
  [ref, now - hours * 3_600_000, side, side === "us" ? "team" : null, text, media, reply];
const read = (fragments: ContactFragment[], more: Partial<ContactInput> = {}, work: ContactWork = {}): ContactReading => ({
  ...contactSignals({ fragments, events: [], complete: true, task: { lastTask: null }, custom: false, ...more }, now).signal, work,
});
const board = { asOf, page: { pageLabel: "test" } } as PulseBoard;
const row = (member = 1, priority = 1) => ({
  member, ref: String(member), version: "v" + member, account: "seen", hasChat: true, metrics: { regular: false },
  lane: "personal", reason: "topic", shift: true, reconnect: true, dispatch: "none", lastIn: "2026-02-05T00:00:00Z",
  lastOut: null, nextCheck: null, priority,
}) as Row;
const order: Order = { due: "2026-02-20", next: null, code: "K1", state: "open", version: 1 };

describe("the two parallel views of a chat", () => {
  it("brings up the newest question of a returning fan even when there is a later gif and an older question in the same run", () => {
    const r = read([line("q", 74, "us", "How is the new job?"), line("a", 26, "fan", "Still here?"),
      line("b", 2, "fan", "Hello again"), line("c", 1.8, "fan", "Did you get my note?"),
      line("d", 1.5, "fan", "https://example.test/gif?key=value", 1)]);
    expect(r.asked).toMatchObject({ match: "unclear" });
    expect(r.asked?.reply).toBeUndefined();
    expect(r.fan).toMatchObject({ firstQuestion: "a", question: "c", questions: 2, words: "c", last: "d", resumed: { times: 2 } });
    expect(contactRow(board, row(), r, [])).toMatchObject({ question: true, greeting: true, repeated: true, flags: { incoming: true, care: false } });
    expect(read([line("q", 82, "us", "How are you?"), line("r", 1, "fan", "Fine", 0, "q")]).asked)
      .toMatchObject({ match: "direct", reply: "r" });
  });

  it("counts two-sided returns independently of mailings, direct quotes and time spent waiting on a reply", () => {
    const history = [line("a", 160, "fan", "Good morning"), line("b", 159, "us", "How are you?"),
      line("c", 120, "fan", "All good"), line("d", 119, "us", "Glad to hear it"),
      line("e", 70, "fan", "Hi again"), line("f", 69, "us", "Hi there"),
      line("g", 5, "fan", "True", 0, "b"), line("h", 4, "us", "Agreed")];
    expect(read(history).exchanges).toMatchObject({ returns: 2, afterQuestion: 1, example: { ref: "e", reply: "f" } });
    expect(read(history, { events: [[now - 75 * 3_600_000, "bulk", null, false, false, false, false, false, false, null, null]] }).exchanges)
      .toMatchObject({ returns: 1, afterQuestion: 1, example: { ref: "c", reply: "d" } });
    const task = line("i", 1, "task", "Hello again");
    const r = read([...history, task], { assignment: { at: task[1], ref: task[0] } });
    expect(r).toMatchObject({ latest: "us", us: { last: "h" }, task: { ref: "i" } });
    expect(read(history, { assignment: { at: task[1], ref: null } }).task).toEqual({ at: new Date(task[1]).toISOString() });
  });

  it("recognizes a new greeting after an answer but keeps a delayed review with its request", () => {
    const r = read([line("a", 96, "us", "How was your day?"), line("b", 95, "fan", "Good"), line("c", 83, "fan", "Hey again")]);
    expect(r.asked?.reply).toBe("b");
    expect(r.fan).toMatchObject({ greeting: "c" });
    expect(contactRow(board, row(), r, [])).toMatchObject({ greeting: true, flags: { incoming: true, care: false } });
    const reply = read([line("a", 96, "us", "Waiting for your feedback when you're ready"), line("b", 83, "fan", "Hey, loved it!")]);
    expect(reply.fan?.greeting).toBeUndefined();
    expect(reply.prompt).toBeUndefined();
  });

  it("preserves a brief follow-up at the end of a long turn and an earlier concern about losing contact", () => {
    const r = read([line("a", 2200, "fan", "After I subscribed you stopped replying"), line("b", 2199, "us", "I'm here"),
      line("c", 2198, "fan", "Have a good day"), line("d", 2182, "fan", "Just a quick hello")]);
    expect(r.nuances).toContainEqual({ kind: "attention", ref: "a", next: "b", response: "c" });
    expect(r.fan?.greeting).toBe("d");
    expect(contactRow(board, row(), r, []).flags).toMatchObject({ old: true, check: true, care: false });
    expect(read([line("a", 20, "fan", "A quick hello", 0, "older")]).fan?.greeting).toBeUndefined();
    expect(read([line("a", 20, "fan", "After I subscribed to another creator, our chat got worse")]).nuances).toEqual([]);
  });

  it("requires a real activity in an ambiguous quoted reply and prefers a concrete interest to a generic one", () => {
    const history = [line("a", 72, "us", "Imagine the possibilities."), line("b", 71, "fan", "I thought about painting those.", 0, "a")];
    expect(read(history).topic).toBeUndefined();
    expect(read([...history, line("c", 40, "fan", "I do have hobbies. I'm actually a big gamer.")]).topic).toMatchObject({ kind: "games", ref: "c" });
    expect(read([line("a", 2400, "fan", "I went to the gym that afternoon")]).topic).toBeUndefined();
    expect(read([line("a", 2400, "fan", "I love hiking with friends")]).topic?.kind).toBe("sport");
  });

  it("distinguishes unanswered requests without question marks, service arrangements, and pressure from the team", () => {
    const r = read([line("a", 97, "fan", "I'm learning to play the piano"), line("b", 96, "us", "Waiting for your feedback when you're ready")]);
    expect(r.prompt).toEqual({ ref: "b", kind: "feedback" });
    expect(contactRow(board, row(), r, []).flags).toMatchObject({ care: false, written: true });
    expect(read([line("a", 26, "us", "Tell me more")]).questions).toBe(1);
    expect(read([line("a", 26, "us", "Oh tell me more")]).prompt?.kind).toBe("request");
    expect(read([line("a", 26, "us", "I'm listening to music")]).prompt).toBeUndefined();
    expect(read([line("a", 25, "fan", "Let's start"), line("b", 24.9, "us", "We can start")]).nuances)
      .toContainEqual({ kind: "start", ref: "a", next: "b" });
    for (const text of ["If you want to talk to me, tip me", "My time isn't free"]) {
      expect(read([line("a", 5, "us", text)]).nuances, text).toContainEqual({ kind: "tone", ref: "a" });
    }
  });

  it("keeps a single expired check-in available for a known fan, while protecting a pending personal question and repeated attempts", () => {
    const history = [line("a", 340, "fan", "You can always message me first"), line("b", 221, "fan", "Back from work")];
    const atHome = line("c", 220, "us", "Are you still around tonight?");
    const flags = (...tail: ContactFragment[]) => contactRow(board, row(), read([...history, ...tail]), []).flags;
    expect(flags(atHome, line("m", 48, "mass", "Update", 2))).toMatchObject({ care: true, written: true });
    expect(flags(atHome, line("m", 1, "mass", "Update", 2)).care).toBe(false);
    expect(flags(atHome, line("f", 190, "us", "Just checking in")).care).toBe(false);
    expect(flags(line("c", 220, "us", "How was your exam?")).care).toBe(false);
    expect(flags(atHome, line("f", 210, "fan", "Please give me some space")).care).toBe(false);
  });

  it("keeps a question sent as a task visible without moving the personal clock or counting a fundraiser as a question", () => {
    const exchange = [line("a", 220, "fan", "I play the piano"), line("b", 219, "us", "Nice!")];
    const task = line("c", 1, "task", "Did your concert go well?");
    const more = { assignment: { ref: task[0], at: task[1] } };
    const withTask = read([...exchange, task], more);
    expect(withTask).toMatchObject({ questions: 0, latest: "us", us: { last: "b" }, task: { ref: "c", question: true } });
    expect(contactRow(board, row(), withTask, [])).toMatchObject({
      since: exchange[1]![1], taskQuestion: { ref: "c" }, flags: { written: true, care: true },
    });
    expect(read([...exchange, line("c", 1, "fundraiser", task[4])], more).task?.question).toBeUndefined();
    const answered = read([...exchange, task, line("d", 0.4, "fan", "It did!")], more);
    expect(contactRow(board, row(), answered, []).taskQuestion).toBeUndefined();
  });

  it("keeps a preference from older history with its source and follows later changes, including an agreed break", () => {
    const lookback = [line("a", 5000, "fan", "Please message me from time to time")];
    const exchange = [line("b", 244, "fan", "Hello again"), line("c", 243, "us", "Hello")];
    const r = read(exchange, { lookback });
    expect(r.welcome?.ref).toBe("a");
    expect(r.lines[0]?.ref).toBe("a");
    const newer = read([...exchange, line("d", 101, "fan", "I'm taking a break from this site"),
      line("e", 100, "us", "I'll be here"), line("f", 99, "fan", "https://example.test/sticker")], { lookback });
    expect(newer.distance).toMatchObject({ kind: "break", ref: "d", next: "e" });
    expect(newer.welcome).toBeUndefined();
    expect(contactRow(board, row(), newer, []).flags).toMatchObject({ care: false, incoming: true, pauses: true });
    expect(read([...exchange, line("d", 10, "fan", "I want to watch less adult content")]).distance).toBeUndefined();
    const words = "I just can't stop messaging you.";
    expect(read([line("a", 9, "fan", words)]).distance).toBeUndefined();
    expect(read([line("a", 9, "fan", words + " Please leave me alone.")]).distance).toMatchObject({ kind: "stop", ref: "a" });
  });

  it("keeps sensitive or borrowed facts out of personal topics, preserves a real topic and links the team's later question", () => {
    for (const text of ["I love your new bike", "I like gym outfits", "My job is done because I lost my job", "My pet project is a test",
      "I'm a fan of your music", "I had a CAT scan", "I lost my dog last week", "Мой сосед работает в кафе", "Я не люблю играть в шахматы"]) {
      expect(read([line("a", 7, "fan", text)]).topic, text).toBeUndefined();
    }
    const r = read([line("a", 96, "fan", "Hello! I play the violin."), line("b", 95, "us", "How long have you played the violin?"),
      line("c", 93, "fan", "A decade"), line("d", 89, "fan", "My phone died")]);
    expect(r.nuances).toEqual([]);
    expect(r.topic).toMatchObject({ kind: "music", ref: "a", part: [7, 25], discussed: "b", response: "c" });
    expect(read([line("a", 8, "fan", "My dog passed away"), line("b", 7, "fan", "My dog loved walks")]).topic).toBeUndefined();
    expect(read([line("a", 8, "fan", "My little dog died yesterday")]).nuances).toContainEqual({ kind: "delicate", ref: "a" });
  });

  it("distinguishes a concrete event and a recurring birthday from a memory, ambiguous date or change of plans", () => {
    const date = (text: string) => read([line("a", 50, "fan", text)]).event?.day;
    expect(date("My birthday is 02/02")).toBeUndefined();
    expect(date("My birthday is 04/04")).toBe("2026-04-04");
    expect(date("My birthday is 03/04")).toBeUndefined();
    expect(date("I lost my grandfather. His birthday was on March 2.")).toBeUndefined();
    expect(date("I might have an exam on March 2")).toBeUndefined();
    expect(date("I am off until March 2 when I go back to work")).toBe("2026-03-02");
    expect(read([line("a", 5, "fan", "I have an exam on March 2"), line("b", 4, "fan", "Change of plans, it was cancelled")]).event).toBeUndefined();
    expect(read([line("a", 5, "us", "I'll try to finish your order around March 2")], { custom: true }).promise)
      .toMatchObject({ kind: "try", timing: "around", day: "2026-03-02" });
  });

  it("separates service and trust concerns from an ordinary conversation and keeps a subsequent exchange visible", () => {
    const r = read([line("a", 80, "fan", "I paid for the order but I never received it"), line("b", 79, "us", "I'll check"),
      line("c", 40, "fan", "Good day"), line("d", 39, "us", "Hi"), line("e", 36, "fan", "Are you a bot?")]);
    expect(r.nuances).toContainEqual(expect.objectContaining({ kind: "missing", ref: "a", next: "b" }));
    expect(contactRow(board, row(), r, [])).toMatchObject({ issue: { kind: "trust" }, flags: { check: true, incoming: true, care: false } });
    expect(read([line("a", 80, "fan", "People act differently when they see you in person")]).nuances).toEqual([]);
    expect(read([line("a", 80, "fan", "Not even for the holidays?")]).nuances).toEqual([]);
    expect(read([line("a", 70, "fan", "Can I take a screenshot of your photo?")]).nuances[0]?.kind).toBe("permission");
    const decision = line("a", 70, "fan", "I need time to decide");
    expect(read([decision, line("b", 69.9, "us", "Take your time")]).nuances[0]).toMatchObject({ kind: "thinking", next: "b" });
    expect(read([decision, line("b", 69.9, "us", "Take your time"), line("c", 12, "fan", "I've decided")]).nuances).toEqual([]);
    expect(read([line("a", 2, "fan", "I paid for nothing")]).nuances[0]?.kind).toBe("complaint");
    expect(read([line("a", 2, "fan", "Too expensive sorry"), line("b", 1.8, "us", "I added a discount")]).nuances)
      .toContainEqual({ kind: "afterBudget", ref: "b", context: "a" });
    const decline = line("a", 2, "us", "I don't do video calls");
    const conditional = line("b", 1.95, "us", "I charge extra for private calls");
    expect(read([decline, conditional, line("c", 1.9, "fan", "So it's possible")]).nuances)
      .toContainEqual({ kind: "conditions", ref: "b", context: "a", next: "c" });
    expect(read([decline, line("b", 1.95, "us", "I charge extra for revisions")]).nuances).toEqual([]);
  });

  it("uses only permitted sibling evidence and keeps a fan's newer message visible even without a second row", () => {
    const r = read([line("a", 95, "fan", "I play the piano"), line("b", 94, "us", "Lovely")]);
    const branch: ContactPeer = { page: 2, pageLabel: "elsewhere", at: asOf, side: "fan", outside: true, attention: true };
    const view = (allowed: number[], sibling = branch) => contactForViewer(r, [], [], 1, { userId: 7, chatPages: new Set(allowed) }, [sibling]);
    const allowed = view([1, 2]);
    expect(contactRow(board, row(), allowed, [])).toMatchObject({ outside: true, flags: { incoming: true, check: true, care: false } });
    expect(contactRow(board, row(), allowed, []).basis).not.toContain(String(now));
    const hidden = view([1]);
    expect(hidden).toMatchObject({ branches: [], beside: true, signature: r.signature });
    expect(hidden).toEqual(view([1], { ...branch, pageLabel: "secret", at: new Date(now - 1000).toISOString() }));
    expect(contactRow(board, row(), hidden, []).flags).toMatchObject({ incoming: false, care: false });
    expect(view([1], { ...branch, at: new Date(now - 100 * 3_600_000).toISOString() }).beside).toBeUndefined();
  });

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
    const stop = line("a", 2, "fan", "I need to stop");
    expect(read([stop, line("b", 1.99, "us", "Keep going")]).nuances).toContainEqual({ kind: "consent", ref: "a", context: "b" });
    expect(read([stop, line("b", 1.99, "us", "Of course")]).nuances).toEqual([]);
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
