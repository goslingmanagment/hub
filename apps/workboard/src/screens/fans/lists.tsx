import { BySpendListPage } from "./BySpendListPage.js";
import { BySpendPage } from "./BySpendPage.js";
import { FollowersPage } from "./FollowersPage.js";
import { FansFrame, OnePageGate, PageHeader } from "./frame.js";
import { GonePage } from "./GonePage.js";
import { SubscribersPage } from "./SubscribersPage.js";

export function FansSubscribersScreen() {
  return <FansFrame><OnePageGate><SubscribersPage /></OnePageGate></FansFrame>;
}
export function FansFollowersScreen() {
  return <FansFrame><OnePageGate><FollowersPage /></OnePageGate></FansFrame>;
}
export function FansGoneScreen() {
  return <FansFrame><OnePageGate><PageHeader /><GonePage /></OnePageGate></FansFrame>;
}
export function FansBySpendScreen() {
  return <FansFrame><OnePageGate><BySpendPage /></OnePageGate></FansFrame>;
}
export function FansBySpendListScreen() {
  return <FansFrame><OnePageGate><BySpendListPage /></OnePageGate></FansFrame>;
}
