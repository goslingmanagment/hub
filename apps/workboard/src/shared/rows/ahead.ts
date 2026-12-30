import { customOrderBuilder, shiftReportBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { builtNow, rowsTab } from "./useBuilt.js";

/** What a link or a card listens to: the pointer or the focus is on it, and it may be opened next. */
interface Ahead {
  onMouseEnter: () => void;
  onFocus: () => void;
}

/** The rows a thing opens with are asked for before it is opened, where they do not come with the rest; nobody waits for them. */
export function askAhead<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query): void {
  const built = builtNow(builder, query);
  if (built.state === "waiting") rowsTab()?.loader.want(built.needs)();
}

function ahead<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query): Ahead {
  const ask = () => askAhead(builder, query);
  return { onMouseEnter: ask, onFocus: ask };
}

export const orderAhead = (code: string): Ahead => ahead(customOrderBuilder, { code });
export const reportAhead = (shiftId: number): Ahead => ahead(shiftReportBuilder, { shiftId });
