/** A document chooses one edition. A link to the other edition always loads
 * a new document so tabs keep independent routing and styles. Only browser
 * navigations need the prefix. React Router adds it to its own links. */
export const BETA_PATH = "/beta";
export const isHubBeta = typeof window !== "undefined" && /^\/beta(?:\/|$)/.test(window.location.pathname);
export const hubBase = isHubBeta ? BETA_PATH : "";

export function routerPath(pathname: string) {
  if (!isHubBeta || (pathname !== hubBase && !pathname.startsWith(hubBase + "/"))) return pathname;
  return pathname.slice(hubBase.length).replace(/^\/+/, "/") || "/";
}
