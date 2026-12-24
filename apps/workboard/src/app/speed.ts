import { useLayoutEffect } from "react";
import { useLocation, type createBrowserRouter } from "react-router";
import { kernelOperations } from "@kernel/sdk";
import type { WorkboardSpeedBody } from "@agency_hub_core/contracts";
import { ownDayPeriod } from "@agency_hub_core/shared";
import { mondayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { hasPeriodParams, parsePeriod } from "@agency_hub_core/ui/period";
import { carryParams } from "@/shared/links";

/**
 * How long the person waits for a screen: from the opening of the page, or from the press that led to another screen or
 * period, to a window without a placeholder. Hub keeps it for a month (`cli workboard:speed`): the route's pattern, the
 * period in words and milliseconds, no address. A tab that was hidden meanwhile says nothing: nobody waited there.
 */

type Router = ReturnType<typeof createBrowserRouter>;
type Time = WorkboardSpeedBody["times"][number];

const PLACEHOLDER = '.ui-skel, [aria-busy="true"]';
/** The place of a screen whose code is on its way (Shell.tsx, ScreenFallback). */
const NO_CODE = ".wb-fallback";
/** An address that changes later than this after a press was not changed by it. */
const PRESS_MS = 1_000;
/** Somebody waiting longer has gone, or the screen says that Hub did not answer. */
const GIVE_UP_MS = 60_000;
const SEND_MS = 60_000;

/** The address that is drawn: the router's own is ahead of it by the drawing. */
let drawnKey: string | null = null;

export function useDrawnAddress(): void {
  const { key } = useLocation();
  useLayoutEffect(() => { drawnKey = key; }, [key]);
}

/** Starts with the page, before anything is drawn. */
export function watchSpeed(router: Router, build: string | null): void {
  let wait: { kind: Time["kind"]; from: number; screenAt: number | null } | null = document.hidden ? null : { kind: "open", from: 0, screenAt: null };
  let pressedAt = -Infinity;
  let place = placeOf(router.state);
  let looking = false;

  const look = () => {
    looking = false;
    const now = performance.now();
    if (wait === null) return;
    if (now - wait.from > GIVE_UP_MS) {
      wait = null;
      return;
    }
    const { navigation, location, matches } = router.state;
    if (navigation.state === "idle" && drawnKey === location.key && document.querySelector(NO_CODE) === null) {
      wait.screenAt ??= now;
      if (!waits()) {
        tell({
          screen: `/${matches.flatMap(({ route }) => route.path ?? []).join("/")}`, view: viewOf(new URLSearchParams(location.search)), kind: wait.kind,
          ms: Math.round(now - wait.from), waitMs: Math.round(now - wait.screenAt),
        }, build);
        wait = null;
        return;
      }
    }
    lookAgain();
  };
  const lookAgain = () => {
    if (looking) return;
    looking = true;
    requestAnimationFrame(look);
  };

  // Heard before the router and the screens hear it. «Back» of the browser is a press too.
  for (const type of ["click", "keydown", "popstate"]) window.addEventListener(type, (event) => { pressedAt = event.timeStamp; }, { capture: true });
  router.subscribe((state) => {
    const to = placeOf(state);
    if (to === place) return;
    place = to;
    if (document.hidden) return;
    const now = performance.now();
    const pressed = now - pressedAt < PRESS_MS ? pressedAt : null;
    // Changed by the code itself, on the way to the screen that is waited for (a redirect, the period put back).
    if (wait !== null && (pressed === null || pressed <= wait.from)) return;
    wait = { kind: "move", from: pressed ?? now, screenAt: null };
    lookAgain();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    wait = null;
    send();
  });
  window.addEventListener("pagehide", send);
  lookAgain();
}

/**
 * What makes another screen of an address: its path, the period, the page filter, whose «Сегодня» it is and of how many days;
 * not a sort, nor what is unfolded.
 */
function placeOf({ navigation, location }: Router["state"]): string {
  const { pathname, search } = navigation.location ?? location;
  const params = new URLSearchParams(search);
  return [pathname, carryParams(params).toString(), params.get("home") ?? "", ownDayPeriod(params)].join("?");
}

/** What of it the report names: whose «Сегодня», and the period. */
function viewOf(search: URLSearchParams): string {
  const home = search.get("home");
  return [home === "mine" || home === "team" ? home : "", periodOf(search)].filter((word) => word !== "").join(" ");
}

function periodOf(search: URLSearchParams): string {
  if (ownDayPeriod(search) === 30) return "30 d";
  if (!hasPeriodParams(search)) return "";
  const today = moscowToday();
  const period = parsePeriod(search, today);
  if (period.kind === "week") return period.monday === mondayOf(today) ? "week" : "past week";
  return period.kind === "days" ? `${period.days} d` : "range";
}

/** A placeholder stands in the window: one below its edge nobody sees. */
const waits = () => [...document.querySelectorAll(PLACEHOLDER)].some((one) => {
  const { top, bottom, width } = one.getBoundingClientRect();
  return width > 0 && bottom > 0 && top < window.innerHeight;
});

let told: WorkboardSpeedBody | null = null;
let sending: ReturnType<typeof setTimeout> | undefined;

function tell(time: Time, build: string | null): void {
  if (told === null) {
    told = { build, times: [] };
    sending = setTimeout(send, SEND_MS);
  }
  told.times.push(time);
}

/** Beside everything the page does, and after it is gone: no answer is waited for, and what is lost is lost. */
function send(): void {
  if (told === null) return;
  clearTimeout(sending);
  navigator.sendBeacon(kernelOperations.workboardSpeed.path, new Blob([JSON.stringify(told)], { type: "application/json" }));
  told = null;
}
