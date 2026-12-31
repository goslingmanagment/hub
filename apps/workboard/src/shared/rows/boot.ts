import { WORKBOARD_REST_ID, WORKBOARD_SNAPSHOT_ID, type WorkboardSnapshot } from "@agency_hub_core/contracts";
import { matchesWbPreview, type WbSnapshotRest } from "@agency_hub_core/shared";

/**
 * The rows the page came with, taken once, before the first drawing. The script leaves the document with them: a second copy
 * of everything would stay there until the tab closes. Null — a page without rows: the tab asks for them itself.
 */
export function takeSnapshot(page: Pick<Document, "getElementById"> = document, previewId: number | null = null): WorkboardSnapshot | null {
  const snapshot = take(page, WORKBOARD_SNAPSHOT_ID) as WorkboardSnapshot | null;
  if (snapshot?.v !== 1) return null;
  if (snapshot.me === null) return previewId === null ? snapshot : null;
  if ((snapshot.previewId ?? null) !== previewId) return null;
  if (previewId !== null && !matchesWbPreview(previewId, snapshot.me?.user, snapshot.viewer, snapshot.home)) return null;
  return snapshot;
}

/** What stands in the page behind its first screen, once the page has ended: this code runs before that. Null — it did not come. */
export async function takeRest(page: Pick<Document, "getElementById" | "readyState" | "addEventListener"> = document): Promise<WbSnapshotRest | null> {
  if (page.readyState === "loading") await new Promise((ended) => page.addEventListener("DOMContentLoaded", ended, { once: true }));
  return take(page, WORKBOARD_REST_ID) as WbSnapshotRest | null;
}

function take(page: Pick<Document, "getElementById">, id: string): unknown {
  const script = page.getElementById(id);
  if (script === null) return null;
  script.remove();
  try {
    return JSON.parse(script.textContent);
  } catch {
    return null;
  }
}
