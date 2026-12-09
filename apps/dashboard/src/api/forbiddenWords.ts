import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ModelForbiddenWordAddBody } from "@agency_hub_core/contracts";

import { kernel } from "./sdk.js";

const KEY = ["admin", "forbidden-words"] as const;

/** Every model's forbidden words (0461): «Настройки → Модели и страницы», the owner's alone. */
export function useAdminForbiddenWords() {
  return useQuery({ queryKey: KEY, queryFn: () => kernel.adminModelForbiddenWords() });
}

export function useAdminAddForbiddenWord(modelSlug: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (body: ModelForbiddenWordAddBody) => kernel.adminModelForbiddenWordAdd({ params: { modelSlug }, body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useAdminRemoveForbiddenWord(modelSlug: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (id: number) => kernel.adminModelForbiddenWordRemove({ params: { modelSlug, id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
