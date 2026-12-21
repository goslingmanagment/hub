import { workboardHomePreferencesSchema, type WorkboardHomePreferences } from "@agency_hub_core/contracts";

/** Import only the old login's choices. Never seed a new account from the browser-wide fold flag alone. */
export function legacyHome(raw: string | null, folded: boolean): WorkboardHomePreferences | undefined {
  if (!raw) return;
  try {
    const saved = JSON.parse(raw) as Partial<WorkboardHomePreferences> | null;
    if (!saved) return;
    const goal = workboardHomePreferencesSchema.shape.goal.safeParse(saved.goal);
    const parsed = workboardHomePreferencesSchema.safeParse({
      selected: saved.selected,
      ...(goal.success && goal.data ? { goal: goal.data } : {}),
      showGoal: saved.showGoal !== false,
      showQuality: saved.showQuality !== false,
      showRecords: saved.showRecords !== false,
      salesCollapsed: folded,
    });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  }
}
