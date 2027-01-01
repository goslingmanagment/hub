import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { customOrderCode, linkedCustomOrder } from "@agency_hub_core/shared";
import { orderLink } from "@/shared/rows/ahead";
import { consoleHref } from "@/shared/links";
import "./waiting.css";

function insideLink(link: string) {
  const order = linkedCustomOrder(link);
  return order === null ? { to: link.slice("/workboard".length) || "/" } : orderLink(customOrderCode(order));
}

/** A matter's link: Workboard's own (`/workboard/…`) inside the app, the console's by a page load. */
export function goLink(link: string, children: ReactNode): ReactNode {
  if (link.startsWith("/workboard/") || link === "/workboard") {
    return <Link {...insideLink(link)} className="wt-go">{children}</Link>;
  }
  return <a href={consoleHref(link)} className="wt-go">{children}</a>;
}

/**
 * A line that opens what it is about: the whole line is the press (waiting.css stretches the link over it), a quiet
 * chevron at its end instead of the word, which a screen reader still hears.
 */
export function rowLink(link: string, label: ReactNode): ReactNode {
  return goLink(link, (
    <span className="wt-open">
      <span className="ui-sr-only">{label}</span>
      <ChevronRight size={18} strokeWidth={1.75} aria-hidden />
    </span>
  ));
}

/**
 * The list's link (`WaitingContext.link`): a line that only opens what it is about («Открыть», «Открыть доску») is a
 * whole-row link with a chevron; a named way on («В выплатах») keeps its words.
 */
export function lineLink(link: string, label: ReactNode): ReactNode {
  return label === "Открыть" || label === "Открыть доску" ? rowLink(link, label) : goLink(link, label);
}

/** A line's title as its link: the title's own ink with a quiet line under it, Workboard's own inside the app. */
export function titleLink(link: string, children: ReactNode): ReactNode {
  if (link.startsWith("/workboard/") || link === "/workboard") {
    return <Link {...insideLink(link)} className="wt-link">{children}</Link>;
  }
  return <a href={consoleHref(link)} className="wt-link">{children}</a>;
}
