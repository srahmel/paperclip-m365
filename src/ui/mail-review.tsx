import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import type { OperationState } from "../governance/types.js";
import { PreviewExpiry, previewIsCurrent, type OperationPreview } from "./governance-model.js";
import { buildOperationPreview, type PreviewModel } from "./operation-preview-model.js";
import { OperationPreviewContent } from "./operation-preview.js";
import { emptyAttachmentEdit, encodeSelectedFile, TaskMailAttachments } from "./task-mail-attachments.js";
import { actionStyles, Button } from "./action-controls.js";
import { mailStyles } from "./mail-styles.js";
import { mailText } from "./mail-copy.js";
import { announceMailChange } from "./mail-entries.js";

/**
 * Loads, verifies and shows the exact email snapshot. Only the explicit send button dispatches it.
 * `operationId` is null for a link whose request is no longer available.
 * `current` is the request as listed. The review closes once that request changes elsewhere.
 */
export function MailReviewDialog({ companyId, issueId, operationId, current, locale, onClose }: {
  companyId: string; issueId: string; operationId: string | null; current?: { pending: boolean; snapshotHash?: string };
  locale: string; onClose: (outcome?: OperationState) => void;
}) {
  const t = mailText(locale);
  const getPreview = usePluginAction("task-mail-preview");
  const send = usePluginAction("task-mail-send");
  const reject = usePluginAction("task-mail-reject");
  const editAttachments = usePluginAction("task-mail-edit-attachments");
  const [review, setReview] = useState<{ preview: OperationPreview; model: PreviewModel } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [attachmentEdit, setAttachmentEdit] = useState(emptyAttachmentEdit);
  const active = useRef(true);
  const busyRef = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });

  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    try { await action(); }
    catch { if (active.current) { setReview(null); setError(true); } }
    finally { busyRef.current = false; if (active.current) setBusy(false); }
  }, []);

  const accept = useCallback(async (value: unknown) => {
    const preview = value as OperationPreview;
    if (preview.snapshot.companyId !== companyId || preview.snapshot.issueId !== issueId || preview.operation.id !== operationId || !previewIsCurrent(preview)) throw new Error("scope_mismatch");
    const model = await buildOperationPreview(preview);
    if (active.current && previewIsCurrent(preview)) {
      setAttachmentEdit(emptyAttachmentEdit);
      setReview({ preview, model });
    }
  }, [companyId, issueId, operationId]);

  useEffect(() => {
    active.current = true;
    if (operationId) void run(async () => accept(await getPreview({ issueId, operationId })));
    return () => { active.current = false; };
  }, [accept, getPreview, issueId, operationId, run]);

  useEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!review) return;
    const timer = new PreviewExpiry();
    timer.start(review.preview.snapshot.expiresAt, () => { if (busyRef.current) setReview(null); else close.current(); });
    return () => timer.stop();
  }, [review]);

  const pending = current?.pending ?? false;
  const listedHash = current?.snapshotHash;
  useEffect(() => {
    // Compare only when the listed request changes. An attachment edit here is newer than the list until its next refresh.
    if (!operationId || busyRef.current || error) return;
    if (!pending || (review && listedHash && review.preview.snapshotHash !== listedHash)) close.current();
  }, [pending, listedHash]);

  const attachmentsChanged = Boolean(attachmentEdit.picked.length || attachmentEdit.issueAttachmentIds.length || attachmentEdit.remove.length);
  const attachedFiles = (review?.preview.snapshot.payload as { message?: { attachments?: { name: string; contentBytes: string }[] } } | undefined)?.message?.attachments ?? [];

  const decide = (approve: boolean) => run(async () => {
    if (!review?.model.approvable || !previewIsCurrent(review.preview) || (approve && attachmentsChanged)) throw new Error("preview_expired");
    try {
      const outcome = await (approve ? send : reject)({ issueId, operationId, snapshotHash: review.preview.snapshotHash }) as {
        companyId: string; issueId: string; id: string; state: OperationState;
      };
      if (outcome.companyId !== companyId || outcome.issueId !== issueId || outcome.id !== operationId) throw new Error("scope_mismatch");
      if (active.current) close.current(outcome.state);
    } finally { announceMailChange(); }
  });

  return createPortal(<div className="m365-ui ph-mask ph-sensitive">
    <style>{actionStyles + mailStyles}</style>
    <dialog ref={dialogRef} className="m365-dialog" aria-label={t.review} onCancel={event => { event.preventDefault(); onClose(); }}>
      <div className="m365-dialog-frame">
        <header>
          <h2>{t.review}</h2>
          <Button variant="ghost" onClick={() => onClose()}>{t.close}</Button>
        </header>
        <div className="m365-dialog-body" tabIndex={0}>
          {!operationId && <p role="alert">{t.unavailable}</p>}
          {error && <p role="alert">{t.error}</p>}
          {operationId && !review && !error && <p role="status">…</p>}
          {review && <>
            <OperationPreviewContent model={review.model} locale={locale} messageFirst />
            {(review.preview.snapshot.payload as { version?: number }).version !== 2 && <TaskMailAttachments companyId={companyId} issueId={issueId} operationId={review.preview.operation.id}
              attached={attachedFiles.map(file => ({ name: file.name, bytes: file.contentBytes.length / 4 * 3 - (file.contentBytes.match(/=*$/)?.[0].length ?? 0) }))}
              edit={attachmentEdit} setEdit={setAttachmentEdit} locale={locale} busy={busy} apply={() => void run(async () => {
                const files = await Promise.all(attachmentEdit.picked.map(encodeSelectedFile));
                await accept(await editAttachments({ issueId, operationId, snapshotHash: review.preview.snapshotHash, files,
                  issueAttachmentIds: attachmentEdit.issueAttachmentIds, remove: attachmentEdit.remove }));
                announceMailChange();
              })} />}
          </>}
        </div>
        {review && <footer>
          <Button disabled={busy} onClick={() => void decide(false)}>{t.reject}</Button>
          <Button variant="primary" disabled={!review.model.approvable || busy || attachmentsChanged} onClick={() => void decide(true)}>{t.send}</Button>
        </footer>}
      </div>
    </dialog>
  </div>, document.body);
}
