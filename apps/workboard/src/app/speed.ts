import { useLayoutEffect } from "react";
import { matchRoutes, useLocation, type createBrowserRouter } from "react-router";
import { kernelOperations } from "@kernel/sdk";
import type { WorkboardSpeedBody } from "@agency_hub_core/contracts";
import { ownDayPeriod } from "@agency_hub_core/shared";
import { mondayOf, moscowToday } from "@agency_hub_core/look/moscow";
import { hasPeriodParams, parsePeriod } from "@agency_hub_core/ui/period";
import { carryParams } from "@/shared/links";

/**
 * How long the person waits for a screen: from the opening of the page, or from the press that led to another screen or
 * period, to a window without a placeholder. Hub keeps it for a month (`cli workboard:speed`): the route's pattern, the
 * period in words and milliseconds, no address. A wait the person cut short, for another screen, another tab or for good, is
 * told as `left`, one of a minute as `timeout`: the slowest screens are among these. A page opened in a hidden tab says nothing.
 */

type Router = ReturnType<typeof createBrowserRouter>;
type Address = Router["state"]["location"];
type Time = WorkboardSpeedBody["times"][number];

const PLACEHOLDER = '.ui-skel, [aria-busy="true"]';
/** The place of a screen whose code is on its way (Shell.tsx, ScreenFallback). */
const NO_CODE = ".wb-fallback";
/** An address that changes later than this after a press was not changed by it. */
const PRESS_MS = 1_000;
const GIVE_UP_MS = 60_000;
const SEND_MS = 60_000;
/** Hub takes no more at once (contracts, `workboardSpeedBodySchema`). */
const SEND_TIMES = 100;

/** The address that is drawn: the router's own is ahead of it by the drawing. */
let drawnKey: string | null = null;

export function useDrawnAddress(): void {
  const { key } = useLocation();
  useLayoutEffect(() => { drawnKey = key; }, [key]);
}

/** Starts with the page, before anything is drawn. */
export function watchSpeed(router: Router, build: string | null): void {
  let wait: { kind: Time["kind"]; to: Address; from: number; screenAt: number | null } | null = document.hidden ? null
    : { kind: "open", to: router.state.location, from: 0, screenAt: null };
  let pressedAt = -Infinity;
  let place = placeOf(router.state);
  let looking = false;

  const end = (ended: Time["ended"], now: number) => {
    if (wait === null) return;
    const { kind, to, from, screenAt } = wait;
    wait = null;
    // Of what is waited for, not of what is drawn: its code may be still on its way.
    const matches = matchRoutes(router.routes, to, router.basename) ?? [];
    const since = (at: number) => Math.min(Math.round(now - at), GIVE_UP_MS);
    tell({
      screen: `/${matches.flatMap(({ route }) => route.path ?? []).join("/")}`, view: viewOf(new URLSearchParams(to.search)), kind, ended,
      ms: since(from), waitMs: screenAt === null ? 0 : since(screenAt),
    }, build);
  };
  const look = () => {
    looking = false;
    const now = performance.now();
    if (wait === null) return;
    if (now - wait.from > GIVE_UP_MS) return end("timeout", now);
    const { navigation, location } = router.state;
    if (navigation.state === "idle" && drawnKey === location.key && document.querySelector(NO_CODE) === null) {
      wait.screenAt ??= now;
      if (!waits()) return end("drawn", now);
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
    const address = state.navigation.location ?? state.location;
    // Changed by the code itself, on the way to the screen that is waited for (a redirect, the period put back).
    if (wait !== null && (pressed === null || pressed <= wait.from)) {
      wait.to = address;
      return;
    }
    end("left", pressed ?? now);
    wait = { kind: "move", to: address, from: pressed ?? now, screenAt: null };
    lookAgain();
  });
  const leave = () => {
    end("left", performance.now());
    send();
  };
  document.addEventListener("visibilitychange", () => { if (document.hidden) leave(); });
  window.addEventListener("pagehide", leave);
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
  if (told.times.length === SEND_TIMES) send();
}

/** Beside everything the page does, and after it is gone: no answer is waited for, and what is lost is lost. */
function send(): void {
  if (told === null) return;
  clearTimeout(sending);
  navigator.sendBeacon(kernelOperations.workboardSpeed.path, new Blob([JSON.stringify(told)], { type: "application/json" }));
  told = null;
}
