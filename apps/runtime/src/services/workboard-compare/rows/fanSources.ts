import { fanSourcesBuilder } from "@agency_hub_core/shared";

import { fanSources } from "../../fan-sources.ts";
import { rowsCheck } from "./check.ts";

export const fanSourcesCheck = rowsCheck({ builder: fanSourcesBuilder, questions: () => [{}], old: fanSources });
