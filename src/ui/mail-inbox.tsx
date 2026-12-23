import { useCallback, useEffect, useRef, useState } from "react";
import { useHostNavigation, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import type { OperationState } from "../governance/types.js";
import { actionStyles, Button } from "./action-controls.js";
import { documentLocale, mailText } from "./mail-copy.js";
import { useMailEntries, type MailEntry } from "./mail-entries.js";
import { MailReviewDialog } from "./mail-review.js";
import { mailStyles } from "./mail-styles.js";

/** Opens listed emails for review in place and reports the outcome after the entry leaves the list. */
export function useMailReview(rows: MailEntry[] | null, locale: string) {
  const t = mailText(locale);
  const [entry, setEntry] = useState<MailEntry | null>(null);
  const [outcome, setOutcome] = useState<{ subject: string; state: OperationState } | null>(null);
  const listed = entry && rows?.find(row => row.id === entry.id);
  return {
    clear: useCallback(() => setOutcome(null), []),
    open(next: MailEntry) { setOutcome(null); setEntry(next); },
    dialog: entry && <MailReviewDialog key={entry.id} companyId={entry.companyId} issueId={entry.issueId} operationId={entry.id} locale={locale}
      current={{ pending: Boolean(listed?.snapshotHash), snapshotHash: listed?.snapshotHash }}
      onClose={state => { setEntry(null); if (state) setOutcome({ subject: entry.subject || t.noSubject, state }); }} />,
    outcome: outcome && <p role="status"><bdi>{outcome.subject}</bdi>: {t[outcome.state]}</p>,
  };
}

/** Every email awaiting the viewer's approval in this company. */
export function MailInbox({ companyId, locale }: { companyId: string; locale: string }) {
  const t = mailText(locale);
  const navigation = useHostNavigation();
  const { rows, failed, refresh } = useMailEntries(companyId);
  const review = useMailReview(rows, locale);
  const [query, setQuery] = useState("");
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    if (location.hash === "#m365-inbox") section.current?.scrollIntoView({ block: "start" });
  }, []);

  const filter = query.trim().toLocaleLowerCase();
  const visible = rows?.filter(row => [row.identifier, row.issueTitle, row.subject, row.recipient, row.id.slice(0, 8)].some(value => value?.toLocaleLowerCase().includes(filter))) ?? [];
  return <section ref={section} id="m365-inbox" className="m365-mail-page" aria-label={t.inbox}>
    <div className="m365-mail-head">
      <strong aria-live="polite">{t.inbox}{rows && ` (${filter ? visible.length + " / " : ""}${rows.length})`}</strong>
      <Button onClick={refresh}>{t.refresh}</Button>
    </div>
    {review.outcome}
    {failed ? <p role="alert">{t.listError}</p> : !rows ? <p role="status">…</p> : !rows.length ? <p>{t.empty}</p> : <>
      <input type="search" className="m365-mail-search" aria-label={t.search} placeholder={t.search} value={query} onChange={event => setQuery(event.target.value)} />
      {visible.length === 0 ? <p role="status">{t.noMatch}</p> : <div className="m365-mail-list">
        {visible.map(row => <article key={row.id} className="m365-mail-row">
          <div className="m365-mail-text">
            <p className="m365-mail-subject"><bdi>{row.waitingForOwner ? t.ownerBlocked : row.waitingForAgent ? t.agentBlocked : row.subject || t.noSubject}</bdi></p>
            {(row.waitingForOwner || row.waitingForAgent) && <p className="m365-muted">{row.waitingForOwner ? t.waiting_for_owner : t.waiting_for_agent}</p>}
            <p className="m365-muted">{row.recipient && <>{t.to} <bdi>{row.recipient}</bdi> · </>}{t.expires} <MailTime value={row.expiresAt} locale={locale} /></p>
            <a className="m365-muted" {...navigation.linkProps(`/issues/${encodeURIComponent(row.identifier)}`)}>{row.identifier}{row.issueTitle && ` · ${row.issueTitle}`}</a>
          </div>
          {row.snapshotHash && <Button aria-label={`${t.review} · ${row.identifier} · ${row.subject || t.noSubject}`} onClick={() => review.open(row)}>{t.review}</Button>}
        </article>)}
      </div>}
      <p className="m365-muted">{t.note}</p>
    </>}
    {review.dialog}
  </section>;
}

export function MailTime({ value, locale }: { value: string; locale: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</time>;
}

export function MailPage({ context }: PluginPageProps) {
  const locale = documentLocale();
  if (!context.companyId) return null;
  return <div className="m365-ui">
    <style>{actionStyles + mailStyles}</style>
    <div className="m365-mail-page">
      <h1>{mailText(locale).page}</h1>
      <MailInbox key={JSON.stringify([context.companyId, context.userId])} companyId={context.companyId} locale={locale} />
    </div>
  </div>;
}
