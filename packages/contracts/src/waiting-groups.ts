/** «Ждут вас»'s groups: the one table is packages/shared/src/waiting-groups.ts, which Workboard's rows are counted by too. */
export {
  CUSTOM_FINDING_KIND, HUB_WAITING_PATH, MATTER_INFO_KINDS, WAITING_GROUPS, WAITING_GROUP_IDS, WAITING_PRODUCTS, WAITING_PRODUCT_IDS,
  WAITING_TONES, WORKBOARD_WAITING_PATH, isMatterInfoKind, waitingGroupLink, waitingGroupOf, waitingProductOf, waitingSinceOf,
  waitingToneOf, waitsInContentops, worstWaitingTone,
  type WaitingGroup, type WaitingGroupId, type WaitingProductId, type WaitingTone,
} from "@agency_hub_core/shared";
