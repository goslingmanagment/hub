import { isLiveSource, listSourceTimers, sourceLinks } from "@agency_hub_core/db";
import type { WbSourceSyncDoc } from "@agency_hub_core/shared";

import { sourceSyncOf } from "../../services/fan-source-sync.ts";
import type { WbKind } from "../kind.ts";

const LOOK_MS = 10_000;

/**
 * What of a source changes with nobody's mark: how fresh its list is, whether the server's ChatSpace tab opens its chats,
 * who was seen online. One row a binding, looked at by timer. Presence is here and not in the members' rows: a fan online
 * is one row of a page's thousands, and changes nothing else of theirs but when they are written to again after «Hi».
 */
export const sourceSyncKind: WbKind<WbSourceSyncDoc, null> = {
  kind: "sourceSync",
  lane: "chat",
  stage: 2,
  schema: 1,
  inputs: [
    { rows: "source", keysOf: async (changes) => changes.map((change) => change.key) },
    { view: "wb_v_source_sync" },
    { view: "wb_v_source_presence" },
    { view: "wb_v_chat_tab" },
  ],
  async compute(db, keys, now) {
    const links = (await sourceLinks(db, keys.map(Number))).filter((link) => isLiveSource(link, now));
    const timers = await listSourceTimers(db, links.map((link) => link.binding));
    return links.map((link) => ({
      key: String(link.binding), pageId: link.page, userId: null, day: null, doc: sourceSyncOf(link, timers.get(link.binding)!, now),
      ownerDoc: null, audience: { bindings: [link.binding] }, dueAt: new Date(now.getTime() + LOOK_MS),
    }));
  },
  allKeys: async (db) => (await sourceLinks(db)).map((link) => String(link.binding)),
  forViewer: (row) => row.doc,
};
