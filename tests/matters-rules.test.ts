import { describe, expect, it } from "vitest";

import type { SyncBlocksPage, SyncPagesResponse, TeamLedgerPayoutsResponse, TeamLedgerReportsResponse } from "@agency_hub_core/contracts";

import { isOfapiOffFailure } from "../apps/dashboard/src/lib/failures.ts";
import { engineStatusState } from "../apps/dashboard/src/pages/settings/engine/engineDisplay.ts";
import { enginePageStatus } from "../apps/dashboard/src/pages/settings/engine/enginePageSummary.ts";
import {
  failureItems,
  isOfapiOffIncident,
  loginPageLabels,
  paidDayChangeItems,
  reportPostItems,
  reportQuestionsWindow,
  publicationItems,
} from "../apps/runtime/src/services/matters-mirror.ts";
import { contentopsAddress, contentScreenOf, pageOf, postOf } from "../apps/runtime/src/services/content-screens-moved.ts";
import { offTeamItem } from "../apps/runtime/src/services/matter-checks.ts";
import type { PeopleCheckSnapshot } from "@agency_hub_core/db";

// The mirror of «Ждут вас» (package D) holds the rules of what waits. Two of
// them still have a twin in the console — «Публикации» says which Fansly pages
// need a login, «Сбои» greys the failures of the switched-off OnlyFans API —
// and a twin that drifts is two screens that disagree in silence: each runs
// here beside the mirror's on the same answers. The reports' rules are the
// mirror's alone, pinned on fixed answers.

const stop = (by: string[], reason = "page_hold") => ({ reason, by, resources: [], until: null });
const block = (stops: ReturnType<typeof stop>[] = []) => ({ state: "engine", engine: { stopped: stops.length > 0 ? "some" : "none", stops, paused: false } });
const idle = { state: "legacy" };
function page(label: string, platform: string, blocks: Partial<Record<string, unknown>> = {}): SyncBlocksPage {
  const all = { connection: idle, financials: idle, audience: idle, messages_live: idle, messages_history: idle, ...blocks };
  return { pageId: 1, pageLabel: label, platform, blocks: all } as unknown as SyncBlocksPage;
}
function status(label: string, mode: string, login: boolean | null): SyncPagesResponse["pages"][number] {
  return {
    pageLabel: label, mode, owner: { running: true, heartbeatAt: null }, holds: { page: null },
    ...(login === null ? {} : { browser: { login: { needed: login, why: login ? "login_required" : null }, proxy: { problem: null } } }),
  } as unknown as SyncPagesResponse["pages"][number];
}

describe("the matters mirror keeps the screens' rules", () => {
  it("finds the same Fansly pages that need a login as the console", () => {
    const blocks = [
      page("signed-out", "fansly"),
      page("refused", "fansly", { connection: block([stop(["auth"])]) }),
      page("other-account", "fansly", { messages_live: block([stop(["identity_mismatch"])]) }),
      page("network", "fansly", { financials: block([stop(["network"])]) }),
      page("paused", "fansly", { audience: block([stop(["page"], "paused")]) }),
      page("handover-login", "fansly"),
      page("off-login", "fansly"),
      page("fine", "fansly", { connection: block() }),
      page("onlyfans", "onlyfans", { connection: block([stop(["auth"])]) }),
    ];
    const engine = [
      status("signed-out", "live", true),
      status("refused", "live", false),
      status("handover-login", "handover", true),
      status("off-login", "off", true),
      status("fine", "live", false),
    ];
    const screen = blocks
      .filter((one) => one.platform === "fansly")
      .filter((one) => enginePageStatus(one, engineStatusState(engine.find((candidate) => candidate.pageLabel === one.pageLabel))).kind === "login")
      .map((one) => one.pageLabel);
    expect(loginPageLabels(blocks, engine)).toEqual(screen);
    expect(screen).toEqual(["signed-out", "refused", "other-account", "handover-login"]);
  });

  it("leaves out the same failures of the switched-off OnlyFans API", () => {
    const incidents = [
      { kind: "ofapi_auth", platform: null, incidentKey: "ofapi_auth:global" },
      { kind: "ofapi_platform_notice", platform: "onlyfans", incidentKey: "ofapi_platform_notice:8" },
      { kind: "ofapi_chargebacks_reconcile_failed", platform: null, incidentKey: "ofapi_chargebacks_reconcile_failed:global" },
      { kind: "read_gateway_capture", platform: "onlyfans", incidentKey: "read_gateway_capture:9:collection_stale" },
      { kind: "chatspace_tab", platform: "onlyfans", incidentKey: "chatspace_tab:9:silent" },
      { kind: "golden_signal_lag", platform: null, incidentKey: "golden_signal_lag:global:ofapi_delivery_history_age" },
      { kind: "fansly_sync_engine", platform: "fansly", incidentKey: "fansly_sync_engine:10:page_stopped" },
      { kind: "db_disk_usage", platform: null, incidentKey: "db_disk_usage:global" },
    ] as const;
    for (const incident of incidents) {
      expect(isOfapiOffIncident(incident), incident.incidentKey).toBe(isOfapiOffFailure(incident as never));
    }
    // The chargebacks reconcile still runs on the API's key: its failure waits for a person on both screens.
    expect(isOfapiOffIncident(incidents[2])).toBe(false);
  });

  it("asks the ledger about the posts and changed days of the last 31 Moscow days, today included", () => {
    expect(reportQuestionsWindow("2026-11-12")).toEqual({ from: "2026-10-13", to: "2026-11-12" });
    expect(reportQuestionsWindow("2026-03-01")).toEqual({ from: "2026-01-30", to: "2026-03-01" });
    const post = (id: number, blocking: boolean, reportDate: string | null, postedAt: string, labels: Array<string | null>) => ({
      id, blocking, reportDate, postedAt, flags: blocking ? ["unknown_author"] : ["duplicate"], totalMills: 1000, link: null,
      pages: labels.map((pageLabel) => ({ name: "x", pageLabel, inShift: true, amountMills: 500 })),
    });
    const reports = {
      posts: [
        post(1, true, "2026-11-10", "2026-11-10T20:00:00Z", ["page-a"]),
        post(2, true, "2026-11-08", "2026-11-09T01:00:00Z", ["page-a", "page-b"]),
        post(3, false, "2026-11-11", "2026-11-11T20:00:00Z", []),
        // No date read: the Moscow day it was posted (21:30 UTC on the 8th is the 9th in Moscow).
        post(4, true, null, "2026-11-08T21:30:00Z", [null]),
        post(5, true, null, "2026-11-08T20:30:00Z", []),
      ],
    } as unknown as TeamLedgerReportsResponse;
    const payouts = {
      reportsFrom: "2026-11-09",
      people: [
        { slug: "a", name: "A", hubUser: { userId: 3, username: "a" }, pendingChanges: [{ id: 7, day: "2026-11-01", model: "m", postedMills: 1, newMills: 2, reason: "" }] },
        { slug: "b", name: "B", hubUser: null, pendingChanges: [] },
      ],
    } as unknown as TeamLedgerPayoutsResponse;
    // The blocking posts of the days the reports accrue from (the 9th on): the 10th's, and the one with no date
    // posted on the Moscow 9th. A post's pages are its account lines Hub knows.
    const posts = reportPostItems(reports, payouts);
    expect(posts.map((item) => Number(item.object!.id))).toEqual([1, 4]);
    expect(posts.map((item) => item.pageLabels)).toEqual([["page-a"], []]);
    expect(reportPostItems(reports, { reportsFrom: null } as never)).toEqual([]);
    expect(paidDayChangeItems(payouts).map((item) => Number(item.object!.id))).toEqual([7]);
  });

  it("links a post to approve or to check to its card in ContentOps, on its page's model, through Hub's hop", () => {
    const post = { id: 5101, pageLabel: "mia-1", kind: "subscriber_post", publishAt: "2026-11-15T12:00:00.000Z", version: 1 };
    for (const [kind, status] of [["publication.draft", "draft"], ["publication.unknown", "unknown"]] as const) {
      const [item] = publicationItems(kind, [post]);
      const moved = contentScreenOf(item!.link!);
      expect(moved, item!.link!).not.toBeNull();
      const next = new URL(contentopsAddress(moved!, "mia", "https://contentops.example")).searchParams.get("next");
      expect(next).toBe(`/hub/publications?model=mia&page=mia-1&status=${status}&window=all&post=5101`);
      expect(pageOf(moved!.search)).toBe("mia-1");
      expect(postOf(moved!.search)).toBe(5101);
    }
  });
});

describe("a post's matters wait for the content manager of its page (products plan C4)", () => {
  const post = { id: 49, pageLabel: "test-1", kind: "wall_post", publishAt: "2026-11-16T20:00:00.000Z", version: 1 };
  it("a draft and an unknown outcome: hers when the page has one, the owner's otherwise", () => {
    const managerOf = new Map([["test-1", 77]]);
    expect(publicationItems("publication.draft", [post], managerOf)[0]?.owner).toEqual({ userId: 77 });
    expect(publicationItems("publication.unknown", [post], managerOf)[0]?.owner).toEqual({ userId: 77 });
    expect(publicationItems("publication.draft", [{ ...post, pageLabel: "lora-1" }], managerOf)[0]?.owner).toBeUndefined();
  });

  it("«не вышел» stays the owner's: only he can close that latch (round 2, N10); she sees the post in «Публикации»", () => {
    const incident = { id: 5, incidentKey: "k", kind: "publication_not_published", pageLabel: "test-1", platform: "fansly", openedAt: new Date() };
    const [notOut, other] = failureItems([incident, { ...incident, id: 6, kind: "auth_blocked" }], { loginPages: new Set(), ofapiOff: false });
    expect(notOut?.owner).toBeUndefined();
    expect(other?.owner).toBeUndefined();
  });
});

describe("the ChatSpace tab signed out of OnlyMonster", () => {
  it("says so in plain words and leads straight to the tab's screen; its other latches stay «Сбои»", () => {
    const base = { kind: "chatspace_tab", pageLabel: null, platform: null, openedAt: new Date("2026-12-03T10:00:00Z") };
    const [signedOut, silent] = failureItems([
      { ...base, id: 167, incidentKey: "chatspace_tab:global:signed_out" },
      { ...base, id: 168, incidentKey: "chatspace_tab:global:silent" },
    ], { loginPages: new Set(), ofapiOff: true });
    expect(signedOut).toMatchObject({ title: "Серверная вкладка ChatSpace разлогинена в OnlyMonster", link: "/api/v1/chatspace-browser/screen" });
    expect(signedOut?.evidence.incidentKey).toBe("chatspace_tab:global:signed_out");
    expect(silent).toMatchObject({ title: "Вкладка ChatSpace на сервере", link: "/system/failures?page=all" });
  });
});

describe("the teams' gaps of the people registry", () => {
  // The database takes a reason key only as «kind:…» (matters_reason_key_check): a bare kind was refused on every
  // pass, so the matter never opened.
  it("opens one matter under a reason key of its kind", () => {
    const now = new Date("2026-11-19T12:00:00Z");
    const snapshot = {
      pages: [
        { id: 10, label: "a-of", modelId: 1, modelName: "A" },
        { id: 20, label: "b-of", modelId: 2, modelName: "B" },
      ],
      logins: [{ userId: 7, personId: 70 }],
      people: [{ id: 70, kind: "human", state: "working", role: "chatter", code: "p70", displayName: "P" }],
      workingPages: new Map([[70, [10]]]),
      lastInput: new Map([["7:20", new Date("2026-11-18T12:00:00Z")]]),
    } as unknown as PeopleCheckSnapshot;
    const item = offTeamItem(snapshot, now);
    expect(item?.key.startsWith("people.off_team:")).toBe(true);
  });
});
