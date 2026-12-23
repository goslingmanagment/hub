/** The parameter names are the ones journal bookmarks have always carried, so an old one keeps its order. */
const urlKeys = {
  person: "who", date: "when", worked: "worked", sales: "sales", hour: "perHour",
  pace: "pace", reply: "reply", wait: "unanswered", ai: "ai",
} as const;
export type SortKey = keyof typeof urlKeys;
const keys = Object.keys(urlKeys) as SortKey[];

export function journalOrder(search: URLSearchParams, personal: boolean) {
  const value = search.get("sort");
  const key = keys.find((k) => urlKeys[k] === value && !(personal && k === "person"));
  return { sort: key ?? "date", ascending: !!key && search.get("dir") === "asc" };
}

export function changeOrder(current: ReturnType<typeof journalOrder>, key: SortKey) {
  const ascending = key === current.sort ? !current.ascending : key === "person";
  return { sort: urlKeys[key], dir: ascending ? "asc" : "desc" };
}
