import type { PageBrowserLogin } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import { isLoginConsequence } from "../apps/runtime/src/services/notification-paging-policy.ts";

// 2026-12-04: three pages lost their login at 18:06 Moscow time. Each alerted once, 25 messages about what that broke
// followed in 33 minutes, and then nothing for nine hours.
const LOST = new Date("2026-12-04T15:06:01Z");
const after = (minutes: number) => new Date(LOST.getTime() + minutes * 60_000);

function page(label: string, overrides: Partial<PageBrowserLogin> = {}): PageBrowserLogin {
  return {
    pageId: 1, pageLabel: label, haltReason: "login_required", haltAt: LOST, stopReason: "login_required",
    ownerStopAt: null, pausedAll: false, manualLoginPaused: false, loginClosedAt: null, ...overrides,
  };
}

describe("an alert about what a lost login broke", () => {
  const freshness = { kind: "fansly_sync_engine", subKey: "freshness", errorSummary: "money_frame" } as const;
  const loggedIn = page("lora-1", { haltReason: null, haltAt: null, stopReason: null, loginClosedAt: after(540) });

  it("waits for the login and thirty minutes more", () => {
    expect(isLoginConsequence(freshness, page("lora-1"), after(1))).toBe(true);
    expect(isLoginConsequence(freshness, loggedIn, after(569))).toBe(true);
    expect(isLoginConsequence(freshness, loggedIn, after(570))).toBe(false);
    expect(isLoginConsequence({ kind: "publishing_stopped", subKey: "fansly", errorSummary: null }, loggedIn, after(570))).toBe(false);
  });

  it("is not the login's own alert, nor trouble of another kind, nor another page's", () => {
    for (const subKey of ["browser:login_required", "browser:proxy", "browser:exit_ip_changed", "browser:buffer", "browser:selftest_failed", "page_stopped:pace_violation"]) {
      expect(isLoginConsequence({ ...freshness, subKey }, page("lora-1"), after(1))).toBe(false);
    }
    expect(isLoginConsequence({ ...freshness, subKey: "live_degraded", errorSummary: "browser_buffer_halted" }, page("lora-1"), after(1))).toBe(false);
    expect(isLoginConsequence(freshness, undefined, after(1))).toBe(false);
  });
});
