import { WORKBOARD_SNAPSHOT_ID, type WorkboardSnapshot } from "@agency_hub_core/contracts";

/**
 * The rows the page came with, taken once, before the first drawing. The script leaves the document with them: a second copy
 * of everything would stay there until the tab closes. Null — a page without rows, whose screens ask as they always did.
 */
export function takeSnapshot(page: Pick<Document, "getElementById"> = document): WorkboardSnapshot | null {
  const script = page.getElementById(WORKBOARD_SNAPSHOT_ID);
  if (script === null) return null;
  script.remove();
  try {
    const snapshot = JSON.parse(script.textContent) as WorkboardSnapshot | null;
    return snapshot?.v === 1 ? snapshot : null;
  } catch {
    return null;
  }
}
