// Firefox's sessionstore (`recovery.jsonlz4`) reader and the check that detects
// OnlyMonster dropping a signed-in server tab onto its panel instead of
// ChatSpace. Pure, zero external dependencies: runs inside the chatspace-browser
// container on Node 22 and is unit-tested directly from `tests/`.

const MOZ_LZ4_MAGIC = Buffer.from("mozLz40\0", "ascii");
const MOZ_LZ4_HEADER_BYTES = 12;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Titles that prove the browser is already on ChatSpace, signing into OnlyMonster or ChatGoose, or mid-redirect. */
const BLOCKED_TITLE_RE = /\bchatspace\b|\bchatgoose\b|\bsign[- ]?in\b|\bchat\s+space\b|вход\s*\|/i;

/**
 * Decodes Firefox's `mozLz40\0` block format into a Buffer; returns null when
 * the magic is wrong, the payload is truncated/corrupt, or it exceeds the limit.
 */
export function decodeMozLz4(input, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  if (!Buffer.isBuffer(input) || input.length < MOZ_LZ4_HEADER_BYTES) return null;
  if (!input.subarray(0, MOZ_LZ4_MAGIC.length).equals(MOZ_LZ4_MAGIC)) return null;
  const uncompressedSize = input.readUInt32LE(8);
  if (uncompressedSize > maxOutputBytes) return null;
  const out = Buffer.allocUnsafe(uncompressedSize);
  let i = MOZ_LZ4_HEADER_BYTES;
  let o = 0;
  while (i < input.length) {
    const token = input[i++];
    let litLen = token >> 4;
    if (litLen === 15) {
      let extra = 255;
      while (extra === 255) {
        if (i >= input.length) return null;
        extra = input[i++];
        litLen += extra;
      }
    }
    if (i + litLen > input.length || o + litLen > uncompressedSize) return null;
    input.copy(out, o, i, i + litLen);
    i += litLen;
    o += litLen;
    if (i === input.length) break;
    if (i + 2 > input.length) return null;
    const offset = input[i] | (input[i + 1] << 8);
    i += 2;
    if (offset === 0 || offset > o) return null;
    let matchLen = (token & 0x0f) + 4;
    if (matchLen === 19) {
      let extra = 255;
      while (extra === 255) {
        if (i >= input.length) return null;
        extra = input[i++];
        matchLen += extra;
      }
    }
    if (o + matchLen > uncompressedSize) return null;
    for (let m = 0; m < matchLen; m += 1) {
      out[o] = out[o - offset];
      o += 1;
    }
  }
  return o === uncompressedSize ? out : null;
}

/** Extracts the active entry URL of every open tab from parsed Firefox sessionstore JSON. */
export function sessionTabUrls(session) {
  if (session === null || typeof session !== "object" || !Array.isArray(session.windows)) return null;
  const urls = [];
  for (const win of session.windows) {
    if (win === null || typeof win !== "object" || !Array.isArray(win.tabs)) continue;
    for (const tab of win.tabs) {
      if (tab === null || typeof tab !== "object" || !Array.isArray(tab.entries) || tab.entries.length === 0) continue;
      const idx = typeof tab.index === "number" && Number.isInteger(tab.index) ? tab.index - 1 : tab.entries.length - 1;
      const entry = tab.entries[idx];
      if (entry !== null && typeof entry === "object" && typeof entry.url === "string") {
        urls.push(entry.url);
      }
    }
  }
  return urls;
}

function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * True for OnlyMonster's logged-in panel (`https://onlymonster.ai/panel` or `/panel/...`)
 * without the sign-in redirect query/hash parameters that ChatSpace's logout bounce carries.
 */
export function isOnlyMonsterPanelUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url === null || url.protocol !== "https:" || url.hostname !== "onlymonster.ai") return false;
  if (url.pathname !== "/panel" && !url.pathname.startsWith("/panel/")) return false;
  const params = `${url.search}${url.hash}`;
  if (params.includes("sign_in_fallback_redirect_url") || params.includes("redirect_url=")) return false;
  return true;
}

function isChatSpaceLiveTab(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url === null || url.protocol !== "https:" || url.hostname !== "chat.onlymonster.ai") return false;
  return url.pathname !== "/sign-in" && !url.pathname.startsWith("/sign-in/");
}

function isAuthOrExtensionTab(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url === null) return false;
  if (url.protocol === "moz-extension:") return true;
  if (url.protocol !== "https:") return false;
  if (url.hostname === "accounts.onlymonster.ai") return true;
  if (url.hostname === "onlymonster.ai" && (url.pathname === "/auth" || url.pathname.startsWith("/auth/"))) return true;
  if (url.hostname === "chat.onlymonster.ai" && (url.pathname === "/sign-in" || url.pathname.startsWith("/sign-in/"))) return true;
  return false;
}

/**
 * True when the server's Firefox landed on OnlyMonster's logged-in panel
 * (for example `onlymonster.ai/panel/creators` after sign-in) with no live
 * ChatSpace tab, no sign-in flow, and no extension settings tab open.
 * Cross-checked against the live X11 window title so a stale `recovery.jsonlz4`
 * never triggers after the user already returned to ChatSpace or is signing in.
 */
export function isStuckOnOnlyMonsterPanel({ tabUrls, title }) {
  if (!Array.isArray(tabUrls) || tabUrls.length === 0) return false;
  if (typeof title !== "string" || title.trim() === "") return false;
  if (BLOCKED_TITLE_RE.test(title)) return false;
  let hasPanel = false;
  for (const url of tabUrls) {
    if (isChatSpaceLiveTab(url) || isAuthOrExtensionTab(url)) return false;
    if (isOnlyMonsterPanelUrl(url)) hasPanel = true;
  }
  return hasPanel;
}
