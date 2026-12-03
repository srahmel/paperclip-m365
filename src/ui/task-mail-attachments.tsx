import { Button } from "./action-controls.js";
import { useEffect, useState } from "react";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { MAX_MAIL_ATTACHMENTS, MAX_MAIL_ATTACHMENT_BYTES, type MailAttachmentInput } from "../domains/mail/attachment-limits.js";

export type AttachmentEdit = { picked: File[]; issueAttachmentIds: string[]; remove: number[] };
type AttachmentOption = { id: string; name: string; byteSize: number };
export const emptyAttachmentEdit: AttachmentEdit = { picked: [], issueAttachmentIds: [], remove: [] };

export async function encodeSelectedFile(file: File): Promise<MailAttachmentInput> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return { name: file.name, contentType: file.type || "application/octet-stream", contentBase64: btoa(binary) };
}

const copy = {
  de: {
    title: "Anhänge bearbeiten", current: "In dieser E-Mail", fromDevice: "Dateien vom Gerät auswählen", fromIssue: "Dateien aus der Aufgabe",
    apply: "Anhänge übernehmen", discard: "Auswahl verwerfen", tooLarge: "Bis zu 10 Dateien mit insgesamt 4 MiB sind möglich.",
    unavailable: "Aufgabendateien konnten nicht geladen werden.", remove: (name: string) => `${name} aus der Mail entfernen`,
    chosen: "Ausgewählte Dateien", omit: (name: string) => `${name} aus der Auswahl entfernen`,
  },
  en: {
    title: "Edit attachments", current: "In this email", fromDevice: "Choose files from your device", fromIssue: "Files from this task",
    apply: "Apply attachments", discard: "Discard selection", tooLarge: "Select up to 10 files with a combined size of 4 MiB.",
    unavailable: "Files from the task could not be loaded.", remove: (name: string) => `Remove ${name} from the email`,
    chosen: "Selected files", omit: (name: string) => `Remove ${name} from the selection`,
  },
};

function toggle<T>(values: T[], value: T, selected: boolean): T[] {
  return selected ? [...values, value] : values.filter(item => item !== value);
}

export function TaskMailAttachments({ companyId, issueId, operationId, attached, edit, setEdit, apply, busy, locale }: {
  companyId: string; issueId: string; operationId: string; attached: { name: string; bytes: number }[];
  edit: AttachmentEdit; setEdit: (value: AttachmentEdit) => void; apply: () => void; busy: boolean; locale: string;
}) {
  const t = locale.toLowerCase().startsWith("de") ? copy.de : copy.en;
  const getOptions = usePluginAction("task-mail-attachment-options");
  const [options, setOptions] = useState<AttachmentOption[]>([]);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    void getOptions({ issueId, operationId }).then(response => {
      const result = response as { companyId: string; issueId: string; files: AttachmentOption[] };
      if (result.companyId !== companyId || result.issueId !== issueId || !Array.isArray(result.files)) throw new Error("scope_mismatch");
      if (active) setOptions(result.files);
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [companyId, issueId, operationId, getOptions]);

  const retained = attached.filter((_, index) => !edit.remove.includes(index));
  const fromIssue = options.filter(file => edit.issueAttachmentIds.includes(file.id));
  const size = retained.reduce((sum, item) => sum + item.bytes, 0) + fromIssue.reduce((sum, item) => sum + item.byteSize, 0) +
    edit.picked.reduce((sum, item) => sum + item.size, 0);
  const overLimit = size > MAX_MAIL_ATTACHMENT_BYTES || retained.length + fromIssue.length + edit.picked.length > MAX_MAIL_ATTACHMENTS;
  const dirty = Boolean(edit.picked.length || edit.issueAttachmentIds.length || edit.remove.length);

  return <fieldset disabled={busy}>
    <legend>{t.title}</legend>
    {attached.length > 0 && <div><p>{t.current}</p>{attached.map((file, index) => <label key={index} style={{ display: "block" }}>
      <input type="checkbox" checked={edit.remove.includes(index)} onChange={event => setEdit({ ...edit, remove: toggle(edit.remove, index, event.target.checked) })} /> {t.remove(file.name)}
    </label>)}</div>}
    <label style={{ display: "block" }}>{t.fromDevice}
      <input type="file" className="m365-file-input" multiple onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        if (files.length) setEdit({ ...edit, picked: [...edit.picked, ...files] });
        event.currentTarget.value = "";
      }} />
    </label>
    {edit.picked.length > 0 && <ul aria-label={t.chosen}>{edit.picked.map((file, index) => <li key={index}>
      {file.name} <Button type="button" onClick={() => setEdit({ ...edit, picked: edit.picked.filter((_, item) => item !== index) })}>{t.omit(file.name)}</Button>
    </li>)}</ul>}
    {loadError && <p role="status">{t.unavailable}</p>}
    {options.length > 0 && <div><p>{t.fromIssue}</p>{options.map(file => <label key={file.id} style={{ display: "block" }}>
      <input type="checkbox" checked={edit.issueAttachmentIds.includes(file.id)} onChange={event => setEdit({ ...edit, issueAttachmentIds: toggle(edit.issueAttachmentIds, file.id, event.target.checked) })} /> {file.name}
    </label>)}</div>}
    {overLimit && <p role="alert">{t.tooLarge}</p>}
    <div className="m365-actions">
      <Button variant="primary" disabled={!dirty || overLimit} onClick={apply}>{t.apply}</Button>
      {dirty && <Button onClick={() => setEdit(emptyAttachmentEdit)}>{t.discard}</Button>}
    </div>
  </fieldset>;
}
