import { BySpendListPage } from "./BySpendListPage.js";
import { BySpendPage } from "./BySpendPage.js";
import { FollowersPage } from "./FollowersPage.js";
import { OnePageGate } from "./frame.js";
import { GonePage } from "./GonePage.js";
import { SubscribersPage } from "./SubscribersPage.js";

export function FansSubscribersScreen() {
  return <OnePageGate><SubscribersPage /></OnePageGate>;
}
export function FansFollowersScreen() {
  return <OnePageGate><FollowersPage /></OnePageGate>;
}
export function FansGoneScreen() {
  return <OnePageGate><GonePage /></OnePageGate>;
}
export function FansBySpendScreen() {
  return <OnePageGate><BySpendPage /></OnePageGate>;
}
export function FansBySpendListScreen() {
  return <OnePageGate><BySpendListPage /></OnePageGate>;
}
