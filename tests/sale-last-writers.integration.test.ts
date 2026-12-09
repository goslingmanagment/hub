import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SALE_FACTS_FIX_FROM, createFanslyPage, createModel, listHandinLastWrites, listSaleLastWriters } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Who wrote to a fan last before a sale was read by the extension's own clock (`observed_at`), which runs 30 to 40
// seconds off on some machines: a message sent just before a sale read as after it, and the other way round. From
// SALE_FACTS_FIX_FROM the rule and the report's «почему» read the message's own time in the archive (the client's clock
// only when the archive has not got the message yet); sales before keep the client's clock.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let page = 0;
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
});
