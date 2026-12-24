import { fanPulsePagesBuilder, fanSourcesBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "./rows/useBuilt.js";

/** Whose «Реактивация» this is. */

const ALL = {};

export const useSourceLinks = (enabled: boolean) => useAnswer(fanSourcesBuilder, enabled ? ALL : null);

/** The viewer's pages with their figures. */
export const usePulsePages = (enabled: boolean) => useAnswer(fanPulsePagesBuilder, enabled ? ALL : null);
