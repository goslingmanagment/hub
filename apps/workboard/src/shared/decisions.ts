import { teamLedgerQuestionsBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "./rows/useBuilt.js";

const ALL = {};

/**
 * The open questions «whose is this sale» the team's chat agent asked (`teamLedgerQuestions`, the owner's only, the
 * agency ledger's through Hub): those that wait for the owner are decisions, the chatters' own are information.
 * The words of a line of «Ждут вас» (screens/waiting): read only while the list has such a matter.
 */
export const useSaleQuestions = (enabled: boolean) => useAnswer(teamLedgerQuestionsBuilder, enabled ? ALL : null);
