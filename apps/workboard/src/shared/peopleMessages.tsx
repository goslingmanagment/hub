import { useMutation, useQuery } from "@tanstack/react-query";
import type { PeopleMessagePressBody } from "@agency_hub_core/contracts";
import { PeopleMessageSendView } from "@agency_hub_core/ui/people/MessageSend";
import { kernel } from "./hub.js";
import { useMe } from "./useMe.js";

type Who = { person: string; userId?: undefined } | { userId: number; person?: undefined };

/** Whether the text can go to them, and to whom: a screen whose text is still being counted asks for it meanwhile. */
export function usePeopleMessageRecipient(kind: PeopleMessagePressBody["kind"], who: Who, asked = true) {
  const { isOwner } = useMe();
  return useQuery({
    queryKey: ["system", "people-messages", "recipient", kind, who.person ?? null, who.userId ?? null],
    queryFn: ({ signal }) => kernel.peopleMessageRecipient({ query: { kind, ...(who.person !== undefined ? { person: who.person } : { userId: who.userId }) } }, { signal }),
    enabled: isOwner && asked,
    staleTime: 60_000,
  });
}

/**
 * Сообщения людям (package S): the owner's press beside the payout text (packages/ui people/MessageSend.tsx draws it).
 * `off` — the text is being counted anew.
 */
export function PeopleMessageSend({ kind, who, text, off = false }: { kind: PeopleMessagePressBody["kind"]; who: Who; text: string; off?: boolean }) {
  const recipient = usePeopleMessageRecipient(kind, who);
  const press = useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: () => kernel.peopleMessagePress({ body: { kind, ...(who.person !== undefined ? { person: who.person } : { userId: who.userId }), text } }),
  });
  const state = press.isSuccess ? { state: "done" as const, answer: press.data } : press.isError ? { state: "failed" as const } : { state: press.isPending ? "pending" as const : "idle" as const };
  return <PeopleMessageSendView recipient={recipient.data} press={state} off={off} onPress={() => press.mutate()} />;
}
