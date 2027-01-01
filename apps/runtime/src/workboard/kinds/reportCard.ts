import { listStoredWbKeys, readWbRows } from "@agency_hub_core/db";

import { reportCardRowFor, reportCardRowOf, type ReportCardRow } from "../../services/shift-report-row.ts";
import { immutable } from "../documents.ts";
import type { WbKind } from "../kind.ts";
import { pack, unpack, type Packed } from "../packed.ts";
import { REPORTS_SINCE } from "../report-keys.ts";
import type { StoredReport } from "./report.ts";

// The same immutable input is read in several journals. Unpack it once, never reuse a viewer's card.
const inputs = new WeakMap<Packed<ReportCardRow>, ReportCardRow>();
function cardInput(doc: Packed<ReportCardRow>): ReportCardRow {
  if (!Object.isFrozen(doc)) return unpack(doc);
  const found = inputs.get(doc);
  if (found) return found;
  const row = immutable(unpack(doc));
  inputs.set(doc, row);
  return row;
}

/**
 * What the lists of shifts say of each and its report. Made of the report's row and of nothing else, so it changes when
 * that row does, at its moments too; a shift merged into another has none.
 */
export const reportCardKind: WbKind<Packed<ReportCardRow>, null> = {
  kind: "reportCard",
  lane: "work",
  stage: 5,
  schema: 1,
  since: REPORTS_SINCE,
  inputs: [{ rows: "report", keysOf: async (changes) => changes.map((change) => change.key) }],
  async compute(db, keys) {
    return (await readWbRows(db, [{ kind: "report", keys }])).flatMap(({ key, pageId, userId, day, audience, ...row }) => {
      const doc = row.doc as StoredReport;
      return "to" in doc ? [] : [{ key, pageId, userId, day, audience, doc: pack(reportCardRowOf(unpack(doc.row))), ownerDoc: null, dueAt: null }];
    });
  },
  allKeys: (db) => listStoredWbKeys(db, "report"),
  forViewer: (row, viewer) => reportCardRowFor(cardInput(row.doc), viewer),
};
