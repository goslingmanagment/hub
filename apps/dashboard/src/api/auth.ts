import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { kernel } from "./sdk.js";

export function useAuthMe() {
  return useQuery({
    queryKey: ["auth", "me"],
    queryFn: () => kernel.me(),
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (body: { username: string; password: string }) =>
      kernel.login({ body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["auth"] }),
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: () => kernel.logout(),
    onSuccess: () => {
      // Workboard's copy of its rows (its `rows/keep.ts`), where both are of one address: nobody is signed in to read it.
      if ("caches" in window) void caches.delete("wb-rows").catch(() => undefined);
      return qc.invalidateQueries({ queryKey: ["auth"] });
    },
  });
}
