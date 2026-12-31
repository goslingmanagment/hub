import {
  ACTIVE_CUSTOM_STATES, CUSTOM_STATE_WORDS, customOrderCode, fanPulseListBuilder, liveOrdersOn, type ContactReading, type WbBuilder,
} from "@agency_hub_core/shared";
import type { PulseBoard } from "../model.js";

export interface Order {
  code: string;
  due: string | null;
  next: string | null;
  state: string;
  version: number;
}
export interface PageSlice {
  board: PulseBoard;
  readings: Map<number, ContactReading>;
  orders: Map<string, Order[]>;
}

/** Both lists are made in one build, with the same clock, viewer and complete set of pages.
 * The legacy builder stays text-free. Order details come only from the viewer's own rows. */
export const contactDesk: WbBuilder<{ labels: string[] }, PageSlice[] | null> = {
  operation: "fanContactDesk",
  build(rows, { labels }, viewer, now) {
    const pages = rows.of("page").filter((p) => labels.includes(p.x.label));
    if (!pages.length) return null;
    // Declare every independent read now. Don't build and discard the completed pages on every partial response.
    const ids = pages.map((p) => Number(p.i));
    const orders = rows.of("custom", liveOrdersOn(ids));
    let ready = rows.whole("presence", { keys: pages.map((p) => p.i) });
    for (const id of ids) if (!rows.whole("pulse", { pages: [id] })) ready = false;
    if (!ready) return null;
    const slices: PageSlice[] = [];
    for (const p of pages) {
      const page = Number(p.i);
      const built = fanPulseListBuilder.build(rows, { pageLabel: p.x.label }, viewer, now);
      if (!built) continue;
      const { next: _, ...board } = built;
      const slice: PageSlice = { board, readings: new Map(), orders: new Map() };
      for (const { x } of rows.of("pulse", { pages: [page] })) {
        if (x.reading) slice.readings.set(x.member, viewer.owner || viewer.ledPages.has(page)
          ? { ...x.reading, work: { ...x.reading.work, manager: true } } : x.reading);
      }
      for (const { i, p: id, x } of orders) {
        if (page !== id || x.pageLabel !== p.x.label || !x.fan || x.fanErased || x.fan.platform !== board.page.platform) continue;
        if (!ACTIVE_CUSTOM_STATES.includes(x.state)) continue;
        const key = x.fan.fanRef;
        const list = slice.orders.get(key) ?? [];
        list.push({
          code: customOrderCode(Number(i)), due: x.deadlineOn, state: CUSTOM_STATE_WORDS[x.state],
          next: x.move?.who ?? x.leader?.name ?? null, version: x.version,
        });
        slice.orders.set(key, list);
      }
      for (const list of slice.orders.values()) list.sort((a, b) => (a.due ?? "z").localeCompare(b.due ?? "z") || a.code.localeCompare(b.code));
      slices.push(slice);
    }
    return slices.length === labels.length ? slices : null;
  },
};
