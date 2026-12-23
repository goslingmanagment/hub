import { listOpenClientSends } from "@agency_hub_core/db";
import type { WbHeldSendDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { heldSendItem } from "../../services/client-held-send-item.ts";
import type { WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";

/**
 * Sends of the extension that nobody ended. One in flight has a row that nobody sees: the ticket is up in ten seconds, and
 * then either the outcome has come and the row is gone, or the send is held and waits for a person.
 */
export const heldSendKind: WbKind<WbHeldSendDoc, null> = {
  kind: "heldSend",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    { table: "client_send_custody", keysOf: async (marks) => marks.map((mark) => String(mark.ref2)) },
    { table: "pages", keysOf: (marks, db) => openKeys(db, sql`c.page_id = any(${sql.param(marks.map((mark) => String(mark.rowId)))}::bigint[])`) },
    { table: "users", keysOf: (marks, db) => openKeys(db, sql`c.user_id = any(${sql.param(marks.map((mark) => String(mark.rowId)))}::bigint[])`) },
    // The fan's greeting is shown beside the send: Hub's own record of it, or the desktop's command.
    ...(["client_greetings", "client_greetings_superseded", "ofapi_commands"] as const).map((table): WbTableInput => ({
      table,
      keysOf: (marks, db) => openKeys(db, sql`(c.page_id, c.fan_ref) in (select * from unnest(
        ${sql.param(marks.map((mark) => String(mark.pageId)))}::bigint[], ${sql.param(marks.map((mark) => mark.ref))}::text[]))`),
    })),
  ],
  async compute(db, keys, now) {
    return (await listOpenClientSends(db, keys, now)).map((send) => {
      const { attemptId: key, userId, state, resolution: _none, ...doc } = heldSendItem(send);
      const held = state === "uncertain-held";
      return {
        key, pageId: send.pageId, userId, day: null, doc, ownerDoc: null,
        audience: held ? { owner: true, managedPages: [send.pageId] } : {},
        dueAt: held ? null : send.ticketExpiresAt,
      };
    });
  },
  allKeys: (db) => openKeys(db, sql`true`),
  forViewer: (row) => row.doc,
};

async function openKeys(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select c.attempt_id::text as key from client_send_custody c where c.state = 'dispatching' and ${where}`);
  return result.rows.map((row) => row.key);
}
