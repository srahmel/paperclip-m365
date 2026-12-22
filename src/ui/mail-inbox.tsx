import { useEffect, useRef, useState } from "react";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { PreviewExpiry } from "./governance-model.js";
import { Button } from "./action-controls.js";

type Entry = {
  id: string; companyId: string; issueId: string; identifier: string; expiresAt: string;
  snapshotHash?: string; subject?: string; recipient?: string; waitingForAgent?: boolean; waitingForOwner?: boolean;
};

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const copy = {
  de: {
    title: "Meine Versandfreigaben", refresh: "Liste aktualisieren", empty: "Keine offenen Versandfreigaben.",
    review: "E-Mail prüfen", until: "Gültig bis", search: "Aufgabe, Betreff oder Empfänger suchen",
    error: "Versandfreigaben konnten nicht geladen werden.", noMatch: "Keine Treffer. Prüfe den Suchbegriff.",
    note: "Öffne die Vorschau auf der Aufgabe. Erst „Geprüfte Mail jetzt senden“ löst den Versand aus.",
    subject: "Ohne Betreff", to: "Erster Empfänger",
    blocked: "Wartet auf den zuständigen Agenten", task: "Aufgabe öffnen",
    ownerBlocked: "Wartet auf die Anmeldung des Kontoinhabers",
    ownerReason: "Für das Microsoft-Konto ist kein Kontoinhaber hinterlegt. Öffne unten das Konto und melde dich erneut bei Microsoft an. Der Agent muss die E-Mail danach neu vorbereiten.",
    reason: "Der Agent hat einen Fehler gemeldet. Die Freigabe wird wieder verfügbar, sobald der Agent weiterarbeiten kann.",
  },
  en: {
    title: "My email approvals", refresh: "Refresh list", empty: "No pending email approvals.",
    review: "Review email", until: "Review before", search: "Search tasks, subjects or recipients",
    error: "Could not load email approvals.", noMatch: "No matches. Check your search.",
    note: "Open the preview on the task. Only “Send reviewed email now” sends the message.",
    subject: "No subject", to: "First recipient",
    blocked: "Waiting for the assigned agent", task: "Open task",
    ownerBlocked: "Waiting for the account owner to sign in",
    ownerReason: "This Microsoft account has no owner on record. Open the account below and sign in to Microsoft again. The agent must then prepare the email again.",
    reason: "The agent encountered an error. Review will be available again once the agent can resume.",
  },
};

export function MailInbox({ companyId, prefix, locale }: { companyId: string; prefix: string | null; locale: string }) {
  const t = locale.toLowerCase().startsWith("de") ? copy.de : copy.en;
  const list = usePluginAction("task-mail-inbox");
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [revision, refresh] = useState(0);
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    if (location.hash === "#m365-inbox") section.current?.scrollIntoView({ block: "start" });
  }, []);

  useEffect(() => {
    let active = true;
    let loading = false;
    let known = new Map<string, Entry>();
    async function read() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const result = await list({ known: Object.fromEntries([...known].filter(([, row]) => row.snapshotHash).map(([id, row]) => [id, row.snapshotHash])) }) as Entry[];
        if (!active) return;
        if (!Array.isArray(result)) throw new Error("invalid_list");
        const next = new Map<string, Entry>();
        for (const row of result) {
          if (row.companyId !== companyId || !uuid.test(row.issueId) || !uuid.test(row.id) ||
              !Number.isFinite(Date.parse(row.expiresAt))) throw new Error("scope_mismatch");
          if (Date.parse(row.expiresAt) <= Date.now()) continue;
          if (row.waitingForAgent === true || row.waitingForOwner === true) {
            // Drop previously cached mail labels on loss of availability, including the snapshot hint.
            const { id, companyId, issueId, identifier, expiresAt } = row;
            next.set(id, { id, companyId, issueId, identifier, expiresAt,
              ...(row.waitingForOwner === true ? { waitingForOwner: true } : { waitingForAgent: true }) });
            continue;
          }
          if (!row.snapshotHash || !/^[a-f\d]{64}$/.test(row.snapshotHash)) throw new Error("scope_mismatch");
          const cached = known.get(row.id);
          const entry = cached?.snapshotHash === row.snapshotHash && cached.issueId === row.issueId ? { ...cached, ...row } : row;
          if (typeof entry.subject !== "string" || typeof entry.recipient !== "string") throw new Error("incomplete_label");
          next.set(row.id, entry);
        }
        known = next;
        setRows([...next.values()]);
        setFailed(false);
      } catch {
        if (active) { known.clear(); setRows(null); setFailed(true); }
      } finally { loading = false; }
    }
    void read();
    const timer = setInterval(read, 30_000);
    document.addEventListener("visibilitychange", read);
    window.addEventListener("pageshow", read);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("pageshow", read);
    };
  }, [companyId, list, revision]);

  useEffect(() => {
    if (!rows?.length) return;
    const timer = new PreviewExpiry();
    timer.start(rows[0]!.expiresAt, () => setRows(current => current?.filter(row => Date.parse(row.expiresAt) > Date.now()) ?? null));
    return () => timer.stop();
  }, [rows]);

  const filter = query.trim().toLocaleLowerCase();
  const visible = rows?.filter(row => [row.identifier, row.subject, row.recipient, row.id.slice(0, 8)].some(value => value?.toLocaleLowerCase().includes(filter)));
  const base = prefix && /^[\w-]+$/.test(prefix) ? "/" + prefix : "";
  return <section ref={section} id="m365-inbox" className="m365-section" aria-label={t.title}>
    <div className="m365-actions" style={{ justifyContent: "space-between" }}>
      <h3 aria-live="polite">{t.title}{rows && ` (${filter ? visible!.length + " / " : ""}${rows.length})`}</h3>
      <Button onClick={() => refresh(value => value + 1)}>{t.refresh}</Button>
    </div>
    {failed ? <p role="alert">{t.error}</p> : !rows ? <p role="status">…</p> : !rows.length ? <p>{t.empty}</p> : <>
      <p className="m365-hint">{t.note}</p>
      <input type="search" aria-label={t.search} placeholder={t.search} value={query} onChange={event => setQuery(event.target.value)} />
      {visible?.length === 0 && <p role="status">{t.noMatch}</p>}
      {visible?.map(row => <article key={row.id} className="m365-actions" style={{ justifyContent: "space-between", borderTop: "1px solid var(--border, #bbb)", paddingTop: 16 }}>
        <div style={{ flex: "1 1 17rem", overflowWrap: "anywhere" }}>
          <strong>{row.identifier} · <bdi>{row.waitingForOwner ? t.ownerBlocked : row.waitingForAgent ? t.blocked : row.subject || t.subject}</bdi></strong>
          {(row.waitingForOwner || row.waitingForAgent) && <p>{row.waitingForOwner ? t.ownerReason : t.reason}</p>}
          {row.recipient && <p>{t.to} <bdi>{row.recipient}</bdi></p>}
          <p className="m365-hint">{t.until} <time dateTime={row.expiresAt}>{new Date(row.expiresAt).toLocaleString(locale)}</time> · {row.id.slice(0, 8)}</p>
        </div>
        {row.waitingForOwner || row.waitingForAgent
          ? <a className="m365-button" href={`${base}/issues/${encodeURIComponent(row.identifier)}`}
              aria-label={`${t.task} · ${row.identifier} · ${row.id.slice(0, 8)}`}>{t.task}</a>
          : <a className="m365-button" href={`${base}/issues/${encodeURIComponent(row.identifier)}#m365-mail-${row.id}`}
              aria-label={`${t.review} · ${row.identifier} · ${row.subject || t.subject} · ${row.id.slice(0, 8)}`}>{t.review}</a>}
      </article>)}
    </>}
  </section>;
}
