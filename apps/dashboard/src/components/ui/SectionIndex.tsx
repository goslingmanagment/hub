import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import { useScrollToAnchor } from "@/lib/useScrollToAnchor";

type Item = { id: string; label: string; count?: number };

/** A document's own headings. The index follows the reading position without
 * pushing history entries as the reader scrolls. A named link can be shared. */
export function SectionIndex({ label, items, rail = false }: { label: string; items: readonly Item[]; rail?: boolean }) {
  const { hash, search, state } = useLocation();
  const navigate = useNavigate();
  const id = hash.slice(1);
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
  const requested = useRef<string | null>(null);
  const ids = items.map((item) => item.id).join(" ");
  useScrollToAnchor(id, items.some((item) => item.id === id));

  useEffect(() => {
    const index = nav.current;
    if (!index) return;
    const anchors = ids.split(" ");
    let frame = 0;
    function read() {
      frame = 0;
      const line = Math.max(100, Math.min(160, window.innerHeight * 0.18));
      let current = 0;
      anchors.forEach((target, i) => {
        const element = document.getElementById(target);
        if (element && element.getBoundingClientRect().top <= line) current = i;
      });
      if (window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 3) {
        // Several short sections can all share the last scroll position.
        // Keep a deliberate jump selectable there, including «Предыдущий».
        const target = anchors.indexOf(requested.current ?? id);
        current = target >= current ? target : anchors.length - 1;
      } else requested.current = null;
      setActive(current);
    }
    function queue() { if (!frame) frame = requestAnimationFrame(read); }
    const observer = new ResizeObserver(queue);
    observer.observe(document.body);
    window.addEventListener("scroll", queue, { passive: true });
    read();
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", queue);
      cancelAnimationFrame(frame);
    };
  }, [ids, id]);

  useEffect(() => {
    const list = nav.current?.querySelector<HTMLElement>(".hub-index-links");
    const link = list?.querySelector<HTMLElement>("a[aria-current]");
    if (!link || !list) return;
    if (link.offsetTop < list.scrollTop) list.scrollTop = link.offsetTop;
    else if (link.offsetTop + link.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = link.offsetTop + link.offsetHeight - list.clientHeight;
    }
  }, [active, ids]);

  const selected = Math.min(active, items.length - 1);
  const selectedId = items[selected]?.id;
  // At the end of a short document the scroll position alone cannot tell
  // the reader which heading the jump selected.
  useEffect(() => {
    if (!id || id !== selectedId) return;
    const target = document.getElementById(id);
    if (!target) return;
    const heading = target.matches("h2, h3") ? target : target.querySelector("h2, h3, summary .card-title");
    heading?.setAttribute("data-hub-heading", "current");
    return () => heading?.removeAttribute("data-hub-heading");
  }, [id, selectedId]);

  function jump(index: number, updateAddress = true) {
    const target = items[index];
    if (!target) return;
    requested.current = target.id;
    document.getElementById(target.id)?.scrollIntoView({ block: "start" });
    setActive(index);
    if (updateAddress && target.id !== id) {
      void navigate({ search, hash: "#" + target.id }, { replace: true, preventScrollReset: true, state });
    }
  }

  return (
    <nav ref={nav} className={rail ? "hub-index is-rail -my-1.5" : "hub-index -my-1.5"} aria-label={label}>
      <div className="hub-index-links">
        {items.map((item, index) => (
          <Link key={item.id} to={{ search, hash: "#" + item.id }} replace preventScrollReset state={state}
            onClick={(event) => {
              if (!event.button && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) jump(index, false);
            }}
            aria-current={index === selected ? "location" : undefined}>
            {item.label}{item.count !== undefined && <span>{item.count}</span>}
          </Link>
        ))}
      </div>
      <div className="hub-index-picker">
        <select className="select" aria-label={label} value={selected} onChange={(event) => jump(Number(event.target.value))}>
          {items.map((item, index) => (
            <option key={item.id} value={index}>{item.label}{item.count === undefined ? "" : ` (${item.count})`}</option>
          ))}
        </select>
        <button type="button" className="btn btn-icon" aria-label="Предыдущий раздел" disabled={selected <= 0} onClick={() => jump(selected - 1)}>
          <ChevronUp size={17} aria-hidden />
        </button>
        <button type="button" className="btn btn-icon" aria-label="Следующий раздел" disabled={selected >= items.length - 1} onClick={() => jump(selected + 1)}>
          <ChevronDown size={17} aria-hidden />
        </button>
      </div>
    </nav>
  );
}
