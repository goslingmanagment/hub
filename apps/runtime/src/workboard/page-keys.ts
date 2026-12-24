/** Keys `<page id>:<number>` — a fan, an hour — by their page: a kind asks the database a page at a time. */
export function byPage(keys: readonly string[]): Map<number, number[]> {
  const pages = new Map<number, number[]>();
  for (const key of keys) {
    const [page, number] = key.split(":").map(Number) as [number, number];
    pages.set(page, [...pages.get(page) ?? [], number]);
  }
  return pages;
}
