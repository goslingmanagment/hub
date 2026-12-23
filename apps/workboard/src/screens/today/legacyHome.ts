import { HOME_METRICS, type WorkboardHomePreferences } from "@agency_hub_core/contracts";

type Goal = NonNullable<WorkboardHomePreferences["goal"]>;

/**
 * What `workboardHomePreferencesSchema` takes, checked by hand: Workboard's production build carries no schema
 * (packages/ui/vite/stripWorkboardZod.ts). Hub checks the saved choices with the schema itself.
 */
function selectedOf(value: unknown): WorkboardHomePreferences["selected"] | undefined {
  if (!Array.isArray(value) || value.length !== 4 || new Set(value).size !== 4) return;
  return value.every((one) => (HOME_METRICS as readonly unknown[]).includes(one)) ? value as WorkboardHomePreferences["selected"] : undefined;
}

/** The largest goal of each metric; sales are mills in whole cents, the rest have two decimal places. */
const GOAL_MAX: Record<Goal["metric"], number> = { sales: 9_999_999_990, pace: 9_999_999.99, ppv: 100 };

function goalOf(value: unknown): Goal | undefined {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 2) return;
  const { metric, amount } = value as { metric?: unknown; amount?: unknown };
  if (metric !== "sales" && metric !== "pace" && metric !== "ppv") return;
  if (typeof amount !== "number" || !(amount > 0 && amount <= GOAL_MAX[metric])) return;
  const whole = metric === "sales" ? amount % 10 === 0 : Number(amount.toFixed(2)) === amount;
  return whole ? { metric, amount } : undefined;
}

/** Import only the old login's choices. Never seed a new account from the browser-wide fold flag alone. */
export function legacyHome(raw: string | null, folded: boolean): WorkboardHomePreferences | undefined {
  if (!raw) return;
  try {
    const saved = JSON.parse(raw) as Partial<Record<keyof WorkboardHomePreferences, unknown>> | null;
    if (!saved) return;
    const selected = selectedOf(saved.selected);
    if (!selected) return;
    const goal = goalOf(saved.goal);
    return {
      selected,
      ...(goal ? { goal } : {}),
      showGoal: saved.showGoal !== false,
      showQuality: saved.showQuality !== false,
      showRecords: saved.showRecords !== false,
      salesCollapsed: folded,
    };
  } catch {
    return;
  }
}
