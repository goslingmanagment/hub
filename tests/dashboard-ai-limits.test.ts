import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { QueryClient, QueryClientProvider } from "../apps/dashboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { aiChatterLimitsQuery, useAdminUpdateAiChatterLimit } from "../apps/dashboard/src/api/adminAiSpend.ts";
import { useAiLimit } from "../apps/dashboard/src/pages/people/data.ts";

const { read, save } = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock("../apps/dashboard/src/api/sdk.ts", () => ({ kernel: { adminAiChatterLimits: read, adminAiChatterLimitUpdate: save } }));

it("shows a saved or removed limit on the person card even if an earlier poll finishes late", async () => {
  const client = new QueryClient();
  const day = moscowToday();
  const today = aiChatterLimitsQuery(day);
  const past = aiChatterLimitsQuery("2025-01-01");
  const answer = (dailyLimitMicroUsd: number | null) => ({
    day, chatters: [{ userId: 1, dailyLimitMicroUsd }, { userId: 2, dailyLimitMicroUsd: 8 }],
  });
  let shown: (number | null | undefined)[];
  let update!: ReturnType<typeof useAdminUpdateAiChatterLimit>["mutateAsync"];
  function Card() {
    update = useAdminUpdateAiChatterLimit().mutateAsync;
    shown = [useAiLimit(1).data?.row?.dailyLimitMicroUsd, useAiLimit(2).data?.row?.dailyLimitMicroUsd];
    return null;
  }
  const limits = () => {
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Card)));
    return shown;
  };
  read.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce({ ...answer(1), day: past.queryKey[2] });
  await client.fetchQuery(today);
  await client.fetchQuery(past);
  expect(limits()).toEqual([1, 8]);

  let finish!: (value: ReturnType<typeof answer>) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const poll = client.prefetchQuery(today);
  save.mockResolvedValueOnce(answer(4));
  await update({ userId: 1, body: { dailyLimitMicroUsd: 4 } });
  finish(answer(1));
  await poll;
  expect(limits()).toEqual([4, 8]);
  expect(client.getQueryState(past.queryKey)?.isInvalidated).toBe(true);
  expect(client.getQueryData(past.queryKey)?.day).toBe(past.queryKey[2]);

  save.mockResolvedValueOnce(answer(null));
  await update({ userId: 1, body: { dailyLimitMicroUsd: null } });
  expect(limits()).toEqual([null, 8]);
  client.clear();
});
