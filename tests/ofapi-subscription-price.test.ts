import { describe, expect, it } from "vitest";

import { parseOfapiSubscriptionPayload } from "../apps/runtime/src/services/ofapi-subscription-projection.ts";
import { parseOfapiActiveFan } from "../apps/runtime/src/services/sync/ofapi-audience-sync.ts";

// The shape production sends: payload.user is the subscribing fan, and a fan
// who is a creator himself carries HIS page's price in user.subscribePrice.
function subscriptionPayload(subType: string, price: unknown, fanOwnPagePrice: number) {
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

function priceOf(price: unknown, fanOwnPagePrice = 25) {
  return parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber", price, fanOwnPagePrice))?.priceDollars;
}

describe("parseOfapiSubscriptionPayload price", () => {
  it("a creator-fan subscribing to a free page costs nothing, whatever his own page costs", () => {
    expect(parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber", "free", 5))?.priceDollars).toBe(0);
  });

  it("a creator-fan on a free trial costs nothing, whatever his own page costs", () => {
    expect(parseOfapiSubscriptionPayload(subscriptionPayload("new_subscriber_trial", "free", 12))?.priceDollars)
      .toBe(0);
  });

  it("reads free in any case and with spaces around it", () => {
    expect(priceOf("Free")).toBe(0);
    expect(priceOf("  FREE  ")).toBe(0);
  });

  it("takes the price he paid for our page from {PRICE}", () => {
    expect(priceOf("$13.47")).toBe(13.47);
    expect(priceOf("$4.99")).toBe(4.99);
    expect(priceOf("$0")).toBe(0);
    expect(priceOf("$0.00")).toBe(0);
  });

  it("an absent, unreadable or out-of-range {PRICE} is unknown, never the fan's own page price", () => {
    expect(priceOf(undefined, 4.99)).toBeNull();
    expect(priceOf("soon", 4.99)).toBeNull();
    expect(priceOf(4.99, 4.99)).toBeNull();
    expect(priceOf(null, 4.99)).toBeNull();
    expect(priceOf("$9999999999999999999999.00", 4.99)).toBeNull();
  });
});

describe("parseOfapiActiveFan price", () => {
  function activeFan(subscribedOnData: Record<string, unknown> | null, ownPagePrice = 25) {
    return parseOfapiActiveFan({
      id: 3000001,
      username: "creatorfan",
      name: "Creator Fan",
      subscribePrice: ownPagePrice,
      subscribedOnData,
    });
  }

  it("takes the relationship's own price", () => {
    expect(activeFan({ price: 4.99, regularPrice: 9.99 })?.priceDollars).toBe(4.99);
    expect(activeFan({ subscribePrice: 7 })?.priceDollars).toBe(7);
  });

  it("never takes a creator-fan's own page price for ours", () => {
    expect(activeFan(null)?.priceDollars).toBe(0);
    expect(activeFan({ status: "Active", subscribeAt: "2026-11-01T00:00:00+00:00" })?.priceDollars).toBe(0);
  });
});
