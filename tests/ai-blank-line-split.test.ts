import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import { describe, expect, it } from "vitest";
import { splitBlankLinesStream } from "../apps/runtime/src/services/ai-gateway-blank-line-split.ts";

async function* framesOf(chunks: string[]): AsyncIterable<AiGatewayStreamFrame> {
  for (const text of chunks) yield { type: "content_delta", text };
  yield { type: "done", stopReason: "end_turn" };
}

async function split(chunks: string[]) {
  let text = "";
  let last = "";
  for await (const frame of splitBlankLinesStream(framesOf(chunks))) {
    last = frame.type;
    if (frame.type === "content_delta") text += frame.text;
  }
  expect(last).toBe("done");
  return text;
}

describe("splitBlankLinesStream", () => {
  it.each([
    ["hotter stuff 😏\n\na whole week off...\n \nme or sleep?", "hotter stuff 😏\n[NEXT]\na whole week off...\n[NEXT]\nme or sleep?"],
    ["one\n\n[NEXT]\n\ntwo", "one\n\n[NEXT]\n\ntwo"],
    ["one [NEXT] two", "one [NEXT] two"],
    ["one line\nanother line", "one line\nanother line"],
    ["\n\nhey\n\n", "\n\nhey\n\n"],
    ["look [NE\n\nhere [", "look [NE\n[NEXT]\nhere ["],
  ])("%j, whole and cut anywhere", async (input, expected) => {
    expect(await split([input])).toBe(expected);
    expect(await split([...input])).toBe(expected);
    for (let at = 1; at < input.length; at += 1) {
      expect(await split([input.slice(0, at), input.slice(at)])).toBe(expected);
    }
  });
});
