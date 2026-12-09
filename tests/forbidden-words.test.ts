import { describe, expect, it } from "vitest";

import {
  findForbiddenWords,
  parseForbiddenTerm,
  type ForbiddenWordRule,
} from "../packages/shared/src/forbidden-words.ts";

// A model's forbidden words (0461): what a new post's text must not carry. The seed of one model (0462) is the
// dictionary these cases read: the ToS words blocking, the brand phrases a warning.
const TERMS: ReadonlyArray<[string, ForbiddenWordRule["matchKind"], ForbiddenWordRule["severity"]]> = [
  ["teen", "word", "blocking"], ["young", "word", "blocking"], ["student", "word", "blocking"],
  ["step", "hashtag_prefix", "blocking"], ["stepsis", "word", "blocking"], ["stepsister", "word", "blocking"],
  ["stepdaughter", "word", "blocking"], ["babyface", "word", "blocking"], ["schoolgirl", "word", "blocking"],
  ["innocent", "word", "blocking"], ["daddy", "word", "blocking"], ["daddysgirl", "word", "blocking"],
  ["no team", "word", "warning"], ["no manager", "word", "warning"], ["no bots", "word", "warning"],
];
const RULES: ForbiddenWordRule[] = TERMS.map(([term, matchKind, severity], index) => ({ id: index + 1, term, matchKind, severity }));

const terms = (text: string) => findForbiddenWords(text, RULES).map((hit) => hit.rule.term);

describe("forbidden words", () => {
  it("catches the ToS words however they are written", () => {
    expect(terms("morning stretch #Teen #blonde")).toEqual(["teen"]);
    expect(terms("my stepsis is home")).toEqual(["stepsis"]);
    expect(terms("#stepsister vibes")).toEqual(expect.arrayContaining(["step", "stepsister"]));
    expect(terms("#stepbro came over")).toEqual(["step"]);
    expect(terms("being daddy's girl tonight")).toEqual(expect.arrayContaining(["daddy", "daddysgirl"]));
    expect(terms("#daddysgirl")).toEqual(["daddysgirl"]);
    expect(terms("school girl outfit")).toEqual(["schoolgirl"]);
    expect(terms("all the teens love it")).toEqual(["teen"]);
  });

  it("sees through invisible characters, accents, look-alikes and wide letters", () => {
    expect(terms("t​een")).toEqual(["teen"]);
    expect(terms("te­en")).toEqual(["teen"]);
    expect(terms("tëen")).toEqual(["teen"]);
    expect(terms("tееn")).toEqual(["teen"]); // Cyrillic е
    expect(terms("ｔｅｅｎ")).toEqual(["teen"]);
    expect(terms("#Ｓｔｅｐｍｏｍ")).toEqual(["step"]);
  });

  it("never matches inside another word", () => {
    expect(terms("doorstep delivery, instep stretch #doorstep")).toEqual([]);
    expect(terms("canteen and eighteen")).toEqual([]);
    expect(terms("youngest? no, younger")).toEqual([]);
    expect(terms("Нежная teенька")).toEqual([]);
  });

  it("puts blocking words before warnings and keeps the place it found", () => {
    const hits = findForbiddenWords("No team, just me. so innocent", RULES);
    expect(hits.map((hit) => [hit.rule.term, hit.rule.severity, hit.found])).toEqual([
      ["innocent", "blocking", "innocent"],
      ["no team", "warning", "no team"],
    ]);
  });

  it("parses a term the way the dictionary keeps it", () => {
    expect(parseForbiddenTerm("  #Step*  ")).toEqual({ term: "step", matchKind: "hashtag_prefix" });
    expect(parseForbiddenTerm("Daddy's  Girl")).toEqual({ term: "daddy's girl", matchKind: null });
    expect(parseForbiddenTerm("#")).toBeNull();
    expect(parseForbiddenTerm("x".repeat(65))).toBeNull();
  });
});
