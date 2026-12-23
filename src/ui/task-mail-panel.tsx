import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { usePluginAction, type PluginDetailTabProps } from "@paperclipai/plugin-sdk/ui";
import type { MailReceiptStatus, OperationState } from "../governance/types.js";
import { PreviewExpiry, previewIsCurrent, type OperationPreview } from "./governance-model.js";
import { buildOperationPreview, type PreviewModel } from "./operation-preview-model.js";
import { OperationPreviewContent } from "./operation-preview.js";
import { emptyAttachmentEdit, encodeSelectedFile, TaskMailAttachments } from "./task-mail-attachments.js";
import { actionStyles, Button } from "./action-controls.js";
import { useComposerMount } from "./composer-mount.js";

type TaskMailRequest = { id: string; companyId: string; issueId: string; state: OperationState | "waiting_for_agent" | "waiting_for_owner"; snapshotHash?: string;
  reason?: "closed" | "stale" | "generation_changed" | "withdrawn" | "assignment" | "unavailable" | "expired" | null;
  expiresAt: string; receiptStatus: MailReceiptStatus | null; sentAt: string | null };

type MailLabel = { snapshotHash: string; subject: string; recipient: string };
const inboxHref = "../company/settings/instance/plugins/srahmel.m365#m365-inbox";

// Match Paperclip's own request cards and dialogs through its theme tokens.
const mailStyles = `
:has(> .m365-empty) { display: none; }
.m365-ui.m365-mail-card { box-sizing: border-box; max-height: 45dvh; overflow-y: auto; padding: 14px 18px; border: 1px solid var(--border, #808080); border-radius: 12px;
  background: var(--card, Canvas); color: var(--card-foreground, CanvasText); box-shadow: 0 1px 3px rgb(0 0 0 / .1); font-size: 14px; line-height: 20px; }
.m365-ui .m365-mail-head, .m365-ui .m365-mail-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.m365-ui .m365-mail-head { flex-wrap: wrap; column-gap: 12px; row-gap: 0; }
.m365-ui .m365-mail-row { margin-top: 12px; }
.m365-ui .m365-mail-row + .m365-mail-row { padding-top: 12px; border-top: 1px solid var(--border, #808080); }
.m365-ui .m365-mail-text { flex: 1; min-width: 0; }
.m365-ui .m365-mail-text p { margin: 0; overflow-wrap: anywhere; }
.m365-ui .m365-mail-text .m365-mail-subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.m365-ui .m365-muted { color: var(--muted-foreground, inherit); font-size: 12px; line-height: 18px; }
.m365-ui a.m365-muted, .m365-ui .m365-link { text-decoration: underline; text-underline-offset: 2px; }
.m365-ui .m365-dialog { position: fixed; inset: 0; box-sizing: border-box; width: min(44rem, calc(100% - 1rem)); max-height: 85dvh; margin: auto; padding: 0; overflow: hidden;
  border: 1px solid var(--border, #808080); border-radius: 8px; background: var(--background, Canvas); color: var(--foreground, CanvasText);
  box-shadow: 0 10px 15px -3px rgb(0 0 0 / .1); font-size: 14px; line-height: 20px; }
.m365-ui .m365-dialog::backdrop { background: rgb(0 0 0 / .5); }
.m365-ui .m365-dialog-frame { display: flex; flex-direction: column; max-height: calc(85dvh - 2px); }
.m365-ui .m365-dialog-frame > header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 16px 8px 24px; }
.m365-ui .m365-dialog-frame > header h2 { margin: 0; font-size: 18px; font-weight: 600; line-height: 1; }
.m365-ui .m365-dialog-body { min-height: 0; padding: 8px 24px 24px; overflow-y: auto; overscroll-behavior: contain; }
.m365-ui .m365-dialog-body dt { margin-top: 10px; }
.m365-ui .m365-dialog-body .m365-muted p { margin: 10px 0 0; }
.m365-ui .m365-dialog-frame > footer { display: flex; justify-content: flex-end; gap: 8px; padding: 16px 24px; border-top: 1px solid var(--border, #808080); }
@media (max-width: 639px) {
  .m365-ui .m365-dialog-frame > footer { flex-direction: column-reverse; }
}
`;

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
    openOne: "1 E-Mail wartet auf deine Freigabe", openMany: "E-Mails warten auf deine Freigabe", to: "An", inbox: "Meine Versandfreigaben",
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
    openOne: "1 email awaiting your approval", openMany: "emails awaiting your approval", to: "To", inbox: "My email approvals",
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
  const getLabels = usePluginAction("task-mail-inbox");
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
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  const [labels, setLabels] = useState<Record<string, MailLabel>>({});
  // Keep the outcome of a decision in the card instead of moving it out of sight.
  const [decided, setDecided] = useState<string[]>([]);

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
    setDecided(items => [...items, operationId]);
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

  const isOpen = (item: TaskMailRequest) => item.state === "pending" || item.state === "waiting_for_owner" || item.state === "waiting_for_agent";
  const previous = (item: TaskMailRequest) => ["invalidated", "expired", "rejected"].includes(item.state);
  const current = rows?.filter(item => isOpen(item) || decided.includes(item.id)) ?? [];
  const earlier = rows?.filter(item => !current.includes(item)) ?? [];
  const history = earlier.filter(previous);
  const open = current.filter(isOpen);
  const showError = error && !showDialog;
  const mount = useComposerMount(origin, current.length > 0 || showError);

  // Subject and recipient are display hints. The review always loads and verifies the exact snapshot.
  const labelKey = open.filter(item => item.state === "pending").map(item => `${item.id}:${item.snapshotHash}`).join();
  useEffect(() => {
    if (!labelKey) return;
    let active = true;
    void getLabels({ issueId }).then(value => {
      const entries = value as (Partial<MailLabel> & { id: string; companyId: string; issueId: string })[];
      if (!active || !Array.isArray(entries)) return;
      setLabels(Object.fromEntries(entries.filter(entry => entry.companyId === companyId && entry.issueId === issueId && entry.subject !== undefined)
        .map(entry => [entry.id, { snapshotHash: entry.snapshotHash!, subject: entry.subject!, recipient: entry.recipient ?? "" }])));
    }).catch(() => { if (active) setLabels({}); });
    return () => { active = false; };
  }, [companyId, getLabels, issueId, labelKey]);

  const time = (value: string) => <time dateTime={value}>{new Date(value).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</time>;
  const row = (item: TaskMailRequest) => {
    const known = labels[item.id];
    const label = known && known.snapshotHash === item.snapshotHash ? known : undefined;
    return <article key={item.id} className="m365-mail-row">
      <div className="m365-mail-text">
        {label && <p className="m365-mail-subject" title={label.subject}>{label.subject}</p>}
        {item.state === "pending"
          ? <p className={label ? "m365-muted" : undefined}>{label?.recipient && <>{t.to} {label.recipient} · </>}{t.expires} {time(item.expiresAt)}{!label && <> · {item.id.slice(0, 8)}</>}</p>
          : <p className={label ? "m365-muted" : undefined}>{t[item.receiptStatus ?? item.reason ?? item.state]} {item.sentAt && time(item.sentAt)}</p>}
        {item.state === "waiting_for_owner" && <a className="m365-link" href={inboxHref}>{t.ownerLink}</a>}
        {(item.state === "waiting_for_agent" || item.state === "waiting_for_owner") && <p className="m365-muted">{time(item.expiresAt)} · {item.id.slice(0, 8)}</p>}
        {item.receiptStatus === "unconfirmed" && unmatched === item.id && <p role="status">{t.unmatched}</p>}
      </div>
      {item.receiptStatus === "unconfirmed" && <Button disabled={busy} onClick={() => void run(async () => {
        const started = generation.current;
        const result = await recheck({ issueId, operationId: item.id }) as { issueId: string; operationId: string; confirmed: boolean };
        if (result.issueId !== issueId || result.operationId !== item.id) throw new Error("scope_mismatch");
        const next = await list({ issueId }) as TaskMailRequest[];
        if (!Array.isArray(next) || next.some(entry => entry.companyId !== companyId || entry.issueId !== issueId)) throw new Error("scope_mismatch");
        if (generation.current === started) { setRows(next); setUnmatched(result.confirmed ? null : item.id); }
      })}>{t.recheck}</Button>}
      {item.state === "pending" && <Button variant={open.length === 1 ? "primary" : "secondary"} disabled={busy} onClick={() => void openReview(item.id)}>{t.review}</Button>}
    </article>;
  };

  const heading = open.length === 1 ? t.openOne : open.length ? `${open.length} ${t.openMany}` : t.title;
  const card = (current.length > 0 || showError) && <section className="m365-ui m365-mail-card" aria-label={heading}>
    <div className="m365-mail-head"><strong>{heading}</strong><a className="m365-muted" href={inboxHref}>{t.inbox}</a></div>
    {showError && <p role="alert">{t.error}</p>}
    {current.map(row)}
  </section>;
  const dialog = showDialog && createPortal(<div className="m365-ui ph-mask ph-sensitive">
    <dialog ref={dialogRef} className="m365-dialog" aria-label={t.review} onCancel={event => { event.preventDefault(); closeReview(); }}>
      <div className="m365-dialog-frame">
        <header>
          <h2>{t.review}</h2>
          <Button variant="ghost" onClick={closeReview}>{t.close}</Button>
        </header>
        <div className="m365-dialog-body" tabIndex={0}>
          {unavailable && <p role="alert">{t.unavailable}</p>}
          {error && <p role="alert">{t.error}</p>}
          {review && <>
            <OperationPreviewContent model={review.model} locale={locale} messageFirst />
            {(review.preview.snapshot.payload as { version?: number }).version !== 2 && <TaskMailAttachments companyId={companyId} issueId={issueId} operationId={review.preview.operation.id}
              attached={attachedFiles.map(file => ({ name: file.name, bytes: file.contentBytes.length / 4 * 3 - (file.contentBytes.match(/=*$/)?.[0].length ?? 0) }))}
              edit={attachmentEdit} setEdit={setAttachmentEdit} locale={locale} busy={busy} apply={() => void run(async () => {
                const operationId = review.preview.operation.id;
                const started = generation.current;
                const files = await Promise.all(attachmentEdit.picked.map(encodeSelectedFile));
                await acceptPreview(await editAttachments({ issueId, operationId, snapshotHash: review.preview.snapshotHash, files,
                  issueAttachmentIds: attachmentEdit.issueAttachmentIds, remove: attachmentEdit.remove }), operationId, started);
              })} />}
          </>}
        </div>
        {review && <footer>
          <Button disabled={busy} onClick={() => void decision(false)}>{t.reject}</Button>
          <Button variant="primary" disabled={!canSend} onClick={() => void decision(true)}>{t.send}</Button>
        </footer>}
      </div>
    </dialog>
  </div>, document.body);

  const inline = !mount && card;
  return <>
    <style>{actionStyles + mailStyles}</style>
    {/* The host frames this slot even without content, so an empty slot hides its own frame. */}
    <span ref={setOrigin} hidden className={inline || earlier.length ? undefined : "m365-empty"} />
    {mount && card && createPortal(card, mount)}
    {inline}
    {earlier.length > 0 && <section className="m365-ui" aria-label={t.title}>
      <strong>{t.title}</strong>
      {earlier.filter(item => !previous(item)).map(row)}
      {history.length > 0 && <details>
        <summary>{t.history} ({history.length})</summary>
        {history.map(item => <p key={item.id}>{t[item.reason ?? item.state]} · <code>{item.id.slice(0, 8)}</code></p>)}
      </details>}
    </section>}
    {dialog}
  </>;
}
