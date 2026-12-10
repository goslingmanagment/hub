import { describe, expect, it } from "vitest";

import { runHubCli } from "../packages/hub-agent-cli/src/main.ts";

/**
 * `hub page-change …`: what the CLI itself sends. The client is a stub (the door's behavior is the routes' own test):
 * the page and the set from the bare words, the body from the flags, checked by the contract before anything leaves,
 * and a key made here printed back.
 */

const SHA = "a".repeat(64);
const KEY = "11111111-2222-4333-8444-555555555555";

const SET = {
  id: 12, pageLabel: "lora-1", title: null, source: "agent_key", parentChangeSetId: null, status: "draft", statusReason: null,
  reason: "Дима 10.12: новое имя", setSha256: SHA, preparedBy: { kind: "agent", name: "gengar" }, approvedBy: null,
  createdAt: "2026-12-10T10:00:00.000Z", approvedAt: null, finishedAt: null,
  changes: [{
    id: 31, seqNo: 1, kind: "display_name", entityKey: "display_name", status: "draft", statusReason: null, before: "Lora",
    desired: { kind: "display_name", displayName: "Lora R" }, desiredSha256: "b".repeat(64),
    diff: [{ field: "displayName", before: "Lora", after: "Lora R" }], warnings: ["cannot be taken back"], liveBefore: null,
    after: null, undoOfChangeId: null, steps: [],
  }],
  allowedActions: ["approve", "discard"],
};

function hub(files: Record<string, string> = {}) {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const client = new Proxy({}, {
    get: (_target, operation) => async (input: unknown) => {
      calls.push({ operation: String(operation), input });
      return SET;
    },
  });
  const run = (argv: string[]) => runHubCli({
    argv, env: { HUB_AGENT_KEY: "t" }, readFile: (path) => files[path] ?? null, randomUUID: () => KEY, createHubClient: () => client as never,
  });
  return { calls, run };
}

const inputOf = (call: { input: unknown } | undefined) => call?.input as { params: Record<string, unknown>; body?: Record<string, unknown>; query?: Record<string, unknown> };

describe("hub page-change", () => {
  it("prepares the flags' changes after the file's, with a key made here and printed back", async () => {
    const { calls, run } = hub({ "/tmp/bio.txt": "Привет!\nЯ Лора.\n\n" });
    const result = await run([
      "page-change", "prepare", "lora-1", "--json", '[{"kind":"wall_order","wallIds":["1","2"]}]',
      "--display-name", "Lora R", "--bio-file", "/tmp/bio.txt", "--tags", "redhead, cosplay,", "--reason", "Дима 10.12: новое имя",
    ]);
    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => call.operation)).toEqual(["agentPageChangePrepare"]);
    expect(inputOf(calls[0])).toEqual({
      params: { pageLabel: "lora-1" },
      body: {
        changes: [
          { kind: "wall_order", wallIds: ["1", "2"] },
          { kind: "display_name", displayName: "Lora R" },
          { kind: "bio", about: "Привет!\nЯ Лора." },
          { kind: "tags", tags: ["redhead", "cosplay"] },
        ],
        reason: "Дима 10.12: новое имя",
        idempotencyKey: KEY,
      },
    });
    const note = String(result.document.note);
    expect(note).toContain('displayName: "Lora" -> "Lora R"');
    expect(note).toContain("warning: cannot be taken back");
    expect(note).toContain(`--key ${KEY}`);
  });

  it("refuses a body the contract refuses, and sends nothing", async () => {
    const { calls, run } = hub();
    expect((await run(["page-change", "prepare", "lora-1", "--reason", "без изменений"])).exitCode).toBe(4);
    expect((await run(["page-change", "prepare", "lora-1", "--json", '{"kind":"bio"}', "--reason", "не массив"])).exitCode).toBe(4);
    expect((await run(["page-change", "prepare", "lora-1", "--display-name", " Lora", "--reason", "пробел"])).exitCode).toBe(4);
    expect((await run(["page-change", "approve", "lora-1", "12", "--sha", "abc", "--reason", "да владельца"])).exitCode).toBe(4);
    expect((await run(["page-change", "resolve", "lora-1", "12", "--change", "31", "--outcome", "maybe", "--reason", "смотрел"])).exitCode).toBe(4);
    expect((await run(["page-change", "show", "lora-1", "x12"])).exitCode).toBe(4);
    expect((await run(["page-change", "list", "lora-1", "--limit", "500"])).exitCode).toBe(4);
    expect(calls).toHaveLength(0);
  });

  it("names the page and the set by the bare words", async () => {
    const { calls, run } = hub();
    expect((await run(["page-change", "list", "lora-1", "--all", "--limit", "5"])).exitCode).toBe(0);
    expect((await run(["page-change", "approve", "lora-1", "12", "--sha", SHA, "--reason", "Дима: да", "--key", "k-1"])).exitCode).toBe(0);
    expect((await run(["page-change", "resolve", "lora-1", "12", "--change", "31", "--outcome", "not_applied", "--reason", "на странице старое"])).exitCode).toBe(0);
    expect((await run(["page-change", "undo", "lora-1", "12", "--reason", "верни как было"])).exitCode).toBe(0);
    expect(calls.map((call) => [call.operation, inputOf(call)])).toEqual([
      ["agentPageChangeList", { params: { pageLabel: "lora-1" }, query: { status: "all", limit: 5 } }],
      ["agentPageChangeApprove", { params: { pageLabel: "lora-1", id: 12 }, body: { setSha256: SHA, reason: "Дима: да", idempotencyKey: "k-1" } }],
      ["agentPageChangeResolve", { params: { pageLabel: "lora-1", id: 12 }, body: { changeId: 31, outcome: "not_applied", reason: "на странице старое" } }],
      ["agentPageChangeUndo", { params: { pageLabel: "lora-1", id: 12 }, body: { reason: "верни как было", idempotencyKey: KEY } }],
    ]);
  });

  it("shows the set with its diff as a note, and without it on --json", async () => {
    const { run } = hub();
    const shown = await run(["page-change", "show", "lora-1", "12"]);
    expect(shown.document.data).toEqual(SET);
    expect(String(shown.document.note)).toContain(`hub page-change approve lora-1 12 --sha ${SHA}`);
    const raw = await run(["page-change", "show", "lora-1", "12", "--json"]);
    expect(raw.document.data).toEqual(SET);
    expect(raw.document).not.toHaveProperty("note");
  });
});
