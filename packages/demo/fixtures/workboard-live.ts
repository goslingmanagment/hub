import { WORKBOARD_LIVE_TOPICS, type KernelOperationResponse, type WorkboardLiveTopic } from "@agency_hub_core/contracts";

import { demoError, isDemoReply, queryString, type DemoHandler, type DemoHandlers, type DemoRequest } from "../core.ts";
import { fanPulseHandlers } from "./fan-pulse.ts";
import { fanSourceHandlers } from "./fan-sources.ts";
import { learnHandlers } from "./learn.ts";
import { mattersHandlers } from "./matters.ts";
import { personStartHandlers } from "./person-start.ts";
import { addDays, mskDay } from "./team-world.ts";
import { DEMO_RULE_FROM_DAYS } from "./team-stats.ts";

type Live = KernelOperationResponse<"workboardLive">;

/** One topic's hash moves once in this many seconds, the next one's after it: an open screen is seen re-reading. */
const LIVE_STEP_SECONDS = 30;

/** Answered at once, whatever `wait` says: the demo's server holds no request. */
function live(request: DemoRequest): Live | ReturnType<typeof demoError> {
  if (request.scenario === "live-off") return demoError(404, "Not Found", "Not found");
  const step = Math.floor(request.now.getTime() / 1000 / LIVE_STEP_SECONDS);
  const count = WORKBOARD_LIVE_TOPICS.length;
  const cursor = WORKBOARD_LIVE_TOPICS.map((_, index) => String(Math.floor((step + index) / count)));
  const since = queryString(request, "since")?.split(".");
  const changed: WorkboardLiveTopic[] = since === undefined ? [] : WORKBOARD_LIVE_TOPICS.filter((_, index) => since[index] !== cursor[index]);
  return { cursor: cursor.join("."), changed, build: "demo" };
}

/** The menu in one read: each part is what its own screen's fixture answers. */
function workboardNav(request: DemoRequest): KernelOperationResponse<"workboardNav"> {
  const read = <T>(handler: ((request: DemoRequest) => T) | undefined) => {
    const answer = handler?.(request);
    if (answer === undefined || isDemoReply(answer)) throw new Error("demo: a part of the menu has no answer");
    return answer as Exclude<T, ReturnType<typeof demoError>>;
  };
  const start = read<ReturnType<DemoHandler<"accountStart">>>(personStartHandlers.accountStart);
  const waiting = read<ReturnType<DemoHandler<"mattersWaiting">>>(mattersHandlers.mattersWaiting);
  const own = request.role === "owner" && request.narrow !== true;
  const part = waiting.products.find((product) => product.id === "workboard");
  return {
    ownName: start.person?.displayName ?? start.username,
    newcomer: request.role === "chatter" && start.start !== null && start.start.newcomer && start.start.done < start.start.total,
    learn: read<ReturnType<DemoHandler<"learnPages">>>(learnHandlers.learnPages).pages.length > 0,
    sources: request.narrow === true ? null : read<ReturnType<DemoHandler<"fanSources">>>(fanSourceHandlers.fanSources).sources.length,
    pulsePages: request.narrow === true ? null : read<ReturnType<DemoHandler<"fanPulsePages">>>(fanPulseHandlers.fanPulsePages).pages.length,
    waitingCount: own ? { value: part?.count ?? 0, unknown: part !== undefined && !part.checked } : { value: waiting.total, unknown: waiting.failed.length > 0 },
    ruleFrom: addDays(mskDay(request.now.getTime()), -DEMO_RULE_FROM_DAYS),
    ofapiEnabled: own ? true : null,
    hasOwnShifts: request.role === "chatter" && start.start?.newcomer !== true,
  };
}

export const workboardLiveHandlers: DemoHandlers = { workboardLive: live, shiftReportLive: live, workboardNav };
