import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { FanPulseList } from "@agency_hub_core/contracts";
import { setConfigOverride } from "@agency_hub_core/db";
import { FAN_PULSE_QUEUES, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { fanPulseListCheck } from "../apps/runtime/src/services/workboard-compare/rows/fanPulseList.ts";
import { fanPulsePagesCheck } from "../apps/runtime/src/services/workboard-compare/rows/fanPulsePages.ts";
import { fanPulsePreviewsCheck } from "../apps/runtime/src/services/workboard-compare/rows/fanPulsePreviews.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { PulseFans, type PulseFanName } from "./helpers/workboard-pulse.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WaitingTeams, type WaitingLogin } from "./helpers/workboard-waiting.ts";

// The rows of «Пульс»: a fan of a page is one row for everybody, and says to each reader what the old read says to them. A
// message moves the row of its chat at once, the fifth chat of one text the rows of the four before it, the clock the rest.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every tracked column of thirty tables is changed, one at a time: minutes, not seconds. */
const TOUCH_TIMEOUT_MS = 600_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-12-14T09:30:30Z");
const KINDS = ["page", "burst", "presence", "pulse", "pulsePage"];
const CHECKS = [fanPulseListCheck, fanPulsePagesCheck, fanPulsePreviewsCheck];
const FIVE = ["alex", "ben", "cole", "dan", "eve"] as const;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let teams: WaitingTeams;
let fans: PulseFans;
let bench: RowsBench;

const benchOf = (...kinds: string[]) => {
  const made = new RowsBench(testDb!.pool, WB_KINDS.filter((kind) => kinds.includes(kind.kind)));
  made.now = NOW;
  return made;
};
const viewerOf = async (login: WaitingLogin) => wbViewerOf(app, await teams.reader(login));
/** The fans of Mia's first page as this reader has them. */
async function fansOf(login: WaitingLogin): Promise<Record<PulseFanName, WireRow<"pulse">["x"]>> {
  await bench.settle();
  const rows = await bench.rows(await viewerOf(login), "pulse") as WireRow<"pulse">[];
  const names = new Map(Object.entries(fans.fans).map(([name, id]) => [id, name]));
  return Object.fromEntries(rows.filter((row) => row.p === fans.pages["mia-1"]).map((row) => [names.get(row.x.member)!, row.x])) as Record<PulseFanName, WireRow<"pulse">["x"]>;
}
/** The rows and the old reads of the bench's moment are asked the same, for every kind of reader. */
async function sayTheSame(): Promise<void> {
  await bench.settle();
  const boss = await teams.reader("boss");
  const readers = [boss, ...await Promise.all((["lena", "anna", "anna2", "carl", "boris"] as const).map((login) => teams.reader(login))), await previewPrincipal(app, boss, teams.users.anna)];
  for (const principal of readers) {
    const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 1, now: bench.now }), CHECKS);
    expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), `${principal.user.username} at ${bench.now.toISOString()}`)
      .toEqual(["fanPulseList", "fanPulsePages", "fanPulsePreviews"].map((operation) => ({ operation, unanswered: 0, differs: [], errors: [] })));
  }
  expect(await bench.failed()).toEqual([]);
}
/** What the last lines of the five chats are taken for. */
const lastOfFive = async () => {
  const rows = await fansOf("lena");
  return FIVE.map((name) => rows[name].last?.kind);
};

describe("the rows of «Пульс»", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    teams = await WaitingTeams.found(app);
    fans = await PulseFans.found(teams, NOW);
    bench = benchOf(...KINDS);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    expect(await benchOf("burst", "pulse").touch("pulse")).toMatchObject({
      missed: [], unseeded: [], unlisted: [], idle: [],
      // Nobody writes an object of nothing there, and the old read fails of it just as well.
      broken: ["fan_pulse_reviews.assessment", "message_archive.media_metadata"],
    });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("learn of a mailing, of the pages and of what is added up", async (context) => {
    if (!testDb) return context.skip();
    expect(await benchOf("burst").touch("burst")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await benchOf("presence").touch("presence")).toMatchObject({
      // By the clock, like the moments themselves: every five minutes.
      missed: ["page_fans.platform_account_id", "page_fans (delete)", "page_fans.fan_id"], unseeded: [], unlisted: [], idle: [], broken: [],
    });
    const added = ["pages", "fan_spend_lifetime", "custom_orders", "fan_pulse_dates"];
    expect(await benchOf("burst", "pulse", "pulsePage").touch("pulsePage", { only: added })).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    await sayTheSame();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const of = (group: string, ...fields: string[]) => fields.map((field) => `${group}.${field}`);
    const pulse = [
      ...of("access", "attemptedAt", "issue", "missingSince", "publicCheckedAt", "signal", "signalAt"), "historyPaused", "stopAt",
      "account", "acknowledged", "acknowledgedAt", "answered", "attempts", "author", "caution", "checkedAt", "conversation", "cue", "daily[]", "dispatch", "dispatchedAt", "dispatchedBy",
      "gaps[]", "grossMills", "handle", "hasChat", "important", "lane", "lastByMe", "lastIn", "lastOut", "lastPaid", "lastQuestion", "lastTaskAt", "lastTip", "median", "member", "name", "needsAttention",
      "nextCheck", "partial", "payMedian", "personalMessages", "personalQuestions", "reason", "recentReturn", "reconnect", "ref", "reminder", "restarts", "reviewAt", "score", "shift", "signal", "subscribed",
      "supportAt", "tipReplyAt", "topic", "topicAt", "verifiedTopic", "version", "window",
      "contact", ...of("contact", "attempts", "days", "group", "interval", "since", "stage"), "fundraiser", ...of("fundraiser", "afterDialogue", "at", "by", "similarTask"),
      "last", ...of("last", "at", "kind", "media", "sender", "text"), "otherContact", ...of("otherContact", "at", "author", "pageLabel"), "queue", ...of("queue", "by", "leased", "mine", "name"),
      ...of("queue.timing", "addedAt", "endsAt", "notBefore", "paused"),
      ...of("metrics", "active28", "baseDays", "careDays", "contactDays", "days", "declining", "earlyDays", "hour", "hourHits", "lastPurchase", "lastTipMills", "payDays", "payDrop", "payThreshold", "pendingSince",
        "prior30Mills", "regular", "replyHours", "returnGapHours", "spend30Mills", "startDays", "starts[]", "tip7Mills", "upper", "usualReplyMinutes"),
      "review", ...of("review", "at", "caution", "changed", "disposition", "expired", "guarded", "scope"), ...of("review.checkpoint", "at", "author", "fan", "first", "fundraiser", "outcome", "prior", "team"),
      "teamDate", ...of("teamDate", "revision", "schedule.day", "schedule.purpose"),
    ].sort();
    const trial = (group: string) => of(group, "attempts", "members", "replies");
    const page = [
      "awards", "chats", "fans", "legacy", "legacyTotal", "loaded", "service", "skipped.active[]", "skipped.legacy[]", "tiers[].total", "tiers[].unavailable", "total", "visibleChats", "zero",
      ...of("counts", ...FAN_PULSE_QUEUES), ...of("calibration", "cut", "excluded", "from", "sunday", "until"), ...["frequent", "occasional", "sparse"].flatMap((pace) => trial(`calibration.restarts.${pace}`)),
      "calibration.windows[].group", ...["after", "before", "total"].flatMap((part) => trial(`calibration.windows[].${part}`)),
      ...of("calibration.weeks[]", "early[]", "fans", "fixed3[]", "fixed7[]", "observations", "personal[]", "pulse[]", "silent"),
      ...of("calibration.paymentTests[]", "days", "earlier", "earlierFirst", "fanFirst", "later", "laterFirst", "members", "paid", "periods", "quiet", "replied", "teamFirst", "tied", "turns"),
    ].sort();
    const seen = { pulse, pulsePage: page, presence: ["*"], burst: [] };
    // Exercise both optional fields on the page all three readers have. Never send the thread metadata itself.
    const hide = (hidden: boolean) => teams.query(`update page_dm_threads set is_visible=not $3,
      metadata=case when $3 then '{"messageSyncExcludedReason":"test"}'::jsonb else '{}'::jsonb end
      where platform_account_id=$1 and fan_id=$2`, [fans.pages["mia-1"], fans.fans.eve, hidden]);
    await hide(true);
    try {
      expect((await fansOf("carl")).eve).toMatchObject({ historyPaused: true, access: { issue: "hidden" }, shift: false });
      for (const login of ["boss", "lena", "anna"] as const) {
        const viewer = await viewerOf(login);
        for (const kind of ["pulse", "pulsePage", "presence", "burst"] as const) expect(wirePaths(await bench.rows(viewer, kind)), `${login}: ${kind}`).toEqual(seen[kind]);
      }
    } finally {
      await hide(false);
    }
    const restored = (await fansOf("carl")).eve;
    expect(restored.historyPaused).toBeUndefined();
    expect(restored.access).toBeUndefined();
    // Carl has one page of the three, and nothing says there are others; Boris none of them.
    const carl = await bench.rows(await viewerOf("carl"), "pulse", "pulsePage", "presence");
    expect([...new Set(carl.map((row) => row.p))]).toEqual([fans.pages["mia-1"]]);
    expect(JSON.stringify(carl)).not.toMatch(/mia-2|mia-of|by name.{0,40}pageLabel/);
    expect(wirePaths(carl.filter((row) => row.k === "pulse")).filter((path) => path.startsWith("otherContact"))).toEqual(["otherContact"]);
    expect(await bench.rows(await viewerOf("boris"), "pulse", "burst")).toEqual([]);
  });

  it("have a Fansly message at once, an OnlyFans one with the archive, and nothing new when the archive has it too", async (context) => {
    if (!testDb) return context.skip();
    const at = fans.ago(0.1);
    await fans.insert("dm_live_messages", {
      page_id: fans.pages["mia-1"], platform_message_id: "600100", platform_conversation_id: fans.chat("mia-1", "alex"), sender_platform_user_id: fans.refOf("alex"), is_sent_by_page: false,
      created_at: at, content: "I passed!", message_type: 1, source_received_at: at, decoder_version: 1,
    });
    const { alex } = await fansOf("carl");
    expect(alex).toMatchObject({ lane: "answer", lastIn: at.toISOString(), last: { kind: "fan", text: "I passed!" } });
    await fans.say("mia-1", "alex", at, { text: "I passed!", ref: "600100" });
    await teams.query("update dm_live_messages set confirmed_at=$1, confirm_outcome='match', confirm_source='message_archive' where platform_message_id='600100'", [NOW]);
    expect((await fansOf("carl")).alex).toEqual(alex);
    await teams.query("delete from message_archive where message_ref='600100'");
    await teams.query("delete from dm_live_messages where platform_message_id='600100'");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("take one text to five chats of an hour for a mailing, and four for letters", async (context) => {
    if (!testDb) return context.skip();
    const hour = Math.floor(NOW.getTime() / HOUR) * HOUR;
    const send = async (from: number, names: readonly PulseFanName[], text: string, more: { type?: number } = {}) => {
      const sent: string[] = [];
      for (const [i, name] of names.entries()) sent.push(await fans.say("mia-1", name, new Date(from + i * 60_000), { text, by: "lena", ...more }));
      return sent;
    };
    const take = (refs: string[]) => teams.query("delete from message_archive where message_ref = any($1)", [refs]);

    const four = await send(hour, FIVE.slice(0, 4), "A letter to you");
    expect((await lastOfFive()).slice(0, 4)).toEqual(["us", "us", "us", "us"]);
    // The fifth makes the four before it a mailing, though nothing of theirs has changed.
    const [fifth] = await send(hour + 300_000, ["eve"], "A letter to you");
    expect(await lastOfFive()).toEqual(["mass", "mass", "mass", "mass", "mass"]);
    // One taken back: four again. It counts as itself no more.
    await teams.query("update message_archive set deleted_at=$2 where message_ref=$1", [fifth, NOW]);
    expect(await lastOfFive()).toEqual(["us", "us", "us", "us", "deleted"]);
    // One the platform itself calls a mailing is one, and is no fifth.
    await teams.query("update message_archive set deleted_at=null, message_type=2 where message_ref=$1", [fifth]);
    expect(await lastOfFive()).toEqual(["us", "us", "us", "us", "mass"]);
    await teams.query("update message_archive set message_type=1 where message_ref=$1", [fifth]);
    expect(await lastOfFive()).toEqual(["mass", "mass", "mass", "mass", "mass"]);
    // The next clock hour is another one.
    await teams.query("update message_archive set occurred_at=$2 where message_ref=$1", [fifth, new Date(hour - 1000)]);
    expect((await lastOfFive()).slice(0, 4)).toEqual(["us", "us", "us", "us"]);
    // The fifth may be on the socket alone.
    await take([fifth!]);
    await fans.insert("dm_live_messages", {
      page_id: fans.pages["mia-1"], platform_message_id: "600200", platform_conversation_id: fans.chat("mia-1", "eve"), sender_platform_user_id: "9001", is_sent_by_page: true,
      created_at: new Date(hour + 300_000), content: "A letter to you", message_type: 1, source_received_at: NOW, decoder_version: 1,
    });
    expect(await lastOfFive()).toEqual(["mass", "mass", "mass", "mass", "mass"]);
    await teams.query("delete from dm_live_messages where platform_message_id='600200'");
    await take(four);
    await bench.settle();
    expect(await bench.stale("pulse")).toEqual([]);
    expect(await bench.stale("burst")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tell each their own of one row, and turn by the clock", async (context) => {
    if (!testDb) return context.skip();
    const [anna, carl] = [await fansOf("anna"), await fansOf("carl")];
    // Lena wrote to Alex from the other page: whoever works both hears of it.
    expect(anna.alex).toMatchObject({ otherContact: { author: "lena by name", pageLabel: "mia-2", at: fans.ago(50).toISOString() } });
    expect(carl.alex).toMatchObject({ otherContact: null });
    expect(anna.alex.version).not.toBe(carl.alex.version);
    // What Anna sent under her other login is hers, and so is the task in that hand.
    expect(anna.ben).toMatchObject({ lastByMe: fans.ago(299).toISOString(), queue: { mine: true, by: "anna by name", leased: true } });
    expect(carl.ben).toMatchObject({ lastByMe: null, queue: { mine: false, by: "anna by name", leased: true } });
    // The bench's clock only goes on. The lease of a chat is over, then the task's: it is Carl's now, and nobody changed anything;
    // then the quarantine, the day, the hold.
    for (const hours of [1, 2.01, 4, 14, 31]) {
      bench.now = new Date(NOW.getTime() + hours * HOUR);
      await sayTheSame();
      if (hours < 2) continue;
      expect((await fansOf("carl")).ben.queue).toMatchObject({ mine: true, by: "carl by name", leased: false });
      expect((await fansOf("anna")).ben.queue).toMatchObject({ mine: false });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answer the screen's reads, whole and in parts, and leave the owner his thirty days", async (context) => {
    if (!testDb) return context.skip();
    // The server's own clock from here on.
    bench.now = new Date();
    await bench.settle();
    const old = await fanPulseListCheck.old(app, await teams.reader("anna"), { pageLabel: "mia-1" }, bench.now) as Pick<FanPulseList, "rows">;
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    try {
      const get = async (login: WaitingLogin, url: string) => server.inject({ method: "GET", url: `/api/v1/fan-pulse${url}`, headers: { cookie: await teams.cookie(server, login) } });
      const decided = (rows: FanPulseList["rows"]) => rows.map(({ member, lane, reason, version, rank }) => ({ member, lane, reason, version, rank }));
      expect(decided((await get("anna", "/mia-1")).json<FanPulseList>().rows)).toEqual(decided(old.rows));
      for (const login of ["anna", "boss"] as const) {
        const walked: number[] = [];
        let cursor = "";
        do {
          const part = (await get(login, `/mia-1?queue=all&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json<FanPulseList>();
          expect(part).toMatchObject({ matched: 5, queue: "all" });
          walked.push(...part.rows.map((row) => row.member));
          cursor = part.next ?? "";
        } while (cursor !== "");
        expect([...walked].sort((a, b) => a - b)).toEqual(old.rows.filter((row) => row.account === "seen").map((row) => row.member).sort((a, b) => a - b));
      }
      expect((await get("boss", "/mia-1")).json<FanPulseList>().calibration).toHaveProperty("reach");
      expect((await get("anna", "/mia-1")).json<FanPulseList>().calibration).not.toHaveProperty("reach");
      const previews = (await get("carl", `/mia-1/previews?members=${fans.fans.alex},${fans.fans.ben}`)).json<{ messages: { member: number }[] }>();
      expect(previews.messages.map((one) => one.member).sort((a, b) => a - b)).toEqual([fans.fans.alex, fans.fans.ben]);
      expect((await get("carl", "")).json<{ pages: { pageLabel: string }[] }>().pages.map((one) => one.pageLabel)).toEqual(["mia-1"]);
      for (const url of ["/mia-2", "/mia-2/previews?members=1", "/nowhere"]) expect((await get("carl", url)).statusCode, url).toBe(404);
    } finally {
      await server.close();
      await setConfigOverride(app.db, { key: "workboardRows", value: "off", userId: null, groupId: randomUUID() });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
