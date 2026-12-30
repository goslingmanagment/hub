import { fanPulsePagesBuilder, fanSourcesBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "./rows/useBuilt.js";

/** Whose «Реактивация» this is. */

const ALL = {};

export const useSourceLinks = (enabled: boolean) => useAnswer(fanSourcesBuilder, enabled ? ALL : null);

/** The viewer's pages with their figures. */
const directory = {
  operation: fanPulsePagesBuilder.operation,
  build(...args: Parameters<typeof fanPulsePagesBuilder.build>) {
    // Keep the identity with the result. A new viewer of the rows can precede the refresh of `me`.
    const { userId, role } = args[2];
    return { ...fanPulsePagesBuilder.build(...args), userId, role };
  },
};

export const usePulsePages = (enabled: boolean) => useAnswer(directory, enabled ? ALL : null);
