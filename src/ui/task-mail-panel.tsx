import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useHostNavigation, usePluginAction, type PluginDetailTabProps } from "@paperclipai/plugin-sdk/ui";
import type { MailReceiptStatus, OperationState } from "../governance/types.js";
import { actionStyles, Button } from "./action-controls.js";
import { useHostMount, type HostAnchor } from "./host-mount.js";
import { documentLocale, mailText } from "./mail-copy.js";
import { onMailChange, type MailEntry } from "./mail-entries.js";
import { MailTime } from "./mail-inbox.js";
import { MailReviewDialog } from "./mail-review.js";
import { mailStyles } from "./mail-styles.js";

type TaskMailRequest = { id: string; companyId: string; issueId: string; state: OperationState | "waiting_for_agent" | "waiting_for_owner"; snapshotHash?: string;
  reason?: "closed" | "stale" | "generation_changed" | "withdrawn" | "superseded" | "assignment" | "unavailable" | "expired" | null;
  expiresAt: string; receiptStatus: MailReceiptStatus | null; sentAt: string | null };

function linkedMailOperation(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.location.hash.match(/^#m365-mail-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i);
  return match?.[1]?.toLowerCase() ?? null;
}

function subscribeToMailLink(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/** The host gives task slots no company prefix, so links start from the task path `/<company>/issues/<task>`. */
const companyPath = (path: string) => new URL(`..${path}`, window.location.href).pathname;

const isOpen = (item: TaskMailRequest) => item.state === "pending" || item.state === "waiting_for_owner" || item.state === "waiting_for_agent";
const isPrevious = (item: TaskMailRequest) => ["invalidated", "expired", "rejected"].includes(item.state);

export function TaskMailPanel({ context }: PluginDetailTabProps) {
  const linkedOperation = useSyncExternalStore(subscribeToMailLink, linkedMailOperation, () => null);
  if (context.entityType !== "issue" || !context.companyId) return null;
  return <ScopedTaskMail key={JSON.stringify([context.companyId, context.userId, context.entityId, linkedOperation])} companyId={context.companyId} issueId={context.entityId} linkedOperation={linkedOperation} />;
}

function ScopedTaskMail({ companyId, issueId, linkedOperation }: { companyId: string; issueId: string; linkedOperation: string | null }) {
  const locale = documentLocale();
  const t = mailText(locale);
  const navigation = useHostNavigation();
  const list = usePluginAction("task-mail-list");
  const getLabels = usePluginAction("task-mail-inbox");
  const recheck = usePluginAction("task-mail-recheck");
  const [rows, setRows] = useState<TaskMailRequest[] | null>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [linkHandled, setLinkHandled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [unmatched, setUnmatched] = useState<string | null>(null);
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  const [labels, setLabels] = useState<Record<string, MailEntry>>({});
  // Keep the outcome of a decision in the card instead of moving it out of sight.
  const [decided, setDecided] = useState<string[]>([]);
  const busyRef = useRef(false);
  const generation = useRef(0);

  const read = useCallback(async () => {
    const next = await list({ issueId }) as TaskMailRequest[];
    if (!Array.isArray(next) || next.some(item => item.companyId !== companyId || item.issueId !== issueId)) throw new Error("scope_mismatch");
    return next;
  }, [companyId, issueId, list]);

  useEffect(() => {
    let active = true;
    async function refresh() {
      if (busyRef.current || document.visibilityState === "hidden") return;
      // Only the latest read may update the list.
      const current = ++generation.current;
      try {
        const next = await read();
        if (active && generation.current === current) setRows(next);
      } catch {
        if (active && generation.current === current) setRows([]);
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    const stopListening = onMailChange(() => void refresh());
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; generation.current++; clearInterval(timer); stopListening(); document.removeEventListener("visibilitychange", refresh); };
  }, [read]);

  async function checkAgain(operationId: string) {
    if (busyRef.current) return;
    const current = ++generation.current;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try {
      const result = await recheck({ issueId, operationId }) as { issueId: string; operationId: string; confirmed: boolean };
      if (result.issueId !== issueId || result.operationId !== operationId) throw new Error("scope_mismatch");
      const next = await read();
      if (generation.current === current) { setRows(next); setUnmatched(result.confirmed ? null : operationId); }
    } catch { if (generation.current === current) setError(true); }
    finally { busyRef.current = false; if (generation.current === current) setBusy(false); }
  }

  const current = rows?.filter(item => isOpen(item) || decided.includes(item.id)) ?? [];
  const earlier = rows?.filter(item => !current.includes(item)) ?? [];
  const history = earlier.filter(isPrevious);
  const open = current.filter(isOpen);
  const findComposer = useCallback((): HostAnchor | null => {
    const scope = origin?.closest('[data-testid="task-chat-thread"]') ?? document;
    // Current task chat first, then the classic issue chat.
    const composer = scope.querySelector('[data-testid="task-chat-composer-stack"], [data-testid="issue-chat-composer"]');
    return composer && { element: composer, side: "before" };
  }, [origin]);
  const mount = useHostMount(findComposer, Boolean(origin) && (current.length > 0 || error));

  // Subject and recipient are display hints. The review always loads and verifies the exact snapshot.
  const labelKey = open.filter(item => item.state === "pending").map(item => `${item.id}:${item.snapshotHash}`).join();
  useEffect(() => {
    if (!labelKey) return;
    let active = true;
    void getLabels({ issueId }).then(value => {
      if (!active || !Array.isArray(value)) return;
      setLabels(Object.fromEntries((value as MailEntry[]).filter(entry => entry.companyId === companyId && entry.issueId === issueId && entry.subject !== undefined)
        .map(entry => [entry.id, entry])));
    }).catch(() => { if (active) setLabels({}); });
    return () => { active = false; };
  }, [companyId, getLabels, issueId, labelKey]);

  // A link opens its review once the list is known. Without a pending request the dialog explains that.
  const pendingId = (id: string | null) => rows?.find(item => item.id === id && item.state === "pending");
  const linkOpen = Boolean(linkedOperation && rows && !linkHandled);
  useEffect(() => {
    if (!linkOpen || !pendingId(linkedOperation)) return;
    setLinkHandled(true);
    setReviewId(linkedOperation);
  }, [linkOpen]);
  const unavailable = linkOpen && !pendingId(linkedOperation);

  function closeReview(outcome?: OperationState) {
    if (reviewId && outcome) {
      setDecided(items => [...items, reviewId]);
      setRows(items => items?.map(item => item.id === reviewId ? { ...item, state: outcome } : item) ?? null);
    }
    setReviewId(null);
    setLinkHandled(true);
    if (!outcome && linkedOperation && linkedMailOperation() === linkedOperation) {
      // Drop the consumed link so that following the same link again reopens the review.
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }

  const row = (item: TaskMailRequest) => {
    const known = labels[item.id];
    const label = known && known.snapshotHash === item.snapshotHash ? known : undefined;
    return <article key={item.id} className="m365-mail-row">
      <div className="m365-mail-text">
        {label && <p className="m365-mail-subject" title={label.subject}>{label.subject || t.noSubject}</p>}
        {item.state === "pending"
          ? <p className={label ? "m365-muted" : undefined}>{label?.recipient && <>{t.to} {label.recipient} · </>}{t.expires} <MailTime value={item.expiresAt} locale={locale} />{!label && <> · {item.id.slice(0, 8)}</>}</p>
          : <p className={label ? "m365-muted" : undefined}>{t[item.receiptStatus ?? item.reason ?? item.state]} {item.sentAt && <MailTime value={item.sentAt} locale={locale} />}</p>}
        {item.state === "waiting_for_owner" && <a className="m365-link" {...navigation.linkProps(companyPath("/company/settings/instance/plugins/srahmel.m365"))}>{t.ownerLink}</a>}
        {(item.state === "waiting_for_agent" || item.state === "waiting_for_owner") && <p className="m365-muted"><MailTime value={item.expiresAt} locale={locale} /> · {item.id.slice(0, 8)}</p>}
        {item.receiptStatus === "unconfirmed" && unmatched === item.id && <p role="status">{t.unmatched}</p>}
      </div>
      {item.receiptStatus === "unconfirmed" && <Button disabled={busy} onClick={() => void checkAgain(item.id)}>{t.recheck}</Button>}
      {item.state === "pending" && <Button variant={open.length === 1 ? "primary" : "secondary"} disabled={busy} onClick={() => setReviewId(item.id)}>{t.review}</Button>}
    </article>;
  };

  const heading = open.length === 1 ? t.openOne : open.length ? `${open.length} ${t.openMany}` : t.title;
  const card = (current.length > 0 || error) && <section className="m365-ui m365-mail-card" aria-label={heading}>
    <div className="m365-mail-head"><strong>{heading}</strong><a className="m365-muted" {...navigation.linkProps(companyPath("/emails"))}>{t.inbox}</a></div>
    {error && <p role="alert">{t.error}</p>}
    {current.map(row)}
  </section>;
  const inline = !mount && card;
  const reviewed = pendingId(reviewId);
  return <>
    <style>{actionStyles + mailStyles}</style>
    {/* The host frames this slot even without content, so an empty slot hides its own frame. */}
    <span ref={setOrigin} hidden className={inline || earlier.length ? undefined : "m365-empty"} />
    {mount && card && createPortal(card, mount)}
    {inline}
    {earlier.length > 0 && <section className="m365-ui" aria-label={t.title}>
      <strong>{t.title}</strong>
      {earlier.filter(item => !isPrevious(item)).map(row)}
      {history.length > 0 && <details>
        <summary>{t.history} ({history.length})</summary>
        {history.map(item => <p key={item.id}>{t[item.reason ?? item.state]} · <code>{item.id.slice(0, 8)}</code></p>)}
      </details>}
    </section>}
    {(reviewId || unavailable) && <MailReviewDialog key={reviewId ?? "unavailable"} companyId={companyId} issueId={issueId} operationId={reviewId} locale={locale}
      current={{ pending: Boolean(reviewed), snapshotHash: reviewed?.snapshotHash }} onClose={closeReview} />}
  </>;
}
