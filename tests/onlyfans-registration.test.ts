import { describe, expect, it } from "vitest";

import { parseOfapiSubscriptionPayload } from "../apps/runtime/src/services/ofapi-subscription-projection.ts";
import {
  atBackfillStage,
  formatOnlyfansRegistrationBackfillError,
  joinDatesFromChatsItems,
  joinDatesFromGatewayCapture,
  joinDatesFromJournaledUsersList,
  joinDatesFromWebhookEnvelope,
  OnlyfansJoinDateCollector,
} from "../apps/runtime/src/services/onlyfans-registration-backfill.ts";
import { onlyfansRegistrationFindings } from "../apps/runtime/src/services/onlyfans-registration-watch.ts";
import {
  buildOnlyfansCalibration,
  classifyOnlyfansJoinDates,
  isOnlyfansRegistrationUid,
  joinDatesFromUsersList,
  onlyfansRegistrationOf,
  parseOnlyfansJoinDate,
  type OnlyfansCalibration,
} from "../apps/runtime/src/services/onlyfans-registration.ts";
import { parseOfapiChatSummary } from "../apps/runtime/src/services/sync/ofapi-dm-sync.ts";

// «Регистрация» on OnlyFans: the day OnlyFans told (joinDate) bound to the user object it sits on, and the estimate
// from the account's number between the nearest known days, clamped by the envelope of later accounts' activity, the
// fan's own activity on the page and today; the watch's matters; the backfill's readers of the archive.

const NOW = new Date("2026-12-05T12:00:00Z");
const DAY_MS = 86_400_000;
const d = (day: string) => new Date(`${day}T00:00:00Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (day: string, days: number) => iso(new Date(d(day).getTime() + days * DAY_MS));
const anchor = (uid: number, day: string) => ({ platformUserId: String(uid), createdAtExternal: d(day) });
const sign = (uid: number, at: string) => ({ platformUserId: String(uid), earliestAt: new Date(at) });
const calibrate = (
  anchors: Array<ReturnType<typeof anchor>>,
  activity: Array<ReturnType<typeof sign>> = [],
  now = NOW,
) => buildOnlyfansCalibration({ anchors, activity, now });
const estimate = (uid: number, calibration: OnlyfansCalibration | null, over: Partial<Parameters<typeof onlyfansRegistrationOf>[0]> = {}) =>
  onlyfansRegistrationOf({
    platformUserId: String(uid), exactAt: null, pageFanKnown: false, pageActivityAt: null, calibration, now: NOW, ...over,
  });

describe("joinDate as OnlyFans tells it", () => {
  it("reads a real calendar day by UTC and refuses anything else", () => {
    expect(parseOnlyfansJoinDate("2023-03-14T00:00:00+00:00", NOW)).toEqual(d("2023-03-14"));
    expect(parseOnlyfansJoinDate("2023-03-14", NOW)).toEqual(d("2023-03-14"));
    expect(parseOnlyfansJoinDate("2023-03-14T00:00:00.000Z", NOW)).toEqual(d("2023-03-14"));
    expect(parseOnlyfansJoinDate("2023-03-14 00:00:00", NOW)).toEqual(d("2023-03-14"));
    // A moment is read by its UTC day, whatever its offset.
    expect(parseOnlyfansJoinDate("2023-03-14T23:30:00-05:00", NOW)).toEqual(d("2023-03-15"));
    expect(parseOnlyfansJoinDate("2016-01-01T00:00:00+00:00", NOW)).toEqual(d("2016-01-01"));
    // Tomorrow is a day from now at most; the day after is not.
    expect(parseOnlyfansJoinDate("2026-12-06", NOW)).toEqual(d("2026-12-06"));
    for (const bad of [
      "2023-02-30T00:00:00+00:00", "2023-13-01", "2023-03-14T25:00:00Z", "2015-12-31T00:00:00+00:00", "2026-12-07",
      "2023-03-14T10:00:00+01:99", "2023-03-14T10:00:00+15:00",
      "garbage", "", 1678752000, null, undefined, { date: "2023-03-14" },
    ]) {
      expect(parseOnlyfansJoinDate(bad, NOW), String(bad)).toBeNull();
    }
  });

  it("takes only OnlyFans account numbers", () => {
    expect(isOnlyfansRegistrationUid("518000002")).toBe(true);
    expect(isOnlyfansRegistrationUid("4200")).toBe(true);
    for (const bad of ["999000000001", "0123", "12345678901", "-5", "12a", "", "1e9"]) {
      expect(isOnlyfansRegistrationUid(bad), bad).toBe(false);
    }
  });

  it("binds a users/list profile to its own key, of the ids asked, a deleted account's stub included", () => {
    const body = {
      data: {
        101: { id: 101, username: "fan", joinDate: "2024-01-02T00:00:00+00:00" },
        102: { id: 102, username: "", isDeleted: true, joinDate: "2019-05-06T00:00:00+00:00" },
        103: { id: 999, username: "other", joinDate: "2020-01-01T00:00:00+00:00" },
        104: { id: 104, username: "notasked", joinDate: "2021-01-01T00:00:00+00:00" },
        105: { id: 105, username: "nodate" },
      },
    };
    expect(joinDatesFromUsersList(body, ["101", "102", "103", "105"], NOW))
      .toEqual(new Map([["101", d("2024-01-02")], ["102", d("2019-05-06")]]));
    expect(joinDatesFromUsersList({ data: [] }, null, NOW)).toEqual(new Map());
  });

  it("the chats list's day is the fan object's own, never the last message's sender's", () => {
    const summary = parseOfapiChatSummary({
      fan: { id: 5, username: "fan", joinDate: "2024-01-02T00:00:00+00:00" },
      lastMessage: { id: 9, createdAt: "2026-12-01T10:00:00Z", fromUser: { id: 77, joinDate: "2017-01-01T00:00:00+00:00" } },
    });
    expect(summary?.joinDate).toEqual(d("2024-01-02"));
    const without = parseOfapiChatSummary({
      fan: { id: 5, username: "fan" },
      lastMessage: { id: 9, createdAt: "2026-12-01T10:00:00Z", fromUser: { id: 5, joinDate: "2017-01-01T00:00:00+00:00" } },
    });
    expect(without?.joinDate).toBeNull();
  });

  it("the expired subscription's day is payload.user's, never the top-level user_id's", () => {
    const parsed = parseOfapiSubscriptionPayload({
      user_id: 514000001,
      joinDate: "2018-01-01T00:00:00+00:00",
      user: { id: 42, username: "fan", joinDate: "2025-07-08T00:00:00+00:00" },
    });
    expect(parsed).toMatchObject({ fanId: "42", joinDate: d("2025-07-08") });
    expect(parseOfapiSubscriptionPayload({ joinDate: "2018-01-01T00:00:00+00:00", user: { id: 42 } })?.joinDate).toBeNull();
  });
});

describe("the estimate by the account's number", () => {
  const curve = calibrate([anchor(1000, "2020-05-01"), anchor(1500, "2020-05-05"), anchor(2000, "2020-05-11")]);

  it("tells the stored day to the fan's own page, and never to a page the fan is not linked to", () => {
    expect(estimate(1500, curve, { exactAt: d("2020-05-05"), pageFanKnown: true })).toEqual({ kind: "exact", on: "2020-05-05" });
    // The exact day needs no calibration.
    expect(estimate(1500, null, { exactAt: d("2020-05-05"), pageFanKnown: true })).toEqual({ kind: "exact", on: "2020-05-05" });
    // Another page: from the neighbours alone, as if Hub knew nothing of the fan (its own day is no anchor of it).
    expect(estimate(1500, curve, { exactAt: d("2020-05-05"), pageFanKnown: false }))
      .toEqual({ kind: "estimate", on: "2020-05-06", notEarlier: "2020-05-01", notLater: "2020-05-11" });
  });

  it("interpolates between the neighbours; equal neighbours leave no width", () => {
    const line = calibrate([anchor(1000, "2020-01-01"), anchor(3000, "2020-01-21")]);
    expect(estimate(2000, line)).toEqual({ kind: "estimate", on: "2020-01-11", notEarlier: "2020-01-01", notLater: "2020-01-21" });
    const flat = calibrate([anchor(1000, "2021-06-01"), anchor(2000, "2021-06-01")]);
    expect(estimate(1500, flat)).toEqual({ kind: "estimate", on: "2021-06-01", notEarlier: "2021-06-01", notLater: "2021-06-01" });
  });

  it("stays within a day across the December 2021 jump (+5.46M numbers in a day)", () => {
    const jump = calibrate([
      anchor(199_800_000, "2021-12-24"), anchor(200_000_000, "2021-12-25"),
      anchor(205_460_000, "2021-12-26"), anchor(205_660_000, "2021-12-27"),
    ]);
    // Made on the 25th, late in the day's numbers; made on the 26th, early in them.
    for (const [uid, truth] of [[205_000_000, "2021-12-25"], [205_500_000, "2021-12-26"], [200_100_000, "2021-12-25"]] as const) {
      const answer = estimate(uid, jump);
      expect(answer?.kind).toBe("estimate");
      if (answer?.kind !== "estimate") continue;
      expect(Math.abs(d(answer.on).getTime() - d(truth).getTime()) / DAY_MS, String(uid)).toBeLessThanOrEqual(1);
      expect(answer.notEarlier! <= truth && truth <= answer.notLater, String(uid)).toBe(true);
    }
  });

  it("above the newest known number: the last 30 days' pace while fresh, the bounds alone once stale or without a pace", () => {
    // 1 000 numbers a day, the newest known day two days old.
    const fresh = calibrate(Array.from({ length: 40 }, (_, index) => anchor(100_000 + index * 1000, addDays("2026-10-25", index))));
    expect(estimate(139_000 + 1000, fresh)).toEqual({ kind: "estimate", on: "2026-12-04", notEarlier: "2026-12-03", notLater: "2026-12-05" });
    // The fan's own first sign on the page bounds it from above.
    expect(estimate(139_000 + 1600, fresh, { pageActivityAt: new Date("2026-12-04T09:00:00Z") }))
      .toEqual({ kind: "estimate", on: "2026-12-04", notEarlier: "2026-12-03", notLater: "2026-12-04" });
    // The newest known day 34 days old: no day is made up, the bounds alone.
    const stale = calibrate([anchor(100_000, "2026-10-01"), anchor(101_000, "2026-10-31"), anchor(102_000, "2026-11-01")]);
    expect(estimate(150_000, stale)).toEqual({ kind: "upper_bound", notEarlier: "2026-11-01", notLater: "2026-12-05" });
    expect(estimate(150_000, stale, { pageActivityAt: new Date("2026-11-20T08:00:00Z") }))
      .toEqual({ kind: "upper_bound", notEarlier: "2026-11-01", notLater: "2026-11-20" });
    // One known day alone gives no pace.
    expect(estimate(2000, calibrate([anchor(1000, "2026-12-03")])))
      .toEqual({ kind: "upper_bound", notEarlier: "2026-12-03", notLater: "2026-12-05" });
  });

  it("below the oldest known number: the bounds alone, no lower one", () => {
    const old = calibrate([anchor(10_000, "2017-01-01"), anchor(20_000, "2017-02-01")]);
    expect(estimate(5_000, old)).toEqual({ kind: "upper_bound", notEarlier: null, notLater: "2017-01-01" });
  });

  it("says nothing for a number no OnlyFans account has, without known days, or without a calibration", () => {
    expect(estimate(999_000_000_001, curve)).toBeNull();
    expect(onlyfansRegistrationOf({
      platformUserId: "0123", exactAt: d("2020-01-01"), pageFanKnown: true, pageActivityAt: null, calibration: curve, now: NOW,
    })).toBeNull();
    expect(estimate(1500, calibrate([]))).toBeNull();
    expect(estimate(1500, null)).toBeNull();
  });

  it("is clamped by a later account's first sign (U), and one broken sign cannot pull it down", () => {
    const anchors = [anchor(1000, "2026-10-01"), anchor(9000, "2026-10-30")];
    const clamped = calibrate(anchors, [sign(6000, "2026-10-10T08:00:00Z")]);
    expect(estimate(5000, clamped)).toEqual({ kind: "estimate", on: "2026-10-10", notEarlier: "2026-10-01", notLater: "2026-10-10" });
    // Before 2016, more than a day before the known day below it, after tomorrow: broken data, dropped.
    const poisoned = calibrate(anchors, [
      sign(6000, "2015-05-01T00:00:00Z"), sign(7000, "2026-09-01T00:00:00Z"), sign(8000, "2027-01-01T00:00:00Z"),
    ]);
    expect(poisoned.envelopeUids).toEqual([]);
    expect(estimate(5000, poisoned)).toEqual({ kind: "estimate", on: "2026-10-16", notEarlier: "2026-10-01", notLater: "2026-10-30" });
  });

  it("never clamps a fan by its own sign from the envelope (another page's), only by its sign on the asking page", () => {
    const anchors = [anchor(1000, "2026-10-01"), anchor(9000, "2026-10-30")];
    const own = calibrate(anchors, [sign(5000, "2026-10-05T08:00:00Z")]);
    expect(estimate(5000, own)).toEqual({ kind: "estimate", on: "2026-10-16", notEarlier: "2026-10-01", notLater: "2026-10-30" });
    expect(estimate(5000, own, { pageActivityAt: new Date("2026-10-05T08:00:00Z") }))
      .toEqual({ kind: "estimate", on: "2026-10-05", notEarlier: "2026-10-01", notLater: "2026-10-05" });
    // A page sign more than a day before the lower bound is broken data, ignored.
    expect(estimate(5000, own, { pageActivityAt: new Date("2026-09-20T08:00:00Z") }))
      .toEqual({ kind: "estimate", on: "2026-10-16", notEarlier: "2026-10-01", notLater: "2026-10-30" });
  });

  it("turns off when the known days do not grow with the numbers; the exact day is told all the same", () => {
    const severe = calibrate([anchor(1000, "2020-01-10"), anchor(2000, "2020-01-05"), anchor(3000, "2020-01-20")]);
    expect(severe).toMatchObject({ inversions: 1, severeInversions: 1, quarantined: true });
    // A cascade of one-day steps down is measured against the latest day before it: two days deep is severe.
    expect(calibrate([anchor(1000, "2020-01-10"), anchor(2000, "2020-01-09"), anchor(3000, "2020-01-08")]))
      .toMatchObject({ inversions: 2, severeInversions: 1, quarantined: true });
    expect(estimate(1500, severe)).toBeNull();
    expect(estimate(1500, severe, { exactAt: d("2020-01-07"), pageFanKnown: true })).toEqual({ kind: "exact", on: "2020-01-07" });
    // Up to three inversions of one day are tolerated; a fourth turns it off.
    const mild = (count: number) => calibrate(Array.from({ length: 12 }, (_, index) => (
      anchor(1000 + index * 100, addDays("2020-01-01", index * 2 - (index % 3 === 2 && index / 3 < count ? 3 : 0)))
    )));
    expect(mild(3)).toMatchObject({ inversions: 3, severeInversions: 0, quarantined: false });
    expect(mild(4)).toMatchObject({ inversions: 4, severeInversions: 0, quarantined: true });
  });

  it("as of a day, answers every newer account from the days known before it: within two days, never outside its corridor", () => {
    // A world: numbers made at a pace that changes every day (a deterministic draw), two accounts a day made known
    // before the cut, and the accounts made after it asked about the day they first show up on a page.
    let seed = 7;
    const draw = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const days: Array<{ day: string; from: number; to: number }> = [];
    let next = 400_000_000;
    for (let index = 0; index < 120; index += 1) {
      const pace = Math.round(150_000 + draw() * 100_000);
      days.push({ day: addDays("2026-08-07", index), from: next, to: next + pace - 1 });
      next += pace;
    }
    const cut = "2026-11-20";
    const known = days.filter((one) => one.day < cut).flatMap((one) => [
      anchor(Math.round(one.from + draw() * (one.to - one.from)), one.day),
      anchor(Math.round(one.from + draw() * (one.to - one.from)), one.day),
    ]);
    const asOf = new Date(`${cut}T12:00:00Z`);
    const calibration = calibrate(known, [], asOf);
    let worst = 0;
    for (const one of days.filter((entry) => entry.day >= addDays(cut, -10) && entry.day <= cut)) {
      const uid = Math.round(one.from + draw() * (one.to - one.from));
      const firstSign = new Date(d(one.day).getTime() + Math.round(draw() * 2 * DAY_MS));
      const answer = onlyfansRegistrationOf({
        platformUserId: String(uid), exactAt: null, pageFanKnown: false,
        pageActivityAt: firstSign.getTime() <= asOf.getTime() ? firstSign : null, calibration, now: asOf,
      });
      expect(answer, String(uid)).not.toBeNull();
      if (answer === null || answer.kind === "exact") continue;
      if (answer.kind === "estimate") worst = Math.max(worst, Math.abs(d(answer.on).getTime() - d(one.day).getTime()) / DAY_MS);
      expect((answer.notEarlier ?? "") <= one.day && one.day <= answer.notLater, `${uid} ${one.day} ${JSON.stringify(answer)}`).toBe(true);
    }
    expect(worst).toBeLessThanOrEqual(2);
  });
});

describe("what the writers log, and the watch", () => {
  it("tells new days from confirmed and differing ones", () => {
    const told = new Map([["1", d("2020-01-01")], ["2", d("2020-01-02")], ["3", d("2020-01-03")], ["4", d("2020-01-04")]]);
    const stored = new Map<string, Date | null>([["1", null], ["2", d("2020-01-02")], ["3", d("2020-02-03")]]);
    expect(classifyOnlyfansJoinDates({ told, stored })).toEqual({
      fresh: [{ platformUserId: "1", day: d("2020-01-01") }, { platformUserId: "4", day: d("2020-01-04") }],
      same: 1,
      differing: 1,
    });
  });

  it("opens the owner's matters for days out of order and for none new in three weeks, and none without cause", () => {
    const severe = calibrate([anchor(1000, "2026-12-01"), anchor(2000, "2026-11-20")]);
    expect(onlyfansRegistrationFindings(severe, NOW).map((one) => [one.key, one.owner, one.title, one.object, one.evidence])).toEqual([[
      "registration.of_order:onlyfans", { role: "owner" },
      "Оценка даты регистрации OnlyFans выключена: известные даты идут не по порядку номеров (1)",
      // A matter of no fan: counts only, never a fan's number or day (an erasure would not reach it).
      null, { anchors: 2, inversions: 1, severeInversions: 1, estimateOff: true },
    ]]);
    const stale = calibrate([anchor(1000, "2026-10-01"), anchor(2000, "2026-11-10")]);
    expect(onlyfansRegistrationFindings(stale, NOW)).toMatchObject([{
      key: "registration.of_stale:onlyfans", kind: "registration.of_stale", evidence: { newestOn: "2026-11-10", staleDays: 25 },
    }]);
    expect(onlyfansRegistrationFindings(calibrate([anchor(1000, "2026-11-20"), anchor(2000, "2026-12-03")]), NOW)).toEqual([]);
    expect(onlyfansRegistrationFindings(calibrate([]), NOW)).toEqual([]);
  });
});

describe("the backfill's readers of the archive", () => {
  const joinDate = "2024-01-02T00:00:00+00:00";

  it("reads the chats items' fans, a journaled account check and an expired subscription, each about itself", () => {
    expect(joinDatesFromChatsItems([
      { fan: { id: 1, joinDate } }, { fan: { id: "2" } }, { withUser: { id: 3, joinDate } },
      { fan: { id: "999000000001", joinDate } }, "junk",
    ], NOW)).toEqual([{ platformUserId: "1", day: d("2024-01-02") }]);
    expect(joinDatesFromJournaledUsersList({
      ofapiAccountId: "acct_x", userIds: ["1", "2"],
      body: { data: { 1: { id: 1, joinDate }, 3: { id: 3, joinDate } } },
    }, NOW)).toEqual([{ platformUserId: "1", day: d("2024-01-02") }]);
    expect(joinDatesFromWebhookEnvelope({ event: "subscriptions.expired", payload: { user_id: 5, user: { id: 6, joinDate } } }, NOW))
      .toEqual([{ platformUserId: "6", day: d("2024-01-02") }]);
    expect(joinDatesFromWebhookEnvelope({ event: "subscriptions.new", payload: { user: { id: 6, joinDate } } }, NOW)).toEqual([]);
  });

  it("reads a captured gateway answer by its path, and skips what is not JSON or not 2xx", () => {
    const capture = (pathname: string, body: unknown, status = 200) => ({
      request: { pathname },
      response: typeof body === "string"
        ? { status, headers: {}, body, bodyEncoding: "utf8" }
        : { status, headers: {}, body },
    });
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/chats", JSON.stringify({ data: [{ fan: { id: 7, joinDate } }] })), NOW))
      .toEqual([{ platformUserId: "7", day: d("2024-01-02") }]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/chats", { data: { list: [{ fan: { id: 8, joinDate } }] } }), NOW))
      .toEqual([{ platformUserId: "8", day: d("2024-01-02") }]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/users/list", { data: { 9: { id: 9, joinDate }, 10: { id: 11, joinDate } } }), NOW))
      .toEqual([{ platformUserId: "9", day: d("2024-01-02") }]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/users/FanName", { data: { id: 12, username: "fanname", joinDate } }), NOW))
      .toEqual([{ platformUserId: "12", day: d("2024-01-02") }]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/users/12", { data: { id: 12, username: "fanname", joinDate } }), NOW))
      .toEqual([{ platformUserId: "12", day: d("2024-01-02") }]);
    // Another profile than the one asked for, the page's own account, a refusal: nothing.
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/users/someone", { data: { id: 12, username: "fanname", joinDate } }), NOW)).toEqual([]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/me", { id: 13, joinDate }), NOW)).toEqual([]);
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/chats", { data: [{ fan: { id: 7, joinDate } }] }, 404), NOW)).toEqual([]);
    // A body that is no JSON, a path that cannot be decoded, no path: unreadable (counted), never a crash.
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/chats", "<html>nope</html>"), NOW)).toBeNull();
    expect(joinDatesFromGatewayCapture(capture("/acct_abc/users/%E0%A4%A", { data: { id: 12, joinDate } }), NOW)).toBeNull();
    expect(joinDatesFromGatewayCapture({ request: {}, response: { status: 200, body: "{}" } }, NOW)).toBeNull();
  });

  it("names only the step and the database's code of a failure, never the query's values", async () => {
    const failure = Object.assign(new Error("Failed query: update fans ... params: 300000001,2020-01-01T00:00:00.000Z"), {
      cause: Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
    });
    const caught = await atBackfillStage("sync_raw_payloads", () => Promise.reject(failure)).catch((error: unknown) => error);
    const printed = formatOnlyfansRegistrationBackfillError(caught);
    expect(printed).toContain("sync_raw_payloads");
    expect(printed).toContain("57014");
    expect(printed).not.toMatch(/300000001|2020-01-01|params|update fans/);
    expect(formatOnlyfansRegistrationBackfillError(failure)).not.toMatch(/300000001|2020-01-01|params/);
  });

  it("keeps one day per account and drops an account told two days", () => {
    const collector = new OnlyfansJoinDateCollector();
    collector.add({ platformUserId: "1", day: d("2020-01-01") });
    collector.add({ platformUserId: "1", day: d("2020-01-01") });
    collector.add({ platformUserId: "2", day: d("2020-01-01") });
    collector.add({ platformUserId: "2", day: d("2020-01-02") });
    collector.add({ platformUserId: "2", day: d("2020-01-01") });
    expect(collector.told).toBe(5);
    expect(collector.conflicting).toBe(1);
    expect(collector.consistent()).toEqual(new Map([["1", d("2020-01-01")]]));
  });
});
