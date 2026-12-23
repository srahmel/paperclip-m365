import { useEffect, useState } from "react";

// Current task chat first, then the classic issue chat.
const composerSelector = '[data-testid="task-chat-composer-stack"], [data-testid="issue-chat-composer"]';

/**
 * Provides an element directly above the task's composer, where Paperclip shows its own pending requests.
 * Returns null when the task has no composer, so the caller can render in its regular slot.
 */
export function useComposerMount(origin: HTMLElement | null, enabled: boolean): HTMLElement | null {
  const [mount, setMount] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!origin || !enabled) return;
    const element = document.createElement("div");
    element.dataset.m365MailCard = "true";
    let anchor: Element | null = null;
    let timer: number | null = null;
    const sync = () => {
      timer = null;
      const scope = origin.closest('[data-testid="task-chat-thread"]') ?? document;
      const next = scope.querySelector(composerSelector);
      if (next === anchor && (!next || element.isConnected)) return;
      anchor = next;
      if (next) next.before(element); else element.remove();
      setMount(next ? element : null);
    };
    // Streaming task messages mutate frequently, so check at most eight times per second.
    const observer = new MutationObserver(() => { timer ??= window.setTimeout(sync, 125); });
    observer.observe(document.body, { childList: true, subtree: true });
    sync();
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      element.remove();
      setMount(null);
    };
  }, [origin, enabled]);
  return mount;
}
