import { part } from "@/shared/part";

/** Preloading and opening the team list share the same lazy component, even on a cold visit. */
export const TeamWaiting = part(() => import("./index.js").then((module) => ({ default: module.WaitingScreen })));
