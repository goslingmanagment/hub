/** The plain address is the new board. Keep old beta bookmarks and the extension's bare frame documents working. */
export function editionAt(base: string, pathname: string) {
  const section = pathname.slice(base.length).split("/")[1];
  const frameDocument = section === "frame";
  const studio = !frameDocument && section !== "classic";
  const root = section === "classic" || section === "beta" ? base + "/" + section : base;
  // Each preview loads a separate document and query cache. Even a malformed id must reach the preview refusal.
  const preview = studio ? /^\/preview(?:\/([^/]+))?(?=\/|$)/i.exec(pathname.slice(root.length)) : null;
  const login = preview?.[1] ?? "";
  const previewId = !preview ? null : /^[1-9]\d*$/.test(login) && Number.isSafeInteger(Number(login)) ? Number(login) : 0;
  return { studio, frameDocument, previewId, routerBase: root + (preview?.[0] ?? "") };
}
