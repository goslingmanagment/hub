import type { WbPageDoc } from "./kinds/page.ts";
import type { WbPersonDoc } from "./kinds/person.ts";
import type { WbKindName } from "./types.ts";

/** What each kind puts on the wire: the type `forViewer` returns, the only one a builder or a screen reads. A new kind adds its line. */
export interface WbWireDocs {
  page: WbPageDoc;
  person: WbPersonDoc;
}

export type WbWireDoc<K extends WbKindName> = K extends keyof WbWireDocs ? WbWireDocs[K] : unknown;
