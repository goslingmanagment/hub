import { toast } from "@agency_hub_core/ui";
import { copyText } from "./hub";

/** Writes a text to the clipboard and says so; a refused clipboard says what to do instead. */
export async function copyAndSay(text: string, success: string): Promise<void> {
  if (await copyText(text)) toast.success(success);
  else toast.error("Буфер обмена недоступен. Выделите текст и скопируйте вручную.");
}
