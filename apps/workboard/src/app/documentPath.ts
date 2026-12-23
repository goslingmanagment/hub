/** Which of Workboard's documents an address opens: the site, the site through a chatter's eyes, or the extension's bare frame. */
export function documentAt(base: string, pathname: string) {
  const path = pathname.slice(base.length);
  // Each preview loads a separate document and query cache. Even a malformed id must reach the preview refusal.
  const preview = /^\/preview(?:\/([^/]+))?(?=\/|$)/i.exec(path);
  const login = preview?.[1] ?? "";
  const previewId = !preview ? null : /^[1-9]\d*$/.test(login) && Number.isSafeInteger(Number(login)) ? Number(login) : 0;
  return { frameDocument: path.split("/")[1] === "frame", previewId, routerBase: base + (preview?.[0] ?? "") };
}
