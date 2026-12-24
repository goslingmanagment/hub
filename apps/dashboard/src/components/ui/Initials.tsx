/** A stable colour across the overview, team, applications and page settings.
 * The name beside the mark is always the accessible name. */
export function Initials({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/)
    .flatMap((part) => part.match(/[\p{L}\p{N}]/u)?.[0] ?? [])
    .slice(0, 2).join("").toUpperCase() || "?";
  const tone = [...name].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) % 7, 0);
  return <span aria-hidden className="hub-initials" data-tone={tone}>{initials}</span>;
}
