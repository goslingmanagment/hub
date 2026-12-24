import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_HOME_PREFERENCES, type WorkboardHomePreferences, type WorkboardHomeView } from "@agency_hub_core/contracts";
import { toast } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { previewId } from "@/app/document";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { homeKeyOf } from "@/shared/nav";
import { legacyHome } from "./legacyHome";

const preview = previewId !== null;
const localKey = (id: number) => "workboard:home:1:" + id;

function readLocal(id: number) {
  try {
    return legacyHome(localStorage.getItem(localKey(id)), localStorage.getItem("workboard-beta-sales/own") === "1");
  } catch {
    return undefined;
  }
}

export function usePreferences(id: number) {
  const poll = useLivePollInterval(60_000);
  const client = useQueryClient();
  const [trial, setTrial] = useState<WorkboardHomePreferences | null>(null);
  const read = useQuery({
    queryKey: homeKeyOf(id, previewId),
    queryFn: async ({ signal }) => {
      const view = await kernel.accountHomePreferences({ signal });
      if (view.userId !== id) throw new Error("Workboard login changed");
      return view;
    },
    refetchOnWindowFocus: "always",
    refetchInterval: preview ? 30_000 : poll,
  });
  const revision = read.data?.revision;
  const legacy = useMemo(() => !preview && revision === 0 ? readLocal(id) : undefined, [id, revision]);
  const prefs = trial ?? legacy ?? read.data?.preferences ?? DEFAULT_HOME_PREFERENCES;

  const write = useMutation({
    mutationFn: (body: WorkboardHomeView) => kernel.accountHomePreferencesSet({ body }),
    meta: { suppressGlobalError: true },
    retry: false,
    onSuccess: async (result) => {
      const queryKey = homeKeyOf(id, previewId);
      await client.cancelQueries({ queryKey });
      client.setQueryData<WorkboardHomeView>(queryKey, (old) => old && old.revision > result.revision ? old : result);
      if (legacy) {
        try { localStorage.removeItem(localKey(id)); } catch { /* The saved revision prevents a second import. */ }
      }
    },
    onError: () => { void client.invalidateQueries({ queryKey: homeKeyOf(id, previewId) }); },
  });

  // One initial insert. A concurrent import from another device loses cleanly to the first saved view.
  const triedImport = useRef(false);
  const { mutate } = write;
  useEffect(() => {
    if (!legacy || triedImport.current) return;
    triedImport.current = true;
    mutate({ userId: id, revision: 0, preferences: legacy });
  }, [id, legacy, mutate]);

  async function save(changes: Partial<WorkboardHomePreferences>, basedOn = revision) {
    if (basedOn === undefined || write.isPending) return false;
    const preferences = { ...prefs, ...changes };
    if (preview) {
      setTrial(preferences);
      return true;
    }
    try {
      await write.mutateAsync({ userId: id, revision: basedOn, preferences });
      return true;
    } catch (error) {
      toast.error(hubErrorStatus(error) === 409
        ? "Настройки уже изменились. Откройте их заново."
        : "Hub не подтвердил сохранение. Попробуйте ещё раз.");
      return false;
    }
  }

  return {
    prefs, save, revision, read, saving: write.isPending,
    resetTrial: trial ? () => setTrial(null) : undefined,
    importFailed: !!legacy && write.isError,
  };
}

export type HomePreferences = ReturnType<typeof usePreferences>;
