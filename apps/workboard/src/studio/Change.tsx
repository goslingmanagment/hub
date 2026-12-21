import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import { display, movement, type Metric } from "@/screens/today/personalMetrics";

export function Change({ id, now, before }: { id: Metric; now: number | null; before: number | null }) {
  const change = movement(id, now, before);
  if (!change || now === null || before === null || now === before) return null;
  const Icon = now > before ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className={"change " + (change.tone === "good" ? "mint" : change.tone === "bad" ? "red" : "gray")}
      title={"Было " + display(id, before)}
    >
      <Icon size={14} strokeWidth={2.25} />
      <span className="sr">{now > before ? "Рост на " : "Снижение на "}</span>
      {change.text.replace(/^[+−]/, "")}
    </span>
  );
}
