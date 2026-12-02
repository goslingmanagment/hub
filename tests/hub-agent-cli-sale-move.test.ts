import { describe, expect, it } from "vitest";

import { runHubCli } from "../packages/hub-agent-cli/src/main.ts";

/**
 * `hub sale move`: a chatter's move «со слов». The client is a stub: what the door accepts is the routes' own test. Here,
 * what the CLI itself sends: all of a share to one person is «owner» (the door refuses a split of one), two or more a
 * split, always marked as a move (so the owner's message is never written as his word), and no note it would not keep.
 */

const MESSAGE = "https://t.me/c/2600000001/3001";

function hub() {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const client = new Proxy({}, {
    get: (_target, operation) => async (input: unknown) => {
      calls.push({ operation: String(operation), input });
      return { decision: { id: 1 }, versions: [], savedAt: "2026-12-01T10:00:00.000Z" };
    },
  });
  const run = (argv: string[]) => runHubCli({ argv, env: { HUB_AGENT_KEY: "t" }, readFile: () => null, createHubClient: () => client as never });
  return { calls, run };
}

const bodyOf = (call: { input: unknown } | undefined) => (call?.input as { body: Record<string, unknown> }).body;

describe("hub sale move", () => {
  it("sends all of a share to one person as «owner», a part as a split, both as a move", async () => {
    const { calls, run } = hub();
    const said = ["--said-by", "Аня", "--said-at", "2026-12-01", "--sender", "700000111", "--message", MESSAGE];
    expect((await run(["sale", "move", "--sale", "1234567", "--share", "borya:100", ...said])).exitCode).toBe(0);
    expect((await run(["sale", "move", "--sale", "1234567", "--share", "anya:70", "--share", "borya:30", "--supersedes", "9", ...said])).exitCode).toBe(0);
    expect(calls.map((call) => call.operation)).toEqual(["agentSaleDecisionAdd", "agentSaleDecisionAdd"]);
    expect(bodyOf(calls[0])).toEqual({
      transactionId: 1234567, kind: "owner", shares: [{ person: "borya", percent: 100 }], move: true,
      saidBy: "Аня", saidAt: "2026-12-01", telegramUserId: 700000111, sourceRef: MESSAGE,
    });
    expect(bodyOf(calls[1])).toMatchObject({ kind: "split", shares: [{ person: "anya", percent: 70 }, { person: "borya", percent: 30 }], move: true, supersedes: 9 });
  });

  it("has no note to drop: the door keeps none for a move", async () => {
    const { calls, run } = hub();
    const refused = await run(["sale", "move", "--sale", "1", "--share", "borya:100", "--note", "почему", "--said-by", "Аня", "--sender", "1", "--message", MESSAGE]);
    expect(refused.exitCode).toBe(4);
    expect(calls).toHaveLength(0);
  });
});
