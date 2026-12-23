/** The reader's own marks on a source: stars, checked rows, notes, lists. The key is `<binding>:<login>`. */
export interface WbSourceViewDoc {
  revision: number;
  preferences: {
    stars: number[];
    seen: Record<string, string>;
    notes: Record<string, string>;
    lists: { name: string; members: number[] }[];
  };
}
