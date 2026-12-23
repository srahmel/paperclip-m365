import { useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { useHostLocation, useHostNavigation, type PluginSidebarProps } from "@paperclipai/plugin-sdk/ui";
import { actionStyles, Button } from "./action-controls.js";
import { useHostMount, type HostAnchor } from "./host-mount.js";
import { documentLocale, mailText } from "./mail-copy.js";
import { useMailEntries, type MailEntry } from "./mail-entries.js";
import { MailTime, useMailReview } from "./mail-inbox.js";
import { mailStyles } from "./mail-styles.js";

const route = "/emails";

/** Navigation row with the host's own classes, so it matches its neighbors in every theme. */
function MailLink({ count }: { count: number }) {
  const t = mailText(documentLocale());
  const navigation = useHostNavigation();
  const active = useHostLocation().pathname.replace(/\/$/, "") === navigation.resolveHref(route);
  return <a {...navigation.linkProps(route)} aria-current={active ? "page" : undefined}
    className={`design-sidebar-item flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:py-1 text-left text-(length:--text-compact) font-medium transition-colors ${active
      ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"}`}>
    <svg width="16" height="16" className="size-4 shrink-0" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect width="20" height="16" x="2" y="4" rx="2" /><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
    <span className="min-w-0 flex-1 truncate">{t.page}</span>
    {count > 0 && <span aria-label={count === 1 ? t.openOne : `${count} ${t.openMany}`}
      className="ml-auto inline-flex w-fit shrink-0 items-center justify-center rounded-full border border-transparent bg-primary px-1.5 py-0.5 text-xs font-medium leading-none text-primary-foreground">{count}</span>}
  </a>;
}

/** Entry for the classic sidebar, which offers plugins a slot. */
export function MailSidebar({ context }: PluginSidebarProps) {
  return context.companyId ? <ScopedMailSidebar key={JSON.stringify([context.companyId, context.userId])} companyId={context.companyId} /> : null;
}
function ScopedMailSidebar({ companyId }: { companyId: string }) {
  const { rows, available } = useMailEntries(companyId);
  return available ? <MailLink count={rows?.length ?? 0} /> : null;
}

/** The current sidebar and the inbox have no plugin slot. Both entries are attached next to host elements. */
export function MailShell({ context }: PluginSidebarProps) {
  return context.companyId ? <ScopedMailShell key={JSON.stringify([context.companyId, context.userId])} companyId={context.companyId} /> : null;
}
function ScopedMailShell({ companyId }: { companyId: string }) {
  const { rows, available } = useMailEntries(companyId);
  const inboxHref = useHostNavigation().resolveHref("/decisions");
  const findNavigation = useCallback((): HostAnchor | null => {
    const sidebars = document.querySelectorAll('aside.coordinator-sidebar nav[aria-label="Workspace navigation"]');
    const link = sidebars.length === 1 ? [...sidebars[0]!.querySelectorAll("a[href]")].find(item => item.getAttribute("href") === inboxHref) : null;
    return link ? { element: link, side: "after" } : null;
  }, [inboxHref]);
  const navigation = useHostMount(findNavigation, available);
  return <>
    {navigation && createPortal(<MailLink count={rows?.length ?? 0} />, navigation)}
    <InboxCards rows={rows} />
  </>;
}

/** Only the inbox's first folder lists open requests. Waiting, history and archive stay untouched. */
function findInbox(): HostAnchor | null {
  const inbox = document.querySelector(".coordinator-needs-you:not([data-coordinator-decision-history])");
  const folders = inbox?.querySelector(":scope > [data-inbox-folders]");
  if (!folders || folders.querySelector("button")?.getAttribute("aria-current") !== "page") return null;
  return { element: inbox!.querySelector(":scope > [data-needs-you-summary]") ?? folders, side: "after" };
}

function InboxCards({ rows }: { rows: MailEntry[] | null }) {
  const locale = documentLocale();
  const t = mailText(locale);
  const navigation = useHostNavigation();
  const review = useMailReview(rows, locale);
  const shown = Boolean(rows?.length || review.outcome);
  const mount = useHostMount(findInbox, shown);
  const { clear } = review;
  useEffect(() => { if (!mount) clear(); }, [clear, mount]);
  return <>
    {mount && createPortal(<section className="m365-ui m365-mail-decisions ph-mask ph-sensitive" aria-label={t.inbox}>
      <style>{actionStyles + mailStyles}</style>
      {review.outcome}
      {rows?.map(row => <article key={row.id} className="coordinator-decision-card space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 truncate text-xs leading-4.5 text-muted-foreground">{t.kind}</span>
          <span className="text-xs leading-4.5 text-muted-foreground">{t.expires} <MailTime value={row.expiresAt} locale={locale} /></span>
        </div>
        <div className="space-y-1.5">
          <h2><bdi>{row.waitingForOwner ? t.ownerBlocked : row.waitingForAgent ? t.agentBlocked : row.subject || t.noSubject}</bdi></h2>
          <p className="text-sm text-muted-foreground">{row.waitingForOwner ? t.waiting_for_owner : row.waitingForAgent ? t.waiting_for_agent : <>{t.to} <bdi>{row.recipient}</bdi></>}</p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <a className="min-w-0 truncate text-(length:--text-compact) leading-5 text-muted-foreground hover:text-foreground"
            {...navigation.linkProps(`/issues/${encodeURIComponent(row.identifier)}`)}>{row.identifier}{row.issueTitle && ` · ${row.issueTitle}`} ↗</a>
          {row.snapshotHash && <div className="ml-auto"><Button variant="primary" aria-label={`${t.review} · ${row.subject || t.noSubject}`} onClick={() => review.open(row)}>{t.review}</Button></div>}
        </div>
      </article>)}
    </section>, mount)}
    {review.dialog}
  </>;
}
