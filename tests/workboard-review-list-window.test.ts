import { describe, expect, it } from "vitest";
import { messageSpan, moreMessages, rowSpans, spanWith, ROWS_WHOLE } from "../apps/workboard/src/screens/review/studio/listWindow.ts";

const list = { count: 1000, selected: 0, top: 0, height: 600, row: 60 };

describe("the rows of a long list in the page", () => {
  it("draws a short list whole", () => {
    expect(rowSpans({ ...list, count: ROWS_WHOLE, top: 900, selected: 3 })).toEqual([{ from: 0, to: ROWS_WHOLE }]);
  });

  it("draws what is seen with a margin, and the selected row wherever it is", () => {
    for (let top = 0; top <= 1000 * 60 - 600; top += 777) {
      for (const selected of [0, 400, 999]) {
        const spans = rowSpans({ ...list, top, selected });
        const drawn = spans.flatMap(({ from, to }) => Array.from({ length: to - from }, (_, index) => from + index));
        expect(drawn).toEqual([...new Set(drawn)].sort((a, b) => a - b));
        expect(drawn).toContain(selected);
        expect(drawn).toContain(Math.floor(top / 60));
        expect(drawn).toContain(Math.min(999, Math.ceil((top + 600) / 60) - 1));
        expect(drawn.length).toBeLessThan(50);
      }
    }
  });

  it("stays inside a list that became shorter than the scroll", () => {
    expect(rowSpans({ ...list, count: 70, top: 50_000, selected: 0 })).toEqual([{ from: 0, to: 1 }, { from: 57, to: 70 }]);
  });
});

describe("a long conversation in the page", () => {
  const all = { key: "7:0:500", from: 0, to: 500 };

  it("is drawn around the chosen message, stays while it is inside and grows at an edge", () => {
    const first = messageSpan(null, { ...all, at: 200 });
    expect(first).toEqual({ key: all.key, from: 170, to: 231, end: 500 });
    expect(messageSpan(first, { ...all, at: 230 })).toBe(first);
    const grown = moreMessages(first, "above", all);
    expect(grown).toEqual({ key: all.key, from: 130, to: 231, end: 500 });
    expect(messageSpan(grown, { ...all, at: 131 })).toBe(grown);
    // A message outside, or another conversation, begins anew.
    expect(messageSpan(grown, { ...all, at: 400 })).toEqual({ key: all.key, from: 370, to: 431, end: 500 });
    expect(messageSpan(grown, { key: "8:0:20", from: 0, to: 20, at: 5 })).toEqual({ key: "8:0:20", from: 0, to: 20, end: 20 });
    expect(moreMessages(messageSpan(null, { ...all, at: 499 }), "below", all).to).toBe(500);
  });

  it("reaches a message being read elsewhere, and still holds the chosen one", () => {
    const first = messageSpan(null, { ...all, at: 200 });
    const above = spanWith(first, 5, all);
    expect(above).toEqual({ key: all.key, from: 0, to: 231, end: 500 });
    expect(messageSpan(above, { ...all, at: 200 })).toBe(above);
    expect(spanWith(first, 480, all)).toEqual({ key: all.key, from: 170, to: 500, end: 500 });
  });

  it("is whole when short, also with nothing chosen", () => {
    const whole = messageSpan(null, { key: "k", from: 4, to: 40, at: -1 });
    expect(whole).toEqual({ key: "k", from: 4, to: 40, end: 40 });
    expect(messageSpan(whole, { key: "k", from: 4, to: 40, at: 90 })).toBe(whole);
  });

  it("keeps what is drawn when messages are added at the end, and draws them for who has the end", () => {
    const last = moreMessages(messageSpan(null, { ...all, at: 499 }), "above", all);
    expect(messageSpan(last, { ...all, to: 502, at: 501 })).toEqual({ key: all.key, from: 429, to: 502, end: 502 });
    expect(messageSpan(last, { ...all, to: 502, at: 499 })).toEqual({ key: all.key, from: 429, to: 502, end: 502 });
    const middle = messageSpan(null, { ...all, at: 200 });
    expect(messageSpan(middle, { ...all, to: 502, at: 200 })).toEqual({ ...middle, end: 502 });
    const whole = messageSpan(null, { key: "k", from: 0, to: ROWS_WHOLE, at: 59 });
    expect(messageSpan(whole, { key: "k", from: 0, to: ROWS_WHOLE + 1, at: ROWS_WHOLE })).toEqual({ key: "k", from: 0, to: ROWS_WHOLE + 1, end: ROWS_WHOLE + 1 });
  });
});
