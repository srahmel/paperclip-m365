import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePluginAction, type PluginDetailTabProps } from "@paperclipai/plugin-sdk/ui";
import type { MailReceiptStatus, OperationState } from "../governance/types.js";
import { PreviewExpiry, previewIsCurrent, type OperationPreview } from "./governance-model.js";
import { buildOperationPreview, type PreviewModel } from "./operation-preview-model.js";
import { OperationPreviewContent } from "./operation-preview.js";
import { emptyAttachmentEdit, encodeSelectedFile, TaskMailAttachments } from "./task-mail-attachments.js";
import { actionStyles, Button } from "./action-controls.js";

type TaskMailRequest = { id: string; companyId: string; issueId: string; state: OperationState | "waiting_for_agent" | "waiting_for_owner"; snapshotHash?: string;
  reason?: "closed" | "stale" | "generation_changed" | "withdrawn" | "assignment" | "unavailable" | "expired" | null;
  expiresAt: string; receiptStatus: MailReceiptStatus | null; sentAt: string | null };

// Without left or right, the fixed notice keeps the horizontal position of the task column.
const noticeStyles = `
.m365-ui .m365-mail-notice { position: fixed; top: 4rem; z-index: 20; max-width: calc(100vw - 2rem); border-radius: 8px; box-shadow: 0 4px 16px rgb(0 0 0 / .35); }
`;

const dialogDivider = "1px solid var(--border, #808080)";

function linkedMailOperation(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.location.hash.match(/^#m365-mail-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i);
  return match?.[1]?.toLowerCase() ?? null;
}

function subscribeToMailLink(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

const copy = {
  de: {
    title: "Microsoft 365 · E-Mail-Versand", review: "E-Mail prüfen", send: "Geprüfte Mail jetzt senden", reject: "Ablehnen", close: "Schließen",
    error: "Der aktuelle Versandstatus konnte nicht sicher gelesen oder geändert werden. Aktualisiere die Ansicht.", expires: "Freigabe möglich bis",
    unavailable: "Die verlinkte Versandfreigabe ist abgelaufen oder nicht verfügbar.",
    waiting_for_owner: "Eine E-Mail wartet auf deine Freigabe, kann aber noch nicht geöffnet werden: Für das Microsoft-Konto ist kein Kontoinhaber hinterlegt. Melde dich in den Microsoft-365-Einstellungen für dieses Konto erneut an. Der Agent muss die E-Mail danach neu vorbereiten.",
    ownerLink: "Microsoft-365-Einstellungen öffnen",
    noticeOne: "1 E-Mail wartet auf Versandfreigabe", noticeMany: "E-Mails warten auf Versandfreigabe",
    waiting_for_agent: "Der zuständige Agent hat einen Fehler gemeldet. Die Anfrage bleibt offen. Sobald der Agent wieder verfügbar ist, kannst du die E-Mail prüfen.",
    closed: "Aufgabe abgeschlossen oder abgebrochen. Kein Versand möglich.",
    assignment: "Die Zuweisung hat sich geändert. Kein Versand möglich.",
    stale: "Die Verbindung oder Berechtigung hat sich geändert. Die bisherige Freigabe ist ungültig.",
    generation_changed: "Die Verbindung wurde erneuert oder getrennt. Für den Versand ist eine neue Prüfung erforderlich.",
    withdrawn: "Die Anfrage wurde ausdrücklich zurückgezogen. Kein Versand möglich.",
    recheck: "Gesendete Elemente erneut prüfen",
    history: "Frühere Anfragen", unmatched: "Kein eindeutiger Versandnachweis gefunden. Es wurde nichts gesendet.",
    pending: "Wartet auf Versandfreigabe", approved: "Freigegeben", executing: "Versand läuft", rejected: "Abgelehnt", expired: "Freigabe abgelaufen", invalidated: "Anfrage ungültig",
    succeeded: "Von Microsoft angenommen. Prüfung in Gesendete Elemente läuft.", failed: "Versand fehlgeschlagen", unknown: "Versandstatus offen. Prüfung in Gesendete Elemente läuft.",
    confirmed: "Versand in Gesendete Elemente bestätigt", unconfirmed: "Versandstatus offen. Ein erneuter Versand könnte eine Doppelmail erzeugen.",
  },
  en: {
    title: "Microsoft 365 · Email sending", review: "Review email", send: "Send reviewed email now", reject: "Reject", close: "Close",
    error: "The current send status could not be read or changed safely. Refresh this view.", expires: "Review before",
    unavailable: "The linked approval has expired or is unavailable.",
    waiting_for_owner: "An email is awaiting your approval but cannot be opened yet: this Microsoft account has no owner on record. Sign in to this account again in the Microsoft 365 settings. The agent must then prepare the email again.",
    ownerLink: "Open Microsoft 365 settings",
    noticeOne: "1 email awaiting your approval", noticeMany: "emails awaiting your approval",
    waiting_for_agent: "The assigned agent encountered an error. This request is still pending. You can review it once the agent is available again.",
    closed: "Task closed or cancelled. Sending is disabled.",
    assignment: "Assignment changed. Sending is disabled.",
    stale: "The account or permissions changed. The previous request is invalid.",
    generation_changed: "The connection was renewed or disconnected. Sending requires a new review.",
    withdrawn: "This request was explicitly withdrawn. Sending is disabled.",
    recheck: "Check Sent Items again",
    history: "Previous requests", unmatched: "No unique receipt found. No email was sent by this check.",
    pending: "Awaiting approval to send", approved: "Approved", executing: "Sending", rejected: "Rejected", expired: "Approval expired", invalidated: "Request invalidated",
    succeeded: "Accepted by Microsoft. Checking Sent Items.", failed: "Sending failed", unknown: "Send status uncertain. Checking Sent Items.",
    confirmed: "Sending confirmed in Sent Items", unconfirmed: "Send status uncertain. Sending again could produce a duplicate.",
  },
};

export function TaskMailPanel({ context }: PluginDetailTabProps) {
  const linkedOperation = useSyncExternalStore(subscribeToMailLink, linkedMailOperation, () => null);
  if (context.entityType !== "issue" || !context.companyId) return null;
  return <ScopedTaskMail key={JSON.stringify([context.companyId, context.userId, context.entityId, linkedOperation])} companyId={context.companyId} issueId={context.entityId} linkedOperation={linkedOperation} />;
}

function ScopedTaskMail({ companyId, issueId, linkedOperation }: { companyId: string; issueId: string; linkedOperation: string | null }) {
  const locale = typeof document === "undefined" ? "en" : document.documentElement.lang;
  const t = locale.toLowerCase().startsWith("de") ? copy.de : copy.en;
  const list = usePluginAction("task-mail-list");
  const getPreview = usePluginAction("task-mail-preview");
  const send = usePluginAction("task-mail-send");
  const reject = usePluginAction("task-mail-reject");
  const recheck = usePluginAction("task-mail-recheck");
  const editAttachments = usePluginAction("task-mail-edit-attachments");
  const [rows, setRows] = useState<TaskMailRequest[] | null>(null);
  const [review, setReview] = useState<{ preview: OperationPreview; model: PreviewModel } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [unmatched, setUnmatched] = useState<string | null>(null);
  const [attachmentEdit, setAttachmentEdit] = useState(emptyAttachmentEdit);
  const busyRef = useRef(false);
  const generation = useRef(0);
  const openedLink = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [card, setCard] = useState<HTMLElement | null>(null);
  const [cardVisible, setCardVisible] = useState(true);

  // Paperclip opens long tasks at the latest comment, which leaves this card far above the visible area.
  useEffect(() => {
    if (!card) return;
    const observer = new IntersectionObserver(entries => setCardVisible(entries.at(-1)!.isIntersecting));
    observer.observe(card);
    return () => observer.disconnect();
  }, [card]);

  useEffect(() => {
    let active = true;
    let loading = false;
    async function refresh() {
      if (loading || busyRef.current || document.visibilityState === "hidden") return;
      const current = generation.current;
      loading = true;
      try {
        const next = await list({ issueId }) as TaskMailRequest[];
        if (!Array.isArray(next) || next.some(item => item.companyId !== companyId || item.issueId !== issueId)) throw new Error("scope_mismatch");
        if (active && generation.current === current) {
          setRows(next);
          setReview(value => next.some(item => item.id === value?.preview.operation.id && item.state === "pending" &&
            (!item.snapshotHash || item.snapshotHash === value.preview.snapshotHash)) ? value : null);
        }
      } catch {
        if (active && generation.current === current) { setRows([]); setReview(null); }
      } finally { loading = false; }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; generation.current++; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [companyId, issueId, list]);

  useEffect(() => {
    if (!review) return;
    const timer = new PreviewExpiry();
    timer.start(review.preview.snapshot.expiresAt, () => setReview(null));
    return () => timer.stop();
  }, [review]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    const current = ++generation.current;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try { await action(); }
    catch { if (generation.current === current) { setReview(null); setError(true); } }
    finally { busyRef.current = false; if (generation.current === current) setBusy(false); }
  }, []);

  const decision = (approve: boolean) => run(async () => {
    if (!review?.model.approvable || !previewIsCurrent(review.preview) || (approve && attachmentsChanged)) throw new Error("preview_expired");
    const current = generation.current;
    const operationId = review.preview.operation.id;
    setReview(null);
    const outcome = await (approve ? send : reject)({ issueId, operationId, snapshotHash: review.preview.snapshotHash }) as {
      companyId: string; issueId: string; id: string; state: OperationState;
    };
    if (outcome.companyId !== companyId || outcome.issueId !== issueId || outcome.id !== operationId) throw new Error("scope_mismatch");
    if (generation.current === current) setRows(items => items?.map(item => item.id === operationId ? { ...item, state: outcome.state } : item) ?? null);
  });

  const attachmentsChanged = Boolean(attachmentEdit.picked.length || attachmentEdit.issueAttachmentIds.length || attachmentEdit.remove.length);
  const canSend = Boolean(review?.model.approvable) && !busy && !attachmentsChanged;
  const attachedFiles = (review?.preview.snapshot.payload as { message?: { attachments?: { name: string; contentBytes: string }[] } } | undefined)?.message?.attachments ?? [];

  const acceptPreview = useCallback(async (value: unknown, operationId: string, current: number) => {
    const preview = value as OperationPreview;
    if (preview.snapshot.companyId !== companyId || preview.snapshot.issueId !== issueId || preview.operation.id !== operationId || !previewIsCurrent(preview)) throw new Error("scope_mismatch");
    const model = await buildOperationPreview(preview);
    if (generation.current === current && previewIsCurrent(preview)) {
      setAttachmentEdit(emptyAttachmentEdit);
      setReview({ preview, model });
    }
  }, [companyId, issueId]);

  const openReview = useCallback((operationId: string) => run(async () => {
    const current = generation.current;
    await acceptPreview(await getPreview({ issueId, operationId }), operationId, current);
  }), [acceptPreview, getPreview, issueId, run]);

  useEffect(() => {
    if (!linkedOperation || !rows || busy || openedLink.current) return;
    openedLink.current = true;
    if (rows.some(item => item.id === linkedOperation && item.state === "pending")) void openReview(linkedOperation);
    else setUnavailable(true);
  }, [busy, linkedOperation, openReview, rows]);

  const showDialog = Boolean(review || unavailable || (linkedOperation && error));
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!showDialog || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [showDialog]);

  function closeReview() {
    setReview(null);
    setUnavailable(false);
    setError(false);
    if (linkedOperation && linkedMailOperation() === linkedOperation) {
      // Drop the consumed link so that following the same link again reopens the review.
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }

  if (!rows?.length && !error && !showDialog) return null;
  const previous = (item: TaskMailRequest) => ["invalidated", "expired", "rejected"].includes(item.state);
  const history = rows?.filter(previous) ?? [];
  const waiting = rows?.filter(item => item.state === "pending" || item.state === "waiting_for_owner") ?? [];
  function showWaiting() {
    if (waiting.length === 1 && waiting[0]!.state === "pending") void openReview(waiting[0]!.id);
    else card?.scrollIntoView({ block: "center" });
  }
  return <section ref={setCard} className="m365-ui" aria-label={t.title}>
    <style>{actionStyles + noticeStyles}</style>
    {!cardVisible && !showDialog && waiting.length > 0 && <div className="m365-mail-notice">
      <Button variant="primary" disabled={busy} onClick={showWaiting}>↑ {waiting.length === 1 ? t.noticeOne : `${waiting.length} ${t.noticeMany}`}</Button>
    </div>}
    <h3>{t.title}</h3>
    {rows?.length ? <a href="../company/settings/instance/plugins/srahmel.m365#m365-inbox" style={{ textDecoration: "underline" }}>
      {t === copy.de ? "Meine Versandfreigaben" : "My email approvals"}
    </a> : null}
    {error && !showDialog && <p role="alert">{t.error}</p>}
    {rows?.filter(item => !previous(item)).map(item => <article key={item.id}>
      <p>{t[item.receiptStatus ?? item.reason ?? item.state]} {item.sentAt && <time dateTime={item.sentAt}>{new Date(item.sentAt).toLocaleString(locale)}</time>}</p>
      {item.state === "waiting_for_owner" && <a href="../company/settings/instance/plugins/srahmel.m365#m365-inbox" style={{ textDecoration: "underline" }}>{t.ownerLink}</a>}
      {(item.state === "waiting_for_agent" || item.state === "waiting_for_owner") && <p><time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString(locale)}</time> · {item.id.slice(0, 8)}</p>}
      {item.receiptStatus === "unconfirmed" && <Button disabled={busy} onClick={() => void run(async () => {
        const current = generation.current;
        const result = await recheck({ issueId, operationId: item.id }) as { issueId: string; operationId: string; confirmed: boolean };
        if (result.issueId !== issueId || result.operationId !== item.id) throw new Error("scope_mismatch");
        const next = await list({ issueId }) as TaskMailRequest[];
        if (!Array.isArray(next) || next.some(row => row.companyId !== companyId || row.issueId !== issueId)) throw new Error("scope_mismatch");
        if (generation.current === current) { setRows(next); setUnmatched(result.confirmed ? null : item.id); }
      })}>{t.recheck}</Button>}
      {item.receiptStatus === "unconfirmed" && unmatched === item.id && <p role="status">{t.unmatched}</p>}
      {item.state === "pending" && <>
        <p>{t.expires} <time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString(locale)}</time> · {item.id.slice(0, 8)}</p>
        <Button disabled={busy} onClick={() => void openReview(item.id)}>{t.review}</Button>
      </>}
    </article>)}
    {history.length > 0 && <details>
      <summary>{t.history} ({history.length})</summary>
      {history.map(item => <p key={item.id}>{t[item.reason ?? item.state]} · <code>{item.id.slice(0, 8)}</code></p>)}
    </details>}
    {showDialog && <dialog ref={dialogRef} aria-label={t.review} onCancel={event => { event.preventDefault(); closeReview(); }}
      style={{ position: "fixed", inset: 0, margin: "auto", width: "min(44rem, calc(100% - 1rem))", maxHeight: "85dvh", overflow: "hidden", padding: 0,
        border: dialogDivider, borderRadius: "0.75rem", background: "var(--background, Canvas)", color: "var(--foreground, CanvasText)" }}>
      <div style={{ display: "flex", flexDirection: "column", maxHeight: "calc(85dvh - 2px)" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", padding: "0.75rem", borderBottom: dialogDivider }}>
          <h4 style={{ fontWeight: 700 }}>{t.review}</h4>
          <Button onClick={closeReview}>{t.close}</Button>
        </header>
        <div tabIndex={0} style={{ minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", padding: "0.75rem" }}>
          {unavailable && <p role="alert">{t.unavailable}</p>}
          {error && <p role="alert">{t.error}</p>}
          {review && <>
            <OperationPreviewContent model={review.model} locale={locale} />
            {(review.preview.snapshot.payload as { version?: number }).version !== 2 && <TaskMailAttachments companyId={companyId} issueId={issueId} operationId={review.preview.operation.id}
              attached={attachedFiles.map(file => ({ name: file.name, bytes: file.contentBytes.length / 4 * 3 - (file.contentBytes.match(/=*$/)?.[0].length ?? 0) }))}
              edit={attachmentEdit} setEdit={setAttachmentEdit} locale={locale} busy={busy} apply={() => void run(async () => {
                const operationId = review.preview.operation.id;
                const current = generation.current;
                const files = await Promise.all(attachmentEdit.picked.map(encodeSelectedFile));
                await acceptPreview(await editAttachments({ issueId, operationId, snapshotHash: review.preview.snapshotHash, files,
                  issueAttachmentIds: attachmentEdit.issueAttachmentIds, remove: attachmentEdit.remove }), operationId, current);
              })} />}
          </>}
        </div>
        {review && <footer className="m365-actions m365-mail-actions" style={{ padding: "0.75rem", borderTop: dialogDivider }}>
          <Button variant="primary" disabled={!canSend} onClick={() => void decision(true)}>{t.send}</Button>
          <Button variant="danger" disabled={busy} onClick={() => void decision(false)}>{t.reject}</Button>
        </footer>}
      </div>
    </dialog>}
  </section>;
}
