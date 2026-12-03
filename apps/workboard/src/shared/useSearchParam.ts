import { useSearchParams } from "react-router";

/**
 * The address's search and a setter of one of its parameters: a value sets it, null drops it, the others stay (a new
 * history entry, as `setSearchParams`). Several at once go in ONE change (`setParams`): two calls in a row each start
 * from the same address, so the second would undo the first.
 */
export function useSearchParam(): [
  URLSearchParams,
  (name: string, value: string | null) => void,
  (values: Readonly<Record<string, string | null>>) => void,
] {
  const [search, setSearch] = useSearchParams();
  const setParams = (values: Readonly<Record<string, string | null>>) => setSearch((current) => {
    const next = new URLSearchParams(current);
    for (const [name, value] of Object.entries(values)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    return next;
  });
  const setParam = (name: string, value: string | null) => setParams({ [name]: value });
  return [search, setParam, setParams];
}
