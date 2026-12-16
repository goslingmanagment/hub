import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  SALE_FACTS_FIX_FROM, SALE_SEND_ARCHIVED_FROM_ISO, createFanslyPage, createModel, createOnlyFansPage, listHandinLastWrites, listSaleLastWriters,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Who wrote to a fan last before a sale was read by the extension's own clock (`observed_at`), which runs 30 to 40
// seconds off on some machines: a message sent just before a sale read as after it, and the other way round. From
// SALE_FACTS_FIX_FROM the rule and the report's «почему» read the message's own time in the archive (the client's clock
// as a fallback until the archive becomes mandatory on Dec 17); sales before the first cut keep the client's clock.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let page = 0;
let ofPage = 0;
let fast = 0;
let steady = 0;
let ref = 9_600_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const SECOND = 1_000;

/** A message `userId` sent to the fan: when the archive says (`sentAt`, null — not archived yet) and when its client saw it. */
async function send(userId: number, fanRef: string, observedAt: Date, sentAt: Date | null) {
  ref += 1;
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
     values ('fansly', $1, $2, $3, $4, 'fansly-extension', false, false, $5)`,
    [page, String(ref), fanRef, userId, observedAt],
  );
  if (sentAt === null) return;
  await q(
    `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
       media_metadata, message_type, is_tip, tip_amount_mills)
     values ($1, 'fansly', $2, $3, 'model', true, $4, 'hey', '[]'::jsonb, 1, false, 0)`,
    [page, fanRef, String(ref), sentAt],
  );
}

/** A sale at noon of the day `offset` days from the cut, to a fresh fan, with its two writers. */
async function saleWith(offset: number, fanRef: string, writes: (at: number) => Promise<void>) {
  const at = Date.parse(`${SALE_FACTS_FIX_FROM}T12:00:00+03:00`) + offset * 86_400_000;
  await writes(at);
  return { transactionId: Number(fanRef), pageId: page, fanRef, at: new Date(at) };
}

describe("the last writer before a sale", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    for (const name of ["clock-fast", "clock-steady"]) await createUserAccount(app, { username: name, role: "chatter" }, { source: "cli" });
    fast = await fixtureUserId(app, "clock-fast");
    steady = await fixtureUserId(app, "clock-steady");
    const model = await createModel(app.db, { slug: "clocks", name: "Clocks" });
    page = (await createFanslyPage(app.db, { modelId: model!.id, label: "clocks-1" }))!.id;
    ofPage = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "clocks-of" }))!.id;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("reads the message's own time from the cut, the client's clock before it, ±35 seconds either way", async (context) => {
    if (!testDb) return context.skip();
    // Ahead: the fast clock's message went 20 s before the sale and read 15 s after it; the steady one wrote a minute before.
    const ahead = (fanRef: string) => async (at: number) => {
      await send(steady, fanRef, new Date(at - 60 * SECOND), new Date(at - 60 * SECOND));
      await send(fast, fanRef, new Date(at + 15 * SECOND), new Date(at - 20 * SECOND));
    };
    // Behind: the fast clock's message went 20 s after the sale and read 15 s before it.
    const behind = (fanRef: string) => async (at: number) => {
      await send(steady, fanRef, new Date(at - 60 * SECOND), new Date(at - 60 * SECOND));
      await send(fast, fanRef, new Date(at - 15 * SECOND), new Date(at + 20 * SECOND));
    };
    // Not archived yet: the client's clock, 30 s before the sale.
    const unarchived = (fanRef: string) => async (at: number) => {
      await send(steady, fanRef, new Date(at - 60 * SECOND), new Date(at - 60 * SECOND));
      await send(fast, fanRef, new Date(at - 30 * SECOND), null);
    };
    const sales = [
      await saleWith(1, "71001", ahead("71001")),
      await saleWith(1, "71002", behind("71002")),
      await saleWith(1, "71003", unarchived("71003")),
      await saleWith(-1, "71004", ahead("71004")),
      await saleWith(-1, "71005", behind("71005")),
    ];
    const writers = await listSaleLastWriters(app.db, { sales, hours: 48 });
    expect(Object.fromEntries(writers)).toEqual({ 71001: fast, 71002: steady, 71003: fast, 71004: steady, 71005: fast });

    // The report's «почему» says the same writer and the moment it read.
    const writes = await listHandinLastWrites(app.db, { sales, days: 7 });
    const at = (sale: (typeof sales)[number], offset: number) => new Date(sale.at.getTime() + offset * SECOND);
    expect(writes.get(71001)).toEqual({ userId: fast, at: at(sales[0]!, -20) });
    expect(writes.get(71002)).toEqual({ userId: steady, at: at(sales[1]!, -60) });
    expect(writes.get(71003)).toEqual({ userId: fast, at: at(sales[2]!, -30) });
    expect(writes.get(71004)).toEqual({ userId: steady, at: at(sales[3]!, -60) });
    expect(writes.get(71005)).toEqual({ userId: fast, at: at(sales[4]!, -15) });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("accepts an unarchived send on December 16 only until Moscow midnight, by sale time", async (context) => {
    if (!testDb) return context.skip();
    const midnight = Date.parse("2026-12-17T00:00:00+03:00");
    const observedAt = new Date(midnight - 30 * SECOND);
    const fanRef = "71006";
    await send(steady, fanRef, observedAt, null);
    const sales = [
      { transactionId: 1, pageId: page, fanRef, at: new Date(midnight - 1) },
      { transactionId: 2, pageId: page, fanRef, at: new Date(midnight) },
    ];
    expect(await listSaleLastWriters(app.db, { sales, hours: 48 })).toEqual(new Map([[1, steady]]));
    expect(await listHandinLastWrites(app.db, { sales, days: 7 })).toEqual(new Map([[1, { userId: steady, at: observedAt }]]));
  });

  it.for<{
    name: string;
    platform: "fansly" | "onlyfans";
    accepted: boolean;
    reportMinutes?: number;
    observedMinutes?: number;
    archive?: "missing" | "incoming" | "mass" | "pending" | "undated" | "after sale";
    thread?: "wrong fan" | "wrong conversation" | "missing";
    nativeId?: "wrong" | "missing";
  }>([
    { platform: "fansly", name: "matching thread, report ten minutes later", reportMinutes: 10, observedMinutes: 10, accepted: true },
    { platform: "fansly", name: "last allowed receipt", reportMinutes: 30, observedMinutes: 30, accepted: true },
    { platform: "fansly", name: "earliest allowed receipt", reportMinutes: -5, accepted: true },
    { platform: "fansly", name: "no archive", archive: "missing", accepted: false },
    { platform: "fansly", name: "late receipt", reportMinutes: 31, accepted: false },
    { platform: "fansly", name: "premature receipt", reportMinutes: -6, accepted: false },
    { platform: "fansly", name: "incoming message", archive: "incoming", accepted: false },
    { platform: "fansly", name: "another fan's thread", thread: "wrong fan", accepted: false },
    { platform: "fansly", name: "different reported conversation", thread: "wrong conversation", accepted: false },
    { platform: "fansly", name: "no thread", thread: "missing", accepted: false },
    { platform: "fansly", name: "mass message", archive: "mass", accepted: false },
    { platform: "fansly", name: "no message time", archive: "undated", accepted: false },
    { platform: "fansly", name: "message after sale despite earlier client clock", archive: "after sale", accepted: false },
    { platform: "onlyfans", name: "matching native id", reportMinutes: 5, accepted: true },
    { platform: "onlyfans", name: "conversation identifies the fan", nativeId: "missing", accepted: true },
    { platform: "onlyfans", name: "wrong native id despite matching conversation", nativeId: "wrong", accepted: false },
    { platform: "onlyfans", name: "pending content", archive: "pending", accepted: false },
  ])("$platform, $name (accepted=$accepted)", async (sample, context) => {
    if (!testDb) return context.skip();
    const { platform, archive, thread } = sample;
    const fansly = platform === "fansly";
    const pageId = fansly ? page : ofPage;
    const messageRef = String(++ref);
    const fanRef = `7${messageRef}`;
    const conversation = fansly ? `8${messageRef}` : fanRef;
    const saleAt = Date.parse(SALE_SEND_ARCHIVED_FROM_ISO) + 86_400_000;
    const minute = 60 * SECOND;
    const sentAt = new Date(saleAt + (archive === "after sale" ? minute : -minute));
    const observedAt = new Date(saleAt - minute + (sample.observedMinutes ?? 0) * minute);
    const recordedAt = new Date(sentAt.getTime() + (sample.reportMinutes ?? 0) * minute);
    if (fansly && thread !== "missing") {
      await q(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id)
               values ($1, $2, $3)`, [pageId, conversation, thread === "wrong fan" ? "999" : fanRef]);
    }
    await q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id,
         source, priced, with_media, observed_at, recorded_at)
       values ($1, $2, $3, $4, $5, $6, $7, false, false, $8, $9)`,
      [platform, pageId, messageRef, fanRef, thread === "wrong conversation" ? "888" : conversation, steady,
        fansly ? "fansly-extension" : "chatspace-extension", observedAt, recordedAt],
    );
    if (archive !== "missing") {
      const nativeId = fansly || sample.nativeId === "missing" ? null : sample.nativeId === "wrong" ? "999" : fanRef;
      await q(
        `insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role,
           is_sent_by_me, occurred_at, message_type, content_pending)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [pageId, platform, conversation, messageRef, nativeId, archive === "incoming" ? "fan" : "model",
          archive !== "incoming", archive === "undated" ? null : sentAt, archive === "mass" ? 2 : 1, archive === "pending"],
      );
    }
    const sales = [{ transactionId: 1, pageId, fanRef, at: new Date(saleAt) }];
    const writers = await listSaleLastWriters(app.db, { sales, hours: 48 });
    const writes = await listHandinLastWrites(app.db, { sales, days: 7 });
    expect(writers.get(1)).toBe(sample.accepted ? steady : undefined);
    expect(writes.get(1)).toEqual(sample.accepted ? { userId: steady, at: sentAt } : undefined);
  });
});
