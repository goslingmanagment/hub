// The two live settings of the Sync Engine's compressed catalog writer (disk plan, phase 3):
//
//   captureEngineCasMode   off | dual | pointer_only   (CAPTURE_ENGINE_CAS_MODE, default off)
//   captureEngineCasPages  "*" | "12,17"               (CAPTURE_ENGINE_CAS_PAGES, default "": no page)
//
// The writer runs on a capture only when BOTH say so: a mode other than `off` AND the capture's page in the
// list. Page ids, not labels, on purpose (the retired `captureCasDualWritePages` rule): the commit path holds
// the page id and nothing else, so no lookup is needed to decide. `*` is every page. An empty list is no page,
// so a mode switched on with no page named still writes nothing.
//
//   off           nothing: the capture writes its inline body exactly as before (no catalog statement).
//   dual          the inline body AND a `hot_zstd` catalog copy; the nightly `capture:verify-engine-cas`
//                 proves every such row byte for byte before `pointer_only` may be considered.
//   pointer_only  the `hot_zstd` copy only (inline SQL NULL). Owner's word only, after clean dual nights.
//
// Pure (no Node API): the dashboard reads the registry too.

export const CAPTURE_ENGINE_CAS_MODES = ["off", "dual", "pointer_only"] as const;
export type CaptureEngineCasMode = (typeof CAPTURE_ENGINE_CAS_MODES)[number];

/** Which pages the writer may touch: every page, or the named ids. */
export type CaptureEngineCasPageScope =
  | { all: true }
  | { all: false; pageIds: ReadonlySet<number> };

type Parse<T> = { ok: true; value: T } | { ok: false; error: string };

const PAGE_ID = /^[1-9]\d{0,15}$/;

export function isCaptureEngineCasMode(value: unknown): value is CaptureEngineCasMode {
  return typeof value === "string" && (CAPTURE_ENGINE_CAS_MODES as readonly string[]).includes(value);
}

/** `*`, or comma-separated page ids (whitespace around each is ignored); empty — no page. Anything else
 *  (a page label, a negative or fractional number, `*` beside ids) is refused, never narrowed. */
export function parseCaptureEngineCasPages(text: string): Parse<CaptureEngineCasPageScope> {
  const trimmed = text.trim();
  if (trimmed === "*") return { ok: true, value: { all: true } };
  if (trimmed === "") return { ok: true, value: { all: false, pageIds: new Set() } };
  const pageIds = new Set<number>();
  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    const id = Number(entry);
    if (!PAGE_ID.test(entry) || !Number.isSafeInteger(id)) {
      return {
        ok: false,
        error: `"${entry}" is not a page id: write "*" for every page or page ids separated by commas (12,17)`,
      };
    }
    pageIds.add(id);
  }
  return { ok: true, value: { all: false, pageIds } };
}

/** The scope a stored value names; a value that does not parse names no page (fails closed). */
export function captureEngineCasPageScopeOf(text: string | undefined): CaptureEngineCasPageScope {
  const parsed = parseCaptureEngineCasPages(text ?? "");
  return parsed.ok ? parsed.value : { all: false, pageIds: new Set() };
}

export function captureEngineCasPageInScope(scope: CaptureEngineCasPageScope, pageId: number): boolean {
  return scope.all || scope.pageIds.has(pageId);
}
