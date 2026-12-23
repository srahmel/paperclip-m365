# Personal mail approvals

## Current behavior

Open **Emails** in the main navigation (`/<company>/emails`). The page lists
every email awaiting the viewer's approval in the company with subject, first
To recipient, task and deadline. Search narrows the visible count. The badge in
the navigation shows the number of open emails. The same list remains in the
plugin settings at `#m365-inbox`.

Open emails also appear as cards in the first folder of the inbox
(`/<company>/decisions`). **Review email** opens the full preview in place from
the page, the inbox and the task. The host's inbox count, search and filters
cover native records only and do not include these cards.

The page uses the host's `page` slot and the classic sidebar its `sidebar`
slot. The current sidebar and the inbox offer plugins no slot, so the
`appShellOverlay` slot attaches both entries next to host elements. If the host
markup changes, they disappear without affecting the host. The slots require
`ui.page.register`, `ui.sidebar.register` and `ui.action.register`. An operator
must approve these capabilities when upgrading from a version before 0.2.23.

The full preview includes the complete recipients, body and
attachments. Review the full message before sending.

The authenticated `task-mail-inbox` action reads existing operations in the
host-selected company. It requires active connection management permission and
being the connection's owner or an explicit send delegate. A client cannot supply
the actor or company. Private, hidden and missing tasks are excluded from
discovery. The task card and the list share the assignment, project, agent,
connection generation, policy revision, account, state and expiry checks.
Only pending operations are included. Distinct messages on one task to
different recipients stay separate. No mirror record, task update or follow-up confirmation is created.

If the assigned agent reports a runtime error, the task and personal list
show a waiting notice for each otherwise eligible pending request. It links
to the task without opening a preview. The list drops cached mail labels and
discloses no recipients or subject while waiting. Review becomes available
again after recovery only if all current checks pass. Paused, terminated,
missing or unauthorized agents do not qualify for this notice.

If a connected account has no owner on record, members of its approver list
see a waiting notice for each otherwise eligible pending request. This affects
accounts connected before version 0.2.18. The notice contains no recipient,
subject or snapshot hash and grants neither review nor sending. The intended
owner must sign in to the account again. That renews the connection and
invalidates the open requests, so the agent must prepare them again. Preparing
the same message replaces its invalidated request.

A newer version replaces the previous one. When an agent prepares a mail in a
task, the plugin first retires open requests of the same task and mailbox that
use the same Outlook draft or share a To recipient, ignoring subject and text.
The old request moves to the earlier requests as replaced and can no longer be
sent. Requests that are already being sent or were sent are never changed. If a
send starts in the meantime, the new preparation fails instead. An agent passes
`replacesOperationIds: []` to keep a separate mail to the same person open, or
lists the requests to replace after correcting a wrong recipient. The tool
result names the replaced requests and says whether the operator had changed
their attachments.

Open requests appear in a card directly above the task's composer, where
Paperclip shows its own pending requests. The card lists the subject, first
recipient and deadline of each email and opens the review. It never sends or
decides by itself. The outcome of a decision stays in the card until the page
is reloaded. Earlier requests remain in the plugin slot at the top of the task.
The host has no plugin slot at the composer, so the existing task slot renders
the card there through a portal and needs no additional capability. If the
task has no composer, the card stays in its slot. Subject and recipient come
from `task-mail-inbox`, limited to the task, and are display hints only. If
they are unavailable or belong to another snapshot, the card shows the short
reference instead.

The list refreshes every 30 seconds while visible and on returning to the
page. Expiry also removes entries locally. Labels are reused in memory only
for an unchanged operation and snapshot in the same company and user session.
List reads never contact Microsoft. An external Outlook edit can therefore
leave a candidate in the list until the underlying request is withdrawn or
expires. Opening its preview checks the current draft and refuses a mismatch.
The send path checks the draft again. A failed refresh clears cached entries
and displays an error. Reopening or refreshing never repeats a send.

A direct link to a task can end in `#m365-mail-<operationId>`. The task panel looks up the
operation in that task and checks the current snapshot before displaying it.
Only an explicit send from the preview calls `task-mail-send` with the issue,
operation and reviewed snapshot hash. The existing atomic reservation protects
against concurrent sends. Rejecting, closing, opening a link, reading a notice
or accepting an ordinary Paperclip confirmation cannot call this action.

## Host boundary and upstream proposal

Checked against Paperclip source revision `133ec8feb3`. The plugin SDK exposes
issue interaction creation, listing and human-attributed responses. It has no
plugin-owned attention source, cancellation lifecycle or authenticated binding
between a generic response and a reviewed plugin snapshot. The gateway's
agent tool context does not convey that binding either. Ordinary confirmations
for the same task and audience can suppress each other. A synthetic interaction
would require another decision and could outlive the operation.

In the host, see `packages/plugins/sdk/src/types.ts`,
`packages/shared/src/constants.ts`, `server/src/services/attention.ts`,
`server/src/services/attention-source-eligibility.ts` and
`server/src/services/plugin-capability-validator.ts`. The existing task and
settings slots cannot contribute to Decisions or its badge. The cards attached
by the overlay are a stopgap and still lack the native filters and counts.

Propose an upstream plugin attention provider with these requirements.

1. Use a host-authenticated viewer and explicit company, task read access,
   audience and an opaque key scoped to plugin, company and operation.
   Include a revision, deadline and typed review link. Keep message content
   out of events, logs, indexes and shared views.
2. Resolve a click through the existing authenticated review action. Do not
   map generic accept, claim, transfer, dismiss or archive to a send. Recheck
   current permissions, snapshot and draft on review and dispatch.
3. Project the same eligible set into personal Decisions, authorized Everyone,
   task index, summary and badge. Count once per operation, once per task in
   the task index. Respect search, project, agent, date, archive and snooze
   without changing the unfiltered personal count. Do not expose a personal
   mail request in Company or Unassigned.
4. Reconcile from the provider on activation, expiry, revocation, completion,
   edits and permission changes. Invalidate stale versions and deduplicate
   events. A disabled or unavailable provider must never permit execution.

Existing human decisions stay in Paperclip. A human-only resolver policy
controls eligibility to answer. Use an explicit authorized user addressee
for deterministic personal delivery. Internal questions belong to their
agent addressee. The host can surface an unavailable agent's request to the
board. Agent delivery and that fallback are outside this plugin.

## Acceptance checks

| Case | Expected observation |
| --- | --- |
| Two requests on one task, repeated polling | Two distinct links, stable references, no extra confirmation |
| Search, no match, clear | Matching and total counts remain distinct, clearing restores the list |
| Old link, closed task, changed owner or policy, disabled agent | No actionable preview for the stale operation |
| Revoked membership or changed company | No residual entries, subjects or review from the previous identity |
| Expired, rejected, withdrawn, executing, unknown or confirmed | No pending entry or retry |
| Changed attachment or draft, concurrent clicks | Old hash or draft fails, at most one reservation |
| Ordinary native decision or agent question | No plugin entry or send, native routing stays intact |
| Personal, Everyone, Company, Unassigned and archived views | Existing native records and badge remain independent of mail |

Run `npm run verify` and `npm run test:ui`. Use synthetic browser fixtures
for interaction tests. On an installed host compare read-only task lists,
the personal mail list, the native attention views, summary and task index.
Never approve or create a live request to test visibility.
