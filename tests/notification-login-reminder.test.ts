import type { PageBrowserLogin } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import { decideLoginReminder, isLoginConsequence } from "../apps/runtime/src/services/notification-paging-policy.ts";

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

const remindedOf = (pages: PageBrowserLogin[], lastReminderAt: Date | null, now: Date) =>
  decideLoginReminder({ pages, lastReminderAt }, now).map((one) => one.pageLabel);

describe("the reminder of a lost login", () => {
  it("is due every two hours for every waiting page at once", () => {
    const pages = [page("lora-1"), page("lora-3", { haltAt: after(90) })];
    expect(remindedOf(pages, null, after(119))).toEqual([]);
    expect(remindedOf(pages, null, after(120))).toEqual(["lora-1", "lora-3"]);
    expect(remindedOf(pages, after(120), after(239))).toEqual([]);
    expect(remindedOf(pages, after(120), after(240))).toEqual(["lora-1", "lora-3"]);
  });

  it("counts a new loss from itself, not from a reminder of weeks ago", () => {
    expect(remindedOf([page("lora-1")], after(-40_000), after(60))).toEqual([]);
  });

  it("goes on while a login form stands open, and stops for a page the owner stood down himself", () => {
    expect(remindedOf([page("form", { pausedAll: true, manualLoginPaused: true })], null, after(120))).toEqual(["form"]);
    expect(remindedOf([
      page("logged-in", { haltReason: null, haltAt: null, stopReason: null }),
      page("another-halt", { haltReason: "exit_ip_changed" }),
      page("paused", { pausedAll: true }),
      page("stopped", { ownerStopAt: after(1) }),
    ], null, after(600))).toEqual([]);
  });
});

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
