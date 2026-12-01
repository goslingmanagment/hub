import { describe, expect, it } from "vitest";

import { runHubCli } from "../packages/hub-agent-cli/src/main.ts";

/**
 * `hub transcript --compact --around`: a chat around a sale, small enough to read whole (transcript-compact.ts).
 *
 * The client is a stub: what the hub serves is the transcript route's own test. Here, what the CLI promises: one
 * document; each message only in fields the contract's message has, its text cut; the answer's blockers, and so exit 3
 * under --fail-on-partial, exactly the full transcript's; `--around` a window the hub takes, never beside --from/--to.
 */

const BASE = ["transcript", "--page-label", "mia-1", "--conversation", "8800000001"];
const WINDOW = ["--from", "2026-11-15T00:00:00+03:00", "--to", "2026-11-16T00:00:00+03:00"];

function message(over: Record<string, unknown> = {}) {
  return {
    pageLabel: "mia-1", platform: "fansly", conversationRef: "8800000001", messageRef: "9900000001", nativeMessageRef: "9900000001",
    fanPlatformUserId: "7000000001", senderPlatformUserId: "1", senderRole: "model", direction: "outgoing", isSentByMe: true,
    occurredAt: "2026-11-15T12:00:00.000Z", state: "live", textPlain: "just for you", textHtml: "<p>just for you</p>", priceMills: 32_000,
    isOpened: true, isNew: false, isTip: false, tipAmountMills: null, tipTextPlain: null, inReplyToRef: null, replyMetadata: null,
    mediaMetadata: [], mediaCount: 2, originClass: null, materialObservedAt: null, vendorChangedAt: null, sourceAccountSeq: 1,
    servingContractVersion: 1, backfillSource: null, contentPending: false, deletedAt: null, sourcePlane: "canonical",
    fieldStates: {}, provenance: {},
    ...over,
  };
}

function transcript(over: { blockers?: string[]; nextCursor?: string | null } = {}) {
  const items = [
    message(),
    message({
      messageRef: "9900000002", senderRole: "fan", direction: "incoming", isSentByMe: false, occurredAt: "2026-11-15T12:05:00.000Z",
      textPlain: `${"🙂".repeat(100)}\n\n${"long ".repeat(60)}`, priceMills: null, isTip: true, tipAmountMills: 5_500, mediaCount: 0,
      deletedAt: "2026-11-15T12:06:00.000Z", isOpened: null,
    }),
  ];
  return {
    scope: { pageLabel: "mia-1", platform: "fansly", conversationRef: "8800000001", fanPlatformUserId: "7000000001" },
    window: { from: "2026-11-14T21:00:00.000Z", to: "2026-11-15T21:00:00.000Z" },
    threadCoverage: null,
    items,
    predicates: [],
    delivery: {
      returned: items.length, matchedInScope: { value: 5, exact: true, countBasis: "post_dedup" }, cappedBy: over.nextCursor ? "limit" : null,
      nextCursor: over.nextCursor ?? null, snapshotExhausted: false, caveats: [],
    },
    capture: {},
    conclusion: { blockers: over.blockers ?? [] },
  };
}

function hub(answer: unknown) {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const client = new Proxy({}, {
    get: (_target, operation) => async (input: unknown) => {
      calls.push({ operation: String(operation), input });
      return answer;
    },
  });
  const run = (argv: string[]) => runHubCli({ argv, env: { HUB_AGENT_KEY: "t" }, readFile: () => null, createHubClient: () => client as never });
  return { calls, run };
}

describe("hub transcript --compact", () => {
  it("prints one document: each message in the contract's own fields, its text cut, the answer's conclusion and delivery kept", async () => {
    const { run } = hub(transcript());
    const done = await run([...BASE, ...WINDOW, "--compact"]);
    expect(done.exitCode).toBe(0);
    const data = (done.document as { data: Record<string, unknown> }).data;
    expect(Object.keys(data)).toEqual(["window", "returned", "truncated", "hint", "items", "delivery", "conclusion"]);
    expect(data).toMatchObject({
      window: { from: "2026-11-14T21:00:00.000Z", to: "2026-11-15T21:00:00.000Z" },
      returned: 2,
      truncated: false,
      delivery: { nextCursor: null, matchedInScope: { value: 5, exact: true, countBasis: "post_dedup" } },
      conclusion: { blockers: [] },
    });
    const [sent, received] = data.items as Array<Record<string, unknown>>;
    expect(sent).toEqual({
      ref: "9900000001", at: "2026-11-15T12:00:00.000Z", atMsk: "2026-11-15 15:00:00", role: "model", direction: "outgoing",
      text: "just for you", priceUsd: 32, tipUsd: null, mediaCount: 2, deleted: false, isOpened: true,
    });
    expect(received).toMatchObject({ ref: "9900000002", atMsk: "2026-11-15 15:05:00", role: "fan", priceUsd: null, tipUsd: 5.5, deleted: true, isOpened: null });
    const text = received!.text as string;
    expect([...text]).toHaveLength(160);
    expect(text.startsWith("🙂".repeat(100) + " long")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toContain("\n");
  });

  it("keeps the blockers and exit 3 of the full transcript under --fail-on-partial, and says another page waits", async () => {
    const partial = transcript({ blockers: ["delivery_not_exhausted"], nextCursor: "abc123" });
    const full = await hub(partial).run([...BASE, ...WINDOW, "--fail-on-partial"]);
    const compact = await hub(partial).run([...BASE, ...WINDOW, "--fail-on-partial", "--compact"]);
    expect([full.exitCode, compact.exitCode]).toEqual([3, 3]);
    expect((compact.document as { blockers: string[] }).blockers).toEqual((full.document as { blockers: string[] }).blockers);
    expect(compact.document).toMatchObject({
      blockers: ["delivery_not_exhausted"],
      data: { truncated: true, delivery: { nextCursor: "abc123" }, conclusion: { blockers: ["delivery_not_exhausted"] } },
    });
    expect((compact.document as { data: { hint: string } }).data.hint).toContain("--cursor");
    expect((await hub(partial).run([...BASE, ...WINDOW, "--compact"])).exitCode).toBe(0);
  });

  it("--around asks for the hours around the moment, and never goes with --from/--to: refused before any call", async () => {
    const around = ["--around", "2026-11-15T15:00:00+03:00"];
    const wide = hub(transcript());
    expect((await wide.run([...BASE, ...around, "--compact"])).exitCode).toBe(0);
    expect(wide.calls).toMatchObject([{ operation: "agentThreadMessages", input: { query: { from: "2026-11-15T06:00:00.000Z", to: "2026-11-15T13:00:00.000Z" } } }]);
    const narrow = hub(transcript());
    expect((await narrow.run([...BASE, ...around, "--before-hours", "2", "--after-hours", "0"])).exitCode).toBe(0);
    expect(narrow.calls).toMatchObject([{ input: { query: { from: "2026-11-15T10:00:00.000Z", to: "2026-11-15T12:00:00.000Z" } } }]);

    const refused = hub(transcript());
    for (const argv of [
      [...around, "--from", "2026-11-15T00:00:00+03:00"],
      [...around, "--to", "2026-11-16T00:00:00+03:00"],
      [...around, "--cursor", "abc123"],
      ["--around", "2026-11-15 15:00"],
      [...around, "--before-hours", "0"],
      [...around, "--after-hours", "73"],
      [...around, "--before-hours", "1.5"],
      [...WINDOW, "--before-hours", "2"],
    ]) {
      const result = await refused.run([...BASE, ...argv, "--compact"]);
      expect(result.exitCode, argv.join(" ")).toBe(4);
    }
    expect(refused.calls).toEqual([]);
  });
});
