import { useEffect, useState } from "react";

/** The host element to attach to and the side on which the plugin's element belongs. */
export type HostAnchor = { element: Element; side: "before" | "after" };

/**
 * Provides a plugin-owned element next to a host element without a plugin slot of its own.
 * Returns null while the host element is missing. `find` must be stable between renders.
 */
export function useHostMount(find: () => HostAnchor | null, enabled: boolean): HTMLElement | null {
  const [mount, setMount] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const element = document.createElement("div");
    element.dataset.m365Mount = "true";
    let anchor: Element | null = null;
    let timer: number | null = null;
    const sync = () => {
      timer = null;
      const next = find();
      if ((next?.element ?? null) === anchor && (!next || element.isConnected)) return;
      anchor = next?.element ?? null;
      if (next) next.element[next.side](element); else element.remove();
      setMount(next ? element : null);
    };
    // Streaming task messages mutate frequently, so check at most eight times per second.
    const observer = new MutationObserver(() => { timer ??= window.setTimeout(sync, 125); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-current"] });
    sync();
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      element.remove();
      setMount(null);
    };
  }, [enabled, find]);
  return mount;
}
