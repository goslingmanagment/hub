import { expect, it, vi } from "vitest";
import { MutationObserver, QueryClient } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { potPreviewMutation } from "../apps/workboard/src/screens/pots/preview.ts";

const kernel = { potDistributionPreview: vi.fn() };

const draft = {
  potId: 1, day: "2026-12-01", contentHash: "a".repeat(64),
  parts: [{ transactionId: 2, baseMills: 5 }],
  participants: ["a", "b"], formulaKind: "weights" as const, weightInputs: { a: "1", b: "1" }, manualInputs: {},
};
const label = (code: string) => code;

it("keeps the new split when a preview of the old weights arrives last", async () => {
  const first = potPreviewMutation(kernel, draft, label);
  const read = new MutationObserver(new QueryClient(), first.options);
  let finish!: () => void;
  const late = new Promise<void>((resolve) => { finish = resolve; });
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  kernel.potDistributionPreview.mockImplementationOnce(async ({ body }) => {
    start();
    await late;
    return body;
  }).mockImplementationOnce(async ({ body }) => body);
  const pending = read.mutate();
  await started;
  const edited = potPreviewMutation(kernel, { ...draft, weightInputs: { a: "4", b: "1" } }, label);
  read.setOptions(edited.options);
  expect(read.getCurrentResult().isIdle).toBe(true);
  await read.mutate();
  finish();
  await pending;
  expect(read.getCurrentResult().data).toMatchObject({
    formula: { kind: "weights", params: { weights: { a: 4, b: 1 } } },
    expectedContentHash: draft.contentHash, draftKey: edited.draftKey,
  });
});

it("keeps an unchanged preview across refreshes and drops it on any change to a manual split", async () => {
  const manual = { ...draft, formulaKind: "manual" as const, manualInputs: { a: "0.003", b: "0.002" } };
  const current = potPreviewMutation(kernel, manual, label);
  const read = new MutationObserver(new QueryClient(), current.options);
  kernel.potDistributionPreview.mockImplementationOnce(async ({ body }) => body);
  await read.mutate();
  read.setOptions(potPreviewMutation(kernel, structuredClone(manual), label).options);
  expect(read.getCurrentResult().data?.formula.params.shares).toEqual({ a: 3, b: 2 });
  for (const edit of [
    { day: "2026-12-02" }, { parts: [] }, { participants: ["a"] }, { contentHash: undefined },
    { formulaKind: "equal" as const }, { manualInputs: { a: "0.002", b: "0.003" } },
  ]) {
    expect(potPreviewMutation(kernel, { ...manual, ...edit }, label).draftKey).not.toBe(current.draftKey);
  }
  read.setOptions(potPreviewMutation(kernel, { ...manual, contentHash: "b".repeat(64) }, label).options);
  expect(read.getCurrentResult().data).toBeUndefined();
});

it("blocks an invalid weight locally and starts an equal split without the previous weights", async () => {
  const request = { potDistributionPreview: vi.fn(async ({ body }) => body) };
  const invalid = potPreviewMutation(request, { ...draft, weightInputs: { a: "0" } }, label);
  const read = new MutationObserver(new QueryClient(), invalid.options);
  await expect(read.mutate()).rejects.toThrow();
  expect(request.potDistributionPreview).not.toHaveBeenCalled();
  read.setOptions(potPreviewMutation(request, { ...draft, formulaKind: "equal" }, label).options);
  await read.mutate();
  expect(read.getCurrentResult().data?.formula).toEqual({ kind: "equal", params: {} });
});
