import { hashKey, mutationOptions } from "@tanstack/react-query";
import type { KernelClient, PotFormula } from "@agency_hub_core/contracts";
import { millsFromDollars, millsToNumber } from "@agency_hub_core/shared";

interface Draft {
  potId: number;
  day: string;
  contentHash: string | undefined;
  parts: { transactionId: number; baseMills: number }[];
  participants: string[];
  formulaKind: PotFormula["kind"];
  weightInputs: Record<string, string>;
  manualInputs: Record<string, string>;
}

function formulaOf({ participants, formulaKind, weightInputs, manualInputs }: Draft, personLabel: (code: string) => string): PotFormula {
  if (formulaKind === "equal") return { kind: "equal", params: {} };
  if (formulaKind === "weights") {
    const weights: Record<string, number> = {};
    for (const code of participants) {
      const raw = weightInputs[code];
      const parsed = raw === undefined || raw.trim() === "" ? 1 : Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Укажите положительный вес для ${personLabel(code)}`);
      }
      weights[code] = parsed;
    }
    return { kind: "weights", params: { weights } };
  }
  const shares: Record<string, number> = {};
  for (const code of participants) {
    const raw = (manualInputs[code] ?? "").trim();
    if (raw === "") {
      shares[code] = 0;
      continue;
    }
    const parsedMills = millsToNumber(millsFromDollars(raw));
    if (parsedMills < 0) throw new Error(`Сумма для ${personLabel(code)} не может быть отрицательной`);
    shares[code] = parsedMills;
  }
  return { kind: "manual", params: { shares } };
}

/** Changing the draft detaches the mutation observer, even if the old preview is still being calculated.
 * The server's content hash protects the pot itself, but knows nothing of edits here. */
export function potPreviewMutation(kernel: Pick<KernelClient, "potDistributionPreview">, draft: Draft, personLabel: (code: string) => string) {
  const draftKey = hashKey([draft]);
  const options = mutationOptions({
    mutationKey: ["potDistributionPreview", draftKey],
    meta: { suppressGlobalError: true },
    mutationFn: async () => {
      const { potId, day, parts, contentHash } = draft;
      const formula = formulaOf(draft, personLabel);
      const preview = await kernel.potDistributionPreview({ params: { potId }, body: { day, formula, parts } });
      return { ...preview, expectedContentHash: contentHash, draftKey };
    },
  });
  return { draftKey, options };
}
