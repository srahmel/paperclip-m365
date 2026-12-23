import { useCallback, useEffect, useState } from "react";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { PreviewExpiry } from "./governance-model.js";

export type MailEntry = {
  id: string; companyId: string; issueId: string; identifier: string; issueTitle?: string; expiresAt: string;
  snapshotHash?: string; subject?: string; recipient?: string; waitingForAgent?: boolean; waitingForOwner?: boolean;
};

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const changeEvent = "m365-mail-change";

/** Tells every mounted mail list on this page to read the current requests again. */
export function announceMailChange(): void {
  window.dispatchEvent(new Event(changeEvent));
}
export function onMailChange(listener: () => void): () => void {
  window.addEventListener(changeEvent, listener);
  return () => window.removeEventListener(changeEvent, listener);
}

/** Emails awaiting the viewer's approval in one company. Mount with a key per company and user. */
export function useMailEntries(companyId: string) {
  const list = usePluginAction("task-mail-inbox");
  const [rows, setRows] = useState<MailEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  // Stays true after the first successful read, so navigation does not flicker on a temporary error.
  const [available, setAvailable] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    let loading = false;
    let again = false;
    let known = new Map<string, MailEntry>();
    async function read() {
      if (document.hidden) return;
      if (loading) { again = true; return; }
      loading = true;
      try {
        const result = await list({ known: Object.fromEntries([...known].filter(([, row]) => row.snapshotHash).map(([id, row]) => [id, row.snapshotHash])) }) as MailEntry[];
        if (!active) return;
        if (!Array.isArray(result)) throw new Error("invalid_list");
        const next = new Map<string, MailEntry>();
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
        setAvailable(true);
      } catch {
        if (active) { known.clear(); setRows(null); setFailed(true); }
      } finally {
        loading = false;
        if (active && again) { again = false; void read(); }
      }
    }
    void read();
    const timer = setInterval(read, 30_000);
    const stopListening = onMailChange(() => void read());
    document.addEventListener("visibilitychange", read);
    window.addEventListener("pageshow", read);
    return () => {
      active = false;
      clearInterval(timer);
      stopListening();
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

  return { rows, failed, available, refresh: useCallback(() => setRevision(value => value + 1), []) };
}
