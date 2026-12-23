import { leadOnly } from "@/shared/leadOnly";

/** Preloading and opening the team list share the same lazy component, even on a cold visit. */
export const TeamWaiting = leadOnly(() => import("./index.js").then((module) => ({ default: module.WaitingScreen })));
