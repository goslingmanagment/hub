
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { FanPulseHistory, FanPulseList } from "@agency_hub_core/contracts";
import { pulseConversation, pulseOlderIncoming, pulseOlderOutgoing, PULSE_TALK_DAYS, readDmLiveAhead } from "@agency_hub_core/db";
import { FAN_PULSE_QUEUES, PULSE_QUEUES, WB_PULSE_NAMED, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS, TOUCH_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { PULSE_NOW, PulseFans, type PulseFanName } from "./helpers/workboard-pulse.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WaitingTeams, type WaitingLogin } from "./helpers/workboard-waiting.ts";

// The rows of «Пульс»: a fan of a page is one row for everybody, and says to each reader what is so for them. A
// message moves the row of its chat at once, the fifth chat of one text the rows of the four before it, the clock the rest.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const HOUR = 3_600_000;
const NOW = PULSE_NOW;
const KINDS = ["page", "burst", "presence", "pulse", "pulsePage"];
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

  // That a fan's row learns of every change: wb-pulse-touch-1-of-3 and the others (helpers/workboard-touch-parts.ts).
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

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const of = (group: string, ...fields: string[]) => fields.map((field) => `${group}.${field}`);
    const turn = ["count", "last", "media", "question", "questions", "since"];
    const pulse = [
      ...of("access", "attemptedAt", "issue", "missingSince", "publicCheckedAt", "signal", "signalAt"), "historyPaused", "stopAt",
      "account", "acknowledged", "acknowledgedAt", "answered", "attempts", "author", "caution", "checkedAt", "conversation", "cue", "daily[]", "dispatch", "dispatchedAt", "dispatchedBy",
      "gaps[]", "grossMills", "handle", "hasChat", "important", "lane", "lastByMe", "lastIn", "lastOut", "lastPaid", "lastQuestion", "lastTaskAt", "lastTip", "median", "member", "name", "needsAttention",
      "nextCheck", "partial", "payMedian", "personalMessages", "personalQuestions", "reason", "recentReturn", "reconnect", "ref", "reminder", "restarts", "reviewAt", "score", "shift", "signal", "subscribed",
      "supportAt", "tail", "tipReplyAt", "topic", "topicAt", "verifiedTopic", "version", "window", "avatar",
      "contact", ...of("contact", "attempts", "days", "group", "interval", "since", "stage"), "fundraiser", ...of("fundraiser", "afterDialogue", "at", "by", "similarTask"),
      "last", ...of("last", "at", "kind", "media", "sender", "text"), "otherContact", ...of("otherContact", "at", "author", "pageLabel"), "queue", ...of("queue", "by", "leased", "mine", "name"),
      ...of("queue.timing", "addedAt", "endsAt", "notBefore", "paused"),
      ...of("reading", "asked.kind", "asked.match", "asked.ref", "attempts", "branches[]", "fan.greeting",
        "fundraiser", "gap", "gapReason", "latest", "nuances[]", "order", "other", "questions", "signature", "starts[]",
        "task.at", "task.ref", "task.question", "topic.kind", "topic.ref", "topic.since"),
      ...of("reading.branches[]", "pageLabel", "at", "side"),
      ...of("reading.exchanges", "days", "balanced", "fanTexts", "returns", "afterQuestion"),
      ...of("reading.lines[]", "at", "author", "media", "ref", "side", "text"),
      ...of("reading.fan", ...turn, "resumed.at", "resumed.times"), ...of("reading.us", ...turn, "resumed.at", "resumed.times"),
      ...of("reading.work.holder", "revision", "active", "mine", "name", "at", "page"),
      ...of("reading.dismissed", "at", "by"),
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
    // What came of the reminders is the owner's to know.
    const reach = of("contacts", "eligible", "from", "team[]", ...["attempts", "fans", "pending", "replies", "returned"].map((count) => `total.${count}`));
    const seen = (login: WaitingLogin) => ({ pulse, pulsePage: login === "boss" ? [...page, ...reach].sort() : page, presence: ["*"], burst: [] });
    // Exercise both optional fields on the page all three readers have. Never send the thread metadata itself.
    const hide = (hidden: boolean) => teams.query(`update page_dm_threads set is_visible=not $3,
      metadata=case when $3 then '{"messageSyncExcludedReason":"test"}'::jsonb else '{}'::jsonb end
      where platform_account_id=$1 and fan_id=$2`, [fans.pages["mia-1"], fans.fans.eve, hidden]);
    await hide(true);
    try {
      expect((await fansOf("carl")).eve).toMatchObject({ historyPaused: true, access: { issue: "hidden" }, shift: false });
      expect((await fansOf("carl")).eve.reading).toBeUndefined();
      const { alex, dan, ben } = await fansOf("anna");
      expect(alex.reading?.work.holder).toMatchObject({ active: true, mine: true });
      expect(alex.reading?.branches).toEqual([{ pageLabel: "mia-2", at: fans.ago(50).toISOString(), side: "us" }]);
      expect(alex.reading?.task?.ref).toBeTruthy();
      expect(alex.reading?.task?.question).toBe(true);
      expect(alex.reading?.latest).toBe("fan");
      expect(dan.reading).toBeUndefined();
      expect(ben.reading?.work.holder).toMatchObject({ active: true, mine: false });
      expect(ben.reading?.dismissed).toEqual({ at: fans.ago(4).toISOString(), by: "lena by name" });
      for (const login of ["boss", "lena", "anna"] as const) {
        const viewer = await viewerOf(login);
        for (const kind of ["pulse", "presence", "burst"] as const) expect(wirePaths(await bench.rows(viewer, kind)), `${login}: ${kind}`).toEqual(seen(login)[kind]);
        const pages = await bench.rows(viewer, "pulsePage") as WireRow<"pulsePage">[];
        const roster = await bench.rows(viewer, "pulse") as WireRow<"pulse">[];
        const places = new Set<string>();
        for (const { p, x } of pages) {
          const ordered = roster.filter((row) => row.p === p && row.x.account !== "legacy").map((row) => row.x)
            .sort((a, b) => b.grossMills - a.grossMills || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.member - b.member));
          const skipped = new Set(x.skipped.active);
          for (const queue of WB_PULSE_NAMED) {
            let rank = 0;
            const expected = ordered.flatMap((fan) => {
              do rank++; while (skipped.has(rank));
              return PULSE_QUEUES[queue](fan, NOW.getTime()) ? [[fan.member, rank]] : [];
            });
            expect(x.named?.[queue]).toEqual(expected);
            places.add("named." + queue + (expected.length ? "[][]" : "[]"));
          }
        }
        expect(wirePaths(pages)).toEqual([...seen(login).pulsePage, ...places].sort());
      }
    } finally {
      await hide(false);
    }
    // The page does not see the second account any more, so its face is not shown either.
    const { alex, gone, ben, eve: restored } = await fansOf("carl");
    expect(alex.reading?.branches).toEqual([]);
    expect(alex.reading?.beside).toBe(true);
    expect([alex.avatar, gone?.avatar, ben.avatar]).toEqual(["a".repeat(32), undefined, undefined]);
    expect(restored.reading?.work.holder).toMatchObject({ active: true, mine: false, name: "lena by name" });
    expect(restored.historyPaused).toBeUndefined();
    expect(restored.access).toBeUndefined();
    // Carl sees only the existence of a newer conversation outside his page. Boris has none.
    const carl = await bench.rows(await viewerOf("carl"), "pulse", "pulsePage", "presence");
    expect([...new Set(carl.map((row) => row.p))]).toEqual([fans.pages["mia-1"]]);
    expect(JSON.stringify(carl)).not.toMatch(/mia-2|mia-of|by name.{0,40}pageLabel/);
    expect(wirePaths(carl.filter((row) => row.k === "pulse")).filter((path) => path.startsWith("otherContact"))).toEqual(["otherContact"]);
    expect(await bench.rows(await viewerOf("boris"), "pulse", "burst")).toEqual([]);
  });

  it("uses the last dismissal change on this page even with identical timestamps", async (context) => {
    if (!testDb) return context.skip();
    const before = (await fansOf("anna")).ben;
    expect(before.reading?.dismissed).toBeDefined();
    await fans.insert("online_attempts", { page_id: fans.pages["mia-1"], fan_id: fans.fans.ben,
      fan_ref: fans.refOf("ben"), user_id: teams.users.anna, action: "restored", attempted_at: fans.ago(4) });
    const after = (await fansOf("anna")).ben;
    expect(after.reading?.dismissed).toBeUndefined();
    expect(after.reading?.signature).not.toBe(before.reading?.signature);
    expect(after.version).toBe(before.version);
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

  it("say by the tail what the decision does not go by: a broadcast before the last line, an edit, a deletion", async (context) => {
    if (!testDb) return context.skip();
    const { alex } = await fansOf("carl");
    const tails = new Set([alex.tail]);
    const moved = async () => {
      const now = (await fansOf("carl")).alex;
      expect({ ...now, tail: alex.tail }).toEqual(alex);
      expect(tails.has(now.tail)).toBe(false);
      tails.add(now.tail);
    };
    await fans.insert("message_archive", {
      account_id: fans.pages["mia-1"], platform: "fansly", conversation_ref: fans.chat("mia-1", "alex"), message_ref: "600150", sender_role: "model", is_sent_by_me: true,
      occurred_at: fans.ago(60), text_plain: "To everyone", message_type: 2,
    });
    await moved();
    await teams.query("update message_archive set text_plain='To all of you' where message_ref='600150'");
    await moved();
    await teams.query("update message_archive set deleted_at=$1 where message_ref='600150'", [NOW]);
    await moved();
    await teams.query("delete from message_archive where message_ref='600150'");
    expect((await fansOf("carl")).alex).toEqual(alex);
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
    const chat = { member: fans.fans.alex, ref: fans.refOf("alex"), conversation: fans.chat("mia-1", "alex") };
    const history = async (burstRule = "bench") => {
      const live = await readDmLiveAhead(app.db, fans.pages["mia-1"], { conversations: [chat.conversation] });
      const { rows } = await pulseConversation(app.db, fans.pages["mia-1"], "fansly", chat, { asOf: NOW, live }, { showDeleted: false, burstRule });
      return rows.find((line) => line.ref === four[0])?.kind;
    };
    await teams.query("update wb_kinds set verified=true where kind='burst'");
    expect(await history()).toBe("mass");
    expect(await history("other")).toBe("mass");
    // REST has the same id but puts it in a different hour. Both hours change.
    await fans.say("mia-1", "eve", new Date(hour - 1000), { text: "A letter to you", ref: "600200" }, true);
    expect(await history()).toBe("us");
    expect((await lastOfFive()).slice(0, 4)).toEqual(["us", "us", "us", "us"]);
    expect(await history()).toBe("us");
    await take(["600200"]);
    expect(await lastOfFive()).toEqual(["mass", "mass", "mass", "mass", "mass"]);
    expect(await history()).toBe("mass");
    await teams.query("delete from dm_live_messages where platform_message_id='600200'");
    // The projected hour still says five. Its pending source mark must force a fresh count.
    expect(await history()).toBe("us");
    await teams.query("update wb_kinds set verified=false where kind='burst'");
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
    expect(carl.alex.reading?.beside).toBe(true);
    expect(anna.alex.reading?.beside).toBeUndefined();
    const sibling = (await bench.rows(await viewerOf("anna"), "pulse") as WireRow<"pulse">[])
      .find(({ p, x }) => p === fans.pages["mia-2"] && x.member === fans.fans.dan)?.x.reading;
    expect(sibling).toMatchObject({ latest: "us", other: "609900" });
    expect(sibling?.lines.map((l) => l.side)).toEqual(["fan", "us", "mass"]);
    expect(anna.alex.version).not.toBe(carl.alex.version);
    // What Anna sent under her other login is hers, and so is the task in that hand.
    expect(anna.ben).toMatchObject({ lastByMe: fans.ago(299).toISOString(), queue: { mine: true, by: "anna by name", leased: true } });
    expect(carl.ben).toMatchObject({ lastByMe: null, queue: { mine: false, by: "anna by name", leased: true } });
    // The bench's clock only goes on. The lease of a chat is over, then the task's: it is Carl's now, and nobody changed anything;
    // then the quarantine, the day, the hold.
    for (const hours of [1, 2.01, 4, 14, 31]) {
      bench.now = new Date(NOW.getTime() + hours * HOUR);
      await bench.settle();
      expect([await bench.stale("pulse"), await bench.failed()], String(hours)).toEqual([[], []]);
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
    const server = await buildApiServer(app);
    try {
      const get = async (login: WaitingLogin, url: string) => server.inject({ method: "GET", url: `/api/v1/fan-pulse${url}`, headers: { cookie: await teams.cookie(server, login) } });
      const { rows: whole } = (await get("anna", "/mia-1")).json<FanPulseList>();
      for (const login of ["anna", "boss"] as const) {
        const walked: number[] = [];
        let cursor = "";
        do {
          const part = (await get(login, `/mia-1?queue=all&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json<FanPulseList>();
          expect(part).toMatchObject({ matched: 5, queue: "all" });
          walked.push(...part.rows.map((row) => row.member));
          cursor = part.next ?? "";
        } while (cursor !== "");
        expect([...walked].sort((a, b) => a - b)).toEqual(whole.filter((row) => row.account === "seen").map((row) => row.member).sort((a, b) => a - b));
      }
      expect((await get("boss", "/mia-1")).json<FanPulseList>().calibration).toHaveProperty("reach");
      expect((await get("anna", "/mia-1")).json<FanPulseList>().calibration).not.toHaveProperty("reach");
      const previews = (await get("carl", `/mia-1/previews?members=${fans.fans.alex},${fans.fans.ben}`)).json<{ messages: { member: number }[] }>();
      expect(previews.messages.map((one) => one.member).sort((a, b) => a - b)).toEqual([fans.fans.alex, fans.fans.ben]);
      expect((await get("carl", "")).json<{ pages: { pageLabel: string }[] }>().pages.map((one) => one.pageLabel)).toEqual(["mia-1"]);
      for (const url of ["/mia-2", "/mia-2/previews?members=1", `/mia-2/members/${fans.fans.alex}`, "/nowhere"]) {
        expect((await get("carl", url)).statusCode, url).toBe(404);
      }
      const ref = await fans.say("mia-1", "alex", new Date(Date.now() - 1000), { text: "withdrawn" });
      await teams.query("update message_archive set deleted_at=now() where message_ref=$1", [ref]);
      const history = async (login: WaitingLogin) =>
        (await get(login, `/mia-1/members/${fans.fans.alex}`)).json<FanPulseHistory>().messages.filter((line) => line.kind === "deleted");
      for (const login of ["boss", "carl", "lena"] as const) {
        expect(await history(login)).toMatchObject([{ originalKind: "fan", text: "withdrawn" }]);
      }
    } finally {
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps the mailing of a silent chat and hears about a goal on both sides of the archive boundary", async (context) => {
    if (!testDb) return context.skip();
    const page = fans.pages["mia-1"];
    const hour = (Math.floor(Math.max(bench.now.getTime(), NOW.getTime()) / HOUR) + 1) * HOUR;
    bench.now = new Date(hour + 4 * 60_000 - 1);
    const sent: string[] = [];
    for (const [i, name] of FIVE.entries()) {
      sent.push(await fans.say("mia-1", name, new Date(hour + i * 60_000), { text: "Across the year" }, true));
    }
    // Even an hour with no mailing yet has to wake up at the platform's fifth timestamp.
    expect((await lastOfFive()).slice(0, 4)).toEqual(["us", "us", "us", "us"]);
    const scheduled = await teams.query("select due_at from wb_rows where kind='burst' and key=$1 and not deleted", [`${page}:${hour / 1000}`]);
    expect(new Date(scheduled.rows[0]!.due_at as string).getTime()).toBe(hour + 4 * 60_000);
    bench.now = new Date(hour + 4 * 60_000);
    const mail = ["mass", "mass", "mass", "mass", "mass"];
    expect(await lastOfFive()).toEqual(mail);
    bench.now = new Date(hour + (PULSE_TALK_DAYS * 24 + 1) * HOUR + 1);
    expect(await lastOfFive()).toEqual(mail);
    // A socket deletion with no create must hide even an archived message older than the tail,
    // before picking the latest reply on each side. The other four chats lose their mailing too.
    const chat = fans.chat("mia-1", "eve");
    const prior = (await fansOf("lena")).eve.lastOut;
    const incoming = await fans.say("mia-1", "eve", new Date(hour - 1000), { text: "Did you get it?" });
    const read = { asOf: bench.now };
    const [out] = await pulseOlderOutgoing(app.db, page, [chat], [], read);
    const [reply] = await pulseOlderIncoming(app.db, page, [chat], read);
    expect(out?.fragments.map(([ref]) => ref)).toContain(sent[4]);
    expect(reply?.fragment?.[0]).toBe(incoming);
    for (const ref of [sent[4], incoming]) {
      await fans.insert("dm_live_messages", { page_id: page, platform_message_id: ref, deleted_at: bench.now, decoder_version: 1 });
    }
    const live = await readDmLiveAhead(app.db, page, { conversations: [chat] });
    expect(live.gone).toEqual(expect.arrayContaining([sent[4], incoming]));
    const [earlier] = await pulseOlderOutgoing(app.db, page, [chat], [], { ...read, live });
    const [before] = await pulseOlderIncoming(app.db, page, [chat], { ...read, live });
    expect(earlier?.fragments.map(([ref]) => ref) ?? []).not.toContain(sent[4]);
    expect(before?.fragment?.[0]).not.toBe(incoming);
    expect(await lastOfFive()).toEqual(["us", "us", "us", "us", "deleted"]);
    expect((await fansOf("lena")).eve.lastOut).toBe(prior);
    await teams.query("delete from dm_live_messages where page_id=$1 and platform_message_id=any($2::text[])", [page, [sent[4], incoming]]);
    expect(await lastOfFive()).toEqual(mail);
    await teams.query("update message_archive set deleted_at=$2 where message_ref=$1", [sent[4], bench.now]);
    expect(await lastOfFive()).toEqual(["us", "us", "us", "us", "deleted"]);
    await teams.query("update message_archive set deleted_at=null where message_ref=$1", [sent[4]]);
    expect(await lastOfFive()).toEqual(mail);

    const post = await fans.insert("creator_posts", {
      account_id: page, platform: "fansly", platform_post_id: "81234", published_at: new Date(hour),
      first_observed_at: new Date(hour), last_observed_at: new Date(hour), source_event_id: 1, source_observation_id: 1, source_account_seq: 1,
      content_hash: "b".repeat(64),
    });
    const text = "HTTPS://fansly.com/post/81234";
    await fans.say("mia-1", "alex", new Date(hour + 10 * 60_000), { text }, true);
    await fans.say("mia-1", "cole", new Date(hour + 10 * 60_000), { text, type: 2 }, true);
    await fans.insert("dm_live_messages", {
      page_id: page, platform_message_id: "600201", platform_conversation_id: fans.chat("mia-1", "ben"),
      sender_platform_user_id: "9001", is_sent_by_page: true, message_type: 1, decoder_version: 1,
      created_at: bench.now, source_received_at: bench.now, content: text.replace(":", "&#58;"),
    });
    const preview = async () => (await lastOfFive()).slice(0, 3);
    const goal = (ref: string | null) => teams.query(
      "update creator_posts set tip_goal_ref=$2::text, tip_goal_linked=($2::text is not null) where id=$1", [post, ref]);
    expect(await preview()).toEqual(["us", "us", "mass"]);
    await goal("81235");
    expect(await preview()).toEqual(["fundraiser", "fundraiser", "mass"]);
    await goal(null);
    expect(await preview()).toEqual(["us", "us", "mass"]);
    await goal("81236");
    expect(await preview()).toEqual(["fundraiser", "fundraiser", "mass"]);
    await teams.query("delete from creator_posts where id=$1", [post]);
    expect(await preview()).toEqual(["us", "us", "mass"]);
    expect(await bench.stale("burst")).toEqual([]);
    expect(await bench.stale("pulse")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
