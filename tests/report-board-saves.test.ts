import { describe, expect, it } from "vitest";

import { inFlight, memoSaver, writeOrder } from "../apps/workboard/src/screens/report/saves.ts";

// The board's saves in their order (saves.ts): a write's answer never replaces a newer board, and a field of «Комментарий
// для следующей смены» never loses what was typed to a failed save or to a read of the board that came meanwhile.

/** A save whose answer the test gives: `answer(true)` — Hub took it. */
function heldSaves() {
  const sent: Array<{ text: string; answer: (ok: boolean) => void }> = [];
  const save = (text: string) => new Promise<boolean>((resolve) => sent.push({ text, answer: resolve }));
  return { sent, save };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("writeOrder", () => {
  it("shows each answer of writes one after another, and reads nothing again", () => {
    const order = writeOrder();
    expect(order.end(order.start())).toEqual({ show: true, reread: false });
    expect(order.end(order.start())).toEqual({ show: true, reread: false });
  });

  it("never lets an older answer replace a newer board, and reads the board when crossed writes end", () => {
    const order = writeOrder();
    const first = order.start();
    const second = order.start();
    // The later write answers first: its board is shown.
    expect(order.end(second)).toEqual({ show: true, reread: false });
    // The earlier one answers after it: not shown; the last of the two ended, so the board is read again.
    expect(order.end(first)).toEqual({ show: false, reread: true });
    // Writes apart again: nothing more to read.
    expect(order.end(order.start())).toEqual({ show: true, reread: false });
  });

  it("reads the board again after crossed writes that answered in order too", () => {
    const order = writeOrder();
    const first = order.start();
    const second = order.start();
    expect(order.end(first)).toEqual({ show: true, reread: false });
    expect(order.end(second)).toEqual({ show: true, reread: true });
  });
});

describe("inFlight", () => {
  // Review R14: Enter closed a sale's comment and its save went out; «Сдать смену» pressed at once signed without it.
  it("lets a press wait for the saves on their way: true once Hub took them all, false while one failed", async () => {
    const saves = inFlight();
    expect(await saves.settled()).toBe(true);
    let answer: (ok: boolean) => void = () => {};
    void saves.track(new Promise<boolean>((resolve) => {
      answer = resolve;
    }));
    let pressed: boolean | null = null;
    void saves.settled().then((ok) => {
      pressed = ok;
    });
    await tick();
    expect(pressed).toBeNull();
    answer(false);
    await tick();
    expect(pressed).toBe(false);
    // Answered, the save is waited for no more; one that throws counts as failed.
    expect(await saves.settled()).toBe(true);
    expect(await saves.track(Promise.reject(new Error("network")))).toBe(false);
    expect(await saves.settled()).toBe(true);
  });
});

describe("memoSaver", () => {
  it("counts a text as saved only once Hub took it: a failed save is sent again by the next flush", async () => {
    const { sent, save } = heldSaves();
    const saver = memoSaver(save, "");
    saver.type("Фан ждёт видео");
    const first = saver.flush();
    await tick();
    sent[0]!.answer(false);
    expect(await first).toBe(false);
    const second = saver.flush();
    await tick();
    expect(sent.map((one) => one.text)).toEqual(["Фан ждёт видео", "Фан ждёт видео"]);
    sent[1]!.answer(true);
    expect(await second).toBe(true);
    // Saved: nothing more to send.
    expect(await saver.flush()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("sends one save at a time, in the order typed", async () => {
    const { sent, save } = heldSaves();
    const saver = memoSaver(save, "");
    saver.type("а");
    const first = saver.flush();
    await tick();
    saver.type("аб");
    const second = saver.flush();
    await tick();
    // The second waits for the first's answer.
    expect(sent.map((one) => one.text)).toEqual(["а"]);
    sent[0]!.answer(true);
    await first;
    await tick();
    expect(sent.map((one) => one.text)).toEqual(["а", "аб"]);
    sent[1]!.answer(true);
    expect(await second).toBe(true);
  });

  it("keeps what is typed when a read of the board brings Hub's older comment", async () => {
    const { sent, save } = heldSaves();
    const saver = memoSaver(save, "старое");
    saver.type("новое");
    const flushed = saver.flush();
    await tick();
    // A read that left before the save: on its way, the field keeps its text.
    expect(saver.read("старое", false)).toBeNull();
    sent[0]!.answer(false);
    await flushed;
    // The save failed: the text is not Hub's yet, a read never takes it back.
    expect(saver.read("старое", false)).toBeNull();
  });

  it("takes Hub's comment into an idle field with nothing unsaved, and never into one in use", () => {
    const saver = memoSaver(async () => true, "старое");
    expect(saver.read("с другой вкладки", true)).toBeNull();
    expect(saver.read("с другой вкладки", false)).toBe("с другой вкладки");
    // Hub's text is the field's now: nothing to send.
    expect(saver.read("с другой вкладки", false)).toBeNull();
  });

  it("knows a text Hub already has (its answer came before the save's own) and sends nothing more", async () => {
    const { sent, save } = heldSaves();
    const saver = memoSaver(save, "");
    saver.type("готово");
    const flushed = saver.flush();
    await tick();
    expect(saver.read("готово", false)).toBeNull();
    sent[0]!.answer(true);
    expect(await flushed).toBe(true);
    expect(await saver.flush()).toBe(true);
    expect(sent).toHaveLength(1);
  });
});
