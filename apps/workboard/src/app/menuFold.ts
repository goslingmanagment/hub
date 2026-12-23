/** Kept under its first name: another one would unfold the menu of everybody who folded it. */
const FOLDED_KEY = "workboard-beta-compact";

/** The menu as this browser left it: folded to its icons, or whole. */
export function menuFolded(): boolean {
  try {
    return localStorage.getItem(FOLDED_KEY) === "1";
  } catch {
    return false;
  }
}

export function keepMenuFolded(folded: boolean) {
  try {
    localStorage.setItem(FOLDED_KEY, folded ? "1" : "0");
  } catch {
    /* Per tab only. */
  }
}

/** The frame takes the folded menu's width by this mark on the document (site.css). */
export function markMenuFolded(folded: boolean) {
  if (folded) document.documentElement.dataset.wbRail = "compact";
  else delete document.documentElement.dataset.wbRail;
}
