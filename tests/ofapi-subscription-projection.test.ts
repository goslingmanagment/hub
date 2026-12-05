import { describe, expect, it } from "vitest";

import { parseOfapiSubscriptionPayload } from "../apps/runtime/src/services/ofapi-subscription-projection.ts";

// The shape production sends: payload.user is the subscribing fan, and a fan
// who is a creator himself carries HIS page's price in user.subscribePrice.
function subscriptionPayload(subType: string, price: string | undefined, fanOwnPagePrice: number) {
  return {
    id: "2000001",
    type: "subscribed",
    subType,
    createdAt: "2026-12-01T10:00:00+00:00",
    replacePairs: {
      "{SUBSCRIBER_LINK}": "<a href='https://onlyfans.com/u1'>u1</a>",
      ...(price === undefined ? {} : { "{PRICE}": price }),
    },
    user: {
      id: 3000001,
      name: "Creator Fan",
      username: "creatorfan",
      isPerformer: true,
      subscribePrice: fanOwnPagePrice,
      lastSeen: "2026-12-01T09:59:00+00:00",
    },
  };
}

describe("parseOfapiSubscriptionPayload price", () => {
  it("a creator-fan subscribing to a free page costs nothing, whatever his own page costs", () => {
    const parsed = parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber", "free", 5));
    expect(parsed?.priceDollars).toBe(0);
  });

  it("a creator-fan on a free trial costs nothing, whatever his own page costs", () => {
    const parsed = parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber_trial", "free", 12));
    expect(parsed?.priceDollars).toBe(0);
  });

  it("takes the price he paid for our page from {PRICE}", () => {
    const parsed = parseOfapiSubscriptionPayload(subscriptionPayload("returning_subscriber", "$13.47", 25));
    expect(parsed?.priceDollars).toBe(13.47);
  });

  it("an absent or unreadable {PRICE} is unknown, never the fan's own page price", () => {
    expect(parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber", undefined, 4.99))?.priceDollars)
      .toBeNull();
    expect(parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber", "soon", 4.99))?.priceDollars)
      .toBeNull();
  });
});
