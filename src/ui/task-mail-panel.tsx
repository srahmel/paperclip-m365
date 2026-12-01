import { useEffect, useRef, useState } from "react";
import { usePluginAction, type PluginDetailTabProps } from "@paperclipai/plugin-sdk/ui";
import type { MailReceiptStatus, OperationState } from "../governance/types.js";
import { PreviewExpiry, previewIsCurrent, type OperationPreview } from "./governance-model.js";
import { buildOperationPreview, type PreviewModel } from "./operation-preview-model.js";
import { OperationPreviewContent } from "./operation-preview.js";

type TaskMailRequest = { id: string; companyId: string; issueId: string; state: OperationState;
  expiresAt: string; receiptStatus: MailReceiptStatus | null; sentAt: string | null };

const copy = {
  de: {
    title: "Microsoft 365 · E-Mail-Versand", review: "E-Mail prüfen", send: "Geprüfte Mail jetzt senden", reject: "Ablehnen", close: "Schließen",
    error: "Der aktuelle Versandstatus konnte nicht sicher gelesen oder geändert werden. Aktualisiere die Ansicht.", expires: "Freigabe möglich bis",
    pending: "Wartet auf Versandfreigabe", approved: "Freigegeben", executing: "Versand läuft", rejected: "Abgelehnt", expired: "Freigabe abgelaufen", invalidated: "Anfrage ungültig",
    succeeded: "Von Microsoft angenommen. Prüfung in Gesendete Elemente läuft.", failed: "Versand fehlgeschlagen", unknown: "Versandstatus offen. Prüfung in Gesendete Elemente läuft.",
    confirmed: "Versand in Gesendete Elemente bestätigt", unconfirmed: "Versandstatus offen. Ein erneuter Versand könnte eine Doppelmail erzeugen.",
  },
  en: {
    title: "Microsoft 365 · Email sending", review: "Review email", send: "Send reviewed email now", reject: "Reject", close: "Close",
    error: "The current send status could not be read or changed safely. Refresh this view.", expires: "Review before",
    pending: "Awaiting approval to send", approved: "Approved", executing: "Sending", rejected: "Rejected", expired: "Approval expired", invalidated: "Request invalidated",
    succeeded: "Accepted by Microsoft. Checking Sent Items.", failed: "Sending failed", unknown: "Send status uncertain. Checking Sent Items.",
    confirmed: "Sending confirmed in Sent Items", unconfirmed: "Send status uncertain. Sending again could produce a duplicate.",
  },
};

export function TaskMailPanel({ context }: PluginDetailTabProps) {
  if (context.entityType !== "issue" || !context.companyId) return null;
  return <ScopedTaskMail key={`${context.companyId}:${context.entityId}`} companyId={context.companyId} issueId={context.entityId} />;
}

function ScopedTaskMail({ companyId, issueId }: { companyId: string; issueId: string }) {
  const locale = typeof document === "undefined" ? "en" : document.documentElement.lang;
  const t = locale.toLowerCase().startsWith("de") ? copy.de : copy.en;
  const list = usePluginAction("task-mail-list");
  const getPreview = usePluginAction("task-mail-preview");
  const send = usePluginAction("task-mail-send");
  const reject = usePluginAction("task-mail-reject");
  const [rows, setRows] = useState<TaskMailRequest[]>([]);
  const [review, setReview] = useState<{ preview: OperationPreview; model: PreviewModel } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const busyRef = useRef(false);
  const generation = useRef(0);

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
          setReview(value => next.some(item => item.id === value?.preview.operation.id && item.state === "pending") ? value : null);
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

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    const current = ++generation.current;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try { await action(); }
    catch { if (generation.current === current) { setReview(null); setError(true); } }
    finally { busyRef.current = false; if (generation.current === current) setBusy(false); }
  }

  const decision = (approve: boolean) => run(async () => {
    if (!review?.model.approvable || !previewIsCurrent(review.preview)) throw new Error("preview_expired");
    const current = generation.current;
    const operationId = review.preview.operation.id;
    setReview(null);
    const outcome = await (approve ? send : reject)({ issueId, operationId, snapshotHash: review.preview.snapshotHash }) as {
      companyId: string; issueId: string; id: string; state: OperationState;
    };
    if (outcome.companyId !== companyId || outcome.issueId !== issueId || outcome.id !== operationId) throw new Error("scope_mismatch");
    if (generation.current === current) setRows(items => items.map(item => item.id === operationId ? { ...item, state: outcome.state } : item));
  });

  if (!rows.length && !error) return null;
  return <section aria-label={t.title}>
    <h3>{t.title}</h3>
    {error && <p role="alert">{t.error}</p>}
    {rows.map(item => <article key={item.id}>
      <p>{t[item.receiptStatus ?? item.state]} {item.sentAt && <time dateTime={item.sentAt}>{new Date(item.sentAt).toLocaleString(locale)}</time>}</p>
      {item.state === "pending" && <>
        <p>{t.expires} <time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString(locale)}</time></p>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const current = generation.current;
          const preview = await getPreview({ issueId, operationId: item.id }) as OperationPreview;
          if (preview.snapshot.companyId !== companyId || preview.snapshot.issueId !== issueId || preview.operation.id !== item.id || !previewIsCurrent(preview)) throw new Error("scope_mismatch");
          const model = await buildOperationPreview(preview);
          if (generation.current === current && previewIsCurrent(preview)) setReview({ preview, model });
        })}>{t.review}</button>
      </>}
    </article>)}
    {review && <section aria-label={t.review}>
      <OperationPreviewContent model={review.model} locale={locale} />
      <button type="button" disabled={busy || !review.model.approvable} onClick={() => void decision(true)}>{t.send}</button>
      <button type="button" disabled={busy} onClick={() => void decision(false)}>{t.reject}</button>
      <button type="button" onClick={() => setReview(null)}>{t.close}</button>
    </section>}
  </section>;
}
