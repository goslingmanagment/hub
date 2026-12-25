import { useState, useEffect, useRef } from "react";
import { SearchInput as SearchField } from "@agency_hub_core/ui";

interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}

/** The kit's field, telling the list 300 ms after the last letter. */
export function SearchInput({ value, onChange, placeholder }: SearchInputProps) {
  const [local, setLocal] = useState(value);

  // Parents pass `onChange` inline: a parent drawn anew must not start the wait over.
  const latest = useRef(onChange);
  useEffect(() => { latest.current = onChange; });

  const told = useRef(value);
  const tell = (next: string) => {
    told.current = next;
    latest.current(next);
  };

  // Sync external value changes; what was told from here comes back older than the letters typed since.
  useEffect(() => {
    if (value !== told.current) setLocal(value);
    told.current = value;
  }, [value]);

  // Debounce local -> parent
  useEffect(() => {
    if (local === value) return undefined;
    const timer = setTimeout(() => tell(local), 300);
    return () => clearTimeout(timer);
  }, [local, value]);

  // An emptied field and Enter wait for nothing.
  const type = (next: string) => {
    setLocal(next);
    if (next === "") tell(next);
  };

  return (
    <SearchField
      value={local}
      onChange={type}
      onKeyDown={(event) => { if (event.key === "Enter" && local !== value) tell(local); }}
      placeholder={placeholder}
      className="fan-search"
    />
  );
}
