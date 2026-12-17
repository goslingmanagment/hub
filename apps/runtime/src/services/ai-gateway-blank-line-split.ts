import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";

/** What can stand between two messages: whitespace and [NEXT] markers. */
const GAP = /(?:\s|\[NEXT\])+/g;
/** A gap the text ends with, a marker cut mid-way by the delta included. */
const OPEN_GAP = /(?:\s|\[NEXT\])*(?:\[(?:N(?:E(?:XT?)?)?)?)?$/;
const BLANK_LINE = /\n[^\S\n]*\r?\n/;

/**
 * Reply and Ping answers whose messages the model parted with a blank line,
 * not the [NEXT] the prompt asks for (GLM 5.4: 39% of replies, 2026-12-15..17):
 * the blank line becomes the marker, the only thing clients split on. A gap
 * that already has a marker stays as it is, so does one at either end of the
 * answer. Text goes out as it streams, but for a gap it ends with, held back
 * until a later delta shows what follows.
 */
export async function* splitBlankLinesStream(
  frames: AsyncIterable<AiGatewayStreamFrame>,
): AsyncGenerator<AiGatewayStreamFrame> {
  let held = "";
  let started = false;
  const takeHeld = (): AiGatewayStreamFrame[] => {
    const tail = held;
    held = "";
    return tail === "" ? [] : [{ type: "content_delta", text: tail }];
  };
  try {
    for await (const frame of frames) {
      if (frame.type === "content_delta") {
        const text = held + frame.text;
        const cut = text.search(OPEN_GAP);
        held = text.slice(cut);
        if (cut === 0) continue;
        const out = text.slice(0, cut).replace(GAP, (gap, at: number) =>
          (started || at > 0) && !gap.includes("[NEXT]") && BLANK_LINE.test(gap) ? "\n[NEXT]\n" : gap);
        started = true;
        yield { type: "content_delta", text: out };
      } else if (frame.type === "reasoning_delta") {
        yield frame;
      } else {
        yield* takeHeld();
        yield frame;
      }
    }
    yield* takeHeld();
  } catch (error) {
    // The answer failed mid-gap: what was held is still what the model wrote.
    yield* takeHeld();
    throw error;
  }
}
