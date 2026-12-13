import { confirmedAudienceOverlap, findPageBrowserByPage, type Database, type PageBrowserRow } from "@agency_hub_core/db";

import { aiProviderAccountOfIncidentSubKey } from "./notification-incidents.ts";

const MINUTE = 60_000;
type Browser = Pick<PageBrowserRow, "lastStateAt" | "hubSendAllowed" | "hubSendBlockedReason" | "hubSendBlockedSince"
  | "downSince" | "stopReason" | "step" | "ownerStopAt" | "mode">;

/** An alarm is retained for ten minutes even when requests are already flowing.
 * Only fresh operator state proves an uninterrupted pause. A silent operator has its own alert. */
export function proxyBlockStart(browser: Browser | null, subKey: string, now: Date): Date | null {
  if (!browser?.lastStateAt || browser.ownerStopAt !== null || browser.mode === "manual_login"
    || now.getTime() - browser.lastStateAt.getTime() > 2 * MINUTE) return null;
  const since = subKey === "browser:exit_ip_unknown"
    ? browser.hubSendAllowed === false && browser.hubSendBlockedReason === "exit_ip_unknown"
      ? browser.hubSendBlockedSince : null
    : browser.step !== "ready" && (browser.stopReason === "proxy_unavailable" || browser.stopReason === "proxy_auth")
      ? browser.downSince : null;
  return since && now.getTime() - since.getTime() >= 10 * MINUTE ? since : null;
}

export function burnAmounts(summary: string | null) {
  const match = /^OFAPI spent (\d+) credits in the trailing hour \(alert threshold (\d+)\/h\)$/.exec(summary ?? "");
  return match ? { spent: Number(match[1]), threshold: Number(match[2]) } : null;
}

export function routineOverlap(amounts: { spent: number; threshold: number }, scheduled: number): boolean {
  const { spent, threshold } = amounts;
  // Do not hide a second spike running alongside the normal walks or an outsized walk itself.
  return scheduled > 0 && scheduled <= spent && spent <= threshold * 1.5 && spent - scheduled <= threshold / 3;
}

export interface LiveAlert {
  kind: string;
  platformAccountId: number | null;
  errorSummary: string | null;
  errorCode?: string | null;
}

/** An exhausted account rolls over automatically. A rejected key and provider-wide failures still page. */
export function automaticCreditFailover(alert: Pick<LiveAlert, "kind" | "errorCode">, subKey: string | null) {
  return alert.kind === "ai_provider_billing" && alert.errorCode === "provider_billing"
    && aiProviderAccountOfIncidentSubKey(subKey)?.invalid === false;
}

/** Applied both when paging and at delivery, including retries. */
export async function liveAlertEvidence(db: Database, alert: LiveAlert, subKey: string | null, now: Date) {
  if (automaticCreditFailover(alert, subKey)) return { actionable: false, since: null };
  if (alert.kind === "fansly_sync_engine" && (subKey === "browser:exit_ip_unknown" || subKey === "browser:proxy")) {
    const browser = alert.platformAccountId === null ? null : await findPageBrowserByPage(db, alert.platformAccountId);
    const since = proxyBlockStart(browser, subKey, now);
    return { actionable: since !== null, since };
  }
  if (alert.kind === "ofapi_burn_rate") {
    const amounts = burnAmounts(alert.errorSummary);
    if (amounts && amounts.spent <= amounts.threshold * 1.5) {
      // If attribution is unavailable the original money warning must still go out.
      const scheduled = await confirmedAudienceOverlap(db, now).catch(() => 0);
      if (routineOverlap(amounts, scheduled)) return { actionable: false, since: null };
    }
  }
  return { actionable: true, since: null };
}
