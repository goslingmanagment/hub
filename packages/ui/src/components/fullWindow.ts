import { useLayoutEffect } from "react";
import { useScreenShown } from "./screenRoot.js";

/** An attribute of the document that stands while anyone holds it. A mark, not `html:has(…)`: that would restyle the page at every change. */
function documentMark(attribute: string) {
  let holders = 0;
  return (active: boolean) => {
    if (!active || typeof document === "undefined") return undefined;
    holders += 1;
    document.documentElement.setAttribute(attribute, "");
    return () => {
      holders = Math.max(0, holders - 1);
      if (holders === 0) document.documentElement.removeAttribute(attribute);
    };
  };
}

const fullWindow = documentMark("data-ui-full-window");
const pageStill = documentMark("data-ui-page-still");

/**
 * A working screen that fills the window (a shift's review): while it is
 * shown, `<html data-ui-full-window>` is set — the page itself does not
 * scroll, the app's frame is exactly the window's height and the screen's
 * panes scroll inside. The app's shell styles the frame by that attribute;
 * narrow windows (≤ 1100 px) scroll as usual.
 */
export function useFullWindow(active = true) {
  useLayoutEffect(() => fullWindow(active), [active]);
}

/** The page behind does not scroll while a window over it is open (components.css). */
export function usePageStill() {
  const shown = useScreenShown();
  useLayoutEffect(() => pageStill(shown), [shown]);
}
