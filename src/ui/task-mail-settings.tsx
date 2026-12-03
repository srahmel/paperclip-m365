import { Button } from "./action-controls.js";
import { useEffect, useState } from "react";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { isTaskMailApprovalMinutes, MAX_TASK_MAIL_APPROVAL_MINUTES } from "../governance/task-mail-settings.js";

export function TaskMailSettings({ locale }: { locale: string }) {
  const de = locale.startsWith("de");
  const load = usePluginAction("task-mail-approval-settings-get");
  const save = usePluginAction("task-mail-approval-settings-set");
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "saving" | "saved" | "load-error" | "save-error">("loading");

  useEffect(() => {
    let active = true;
    void load().then(result => {
      const { minutes } = result as { minutes: unknown };
      if (!isTaskMailApprovalMinutes(minutes)) throw new Error("expiry_invalid");
      if (active) { setValue(String(minutes)); setStatus("ready"); }
    }).catch(() => { if (active) setStatus("load-error"); });
    return () => { active = false; };
  }, [load]);

  const minutes = Number(value);
  const disabled = status === "loading" || status === "saving" || status === "load-error";
  const error = status === "load-error" || status === "save-error";
  const feedback = status === "loading" ? (de ? "Wird geladen …" : "Loading…")
    : status === "saved" ? (de ? "Gespeichert." : "Saved.")
    : error ? (de ? "Einstellung konnte nicht geladen oder gespeichert werden." : "Could not load or save the setting.") : "";

  return <form className="m365-section" onSubmit={async event => {
    event.preventDefault();
    if (disabled || !isTaskMailApprovalMinutes(minutes)) return;
    setStatus("saving");
    try {
      const stored = await save({ minutes }) as { minutes: number };
      if (stored.minutes !== minutes) throw new Error("expiry_invalid");
      setValue(String(stored.minutes));
      setStatus("saved");
    } catch { setStatus("save-error"); }
  }}>
    <label htmlFor="m365-task-mail-approval-minutes">{de ? "Gültigkeit von Versandfreigaben (Minuten)" : "Mail approval validity (minutes)"}</label>
    <div className="m365-actions">
      <input id="m365-task-mail-approval-minutes" type="number" min="1" max={MAX_TASK_MAIL_APPROVAL_MINUTES} step="1" required
        aria-describedby="m365-task-mail-approval-help" disabled={disabled} value={value}
        onChange={event => { setValue(event.target.value); setStatus("ready"); }} />
      <Button type="submit" variant="primary" disabled={disabled || !isTaskMailApprovalMinutes(minutes)}>{de ? "Speichern" : "Save"}</Button>
    </div>
    <p id="m365-task-mail-approval-help" className="m365-hint">{de
      ? "Gilt für neue Versandfreigaben in Aufgaben. 1.440 Minuten sind ein Tag, 10.080 Minuten eine Woche."
      : "Applies to new mail approvals in tasks. 1,440 minutes is one day, 10,080 minutes is one week."}</p>
    {feedback && <p role={error ? "alert" : "status"}>{feedback}</p>}
  </form>;
}
