import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import type { FanSourceBoard, FanSourceHoldBody } from "@agency_hub_core/contracts";
import { toast } from "sonner";
import { kernel } from "@/shared/hub";
import type { Row } from "./model.js";

type Step = { row: Row; action: FanSourceHoldBody["action"] };

// No link exists before the server confirms the turn. Never open a tab for a timer, hover,
// archive read or keyboard navigation. No message or draft leaves Workboard.
function destination() {
  let tab: Window | null = null;
  try {
    tab = window.open("about:blank", "_blank");
    if (!tab) return null;
    tab.opener = null;
    tab.document.title = "Workboard · ChatSpace";
    tab.document.body.textContent = "Проверяем, свободен ли чат…";
    return tab;
  } catch {
    tab?.close();
    return null;
  }
}

export function useTurn(binding: number, queryKey: readonly unknown[]) {
  const client = useQueryClient();
  const running = useRef(false);
  const mutation = useMutation({
    mutationFn: ({ row, action }: Step) => kernel.fanSourceHold({
      params: { binding: String(binding), member: String(row.id) },
      body: { version: row.version, revision: row.work.revision, action },
    }),
    retry: false, networkMode: "always", meta: { suppressGlobalError: true },
  });
  async function take(row: Row, action: Step["action"]) {
    if (running.current) return false;
    const tab = action === "open" ? destination() : null;
    if (action === "open" && !tab) {
      toast.error("Разрешите Workboard открывать вкладки. Чат остался в очереди.");
      return false;
    }
    running.current = true;
    try {
      const result = await mutation.mutateAsync({ row, action });
      if (result.chat && action === "open" && result.chat.fan === row.ref
        && /^[1-9]\d{0,29}$/.test(result.chat.account) && /^[1-9]\d{0,29}$/.test(result.chat.fan)) {
        const url = `https://chat.onlymonster.ai/accounts/${result.chat.account}/chats/${result.chat.fan}`;
        if (tab && !tab.closed) {
          // A cross-window location.replace inherits the caller's referrer policy.
          // Navigate from the new tab itself, with no referrer and no opener.
          const link = tab.document.createElement("a");
          link.href = url;
          link.rel = "noopener noreferrer";
          link.referrerPolicy = "no-referrer";
          link.textContent = "Открыть ChatSpace";
          tab.document.body.replaceChildren(link);
          link.click();
        }
      } else {
        tab?.close();
        if (action === "open") {
          if (import.meta.env.MODE === "demo") toast("Демо · чат взят в работу на 10 минут");
          else toast.error("Не удалось подтвердить адрес чата. Верните его в очередь или попробуйте ещё раз.");
        }
      }
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData<FanSourceBoard>(queryKey, (board) => board && ({
        ...board, rows: board.rows.map((r) =>
          r.id === row.id && r.version === row.version && r.work.revision < result.revision
            ? { ...r, work: { ...r.work, revision: result.revision, hold: result.hold } } : r),
      }));
      return true;
    } catch (error) {
      tab?.close();
      toast.error(hubErrorStatus(error) === 409 ? "Чат изменился или уже в работе. Обновляем очередь."
        : "Не удалось подтвердить действие. Проверьте обновлённый список.");
      return false;
    } finally {
      running.current = false;
      void client.invalidateQueries({ queryKey, exact: true });
    }
  }
  return { take, working: mutation.isPending };
}
