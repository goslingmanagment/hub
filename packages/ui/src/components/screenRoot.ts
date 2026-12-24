import { createContext, useContext } from "react";

/**
 * A document may keep several screens and show one of them (Workboard's frame beside a chat). Then each has a place of its
 * own: its windows, menus and hints are drawn there and go away with it, and what the document hears is not for the ones
 * that are folded. Null — the document is one screen's, and they are drawn in its body.
 */
export const ScreenRoot = createContext<HTMLElement | null>(null);
export const useScreenRoot = (): HTMLElement | null => useContext(ScreenRoot);

/** Whether the screen is the one that is shown: what ticks in a folded one stands. */
export const ScreenShown = createContext(true);
export const useScreenShown = (): boolean => useContext(ScreenShown);

/** The same for whoever holds the screen's place: a key or a press on the document is another's. */
export const isFolded = (root: HTMLElement | null): boolean => root !== null && root.closest("[hidden]") !== null;
