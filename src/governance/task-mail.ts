import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import type { DomainRuntime } from "../domains/runtime.js";
import type { GovernanceService } from "./governance-service.js";
import { GovernanceError, type MailReceiptStatus, type OperationState } from "./types.js";
import { readJobInput } from "../host-scope.js";
import { editTaskMailAttachments } from "../domains/mail/index.js";
import { listTaskAttachments, readTaskAttachments } from "../domains/mail/task-attachments.js";
import { MAX_MAIL_ATTACHMENTS } from "../domains/mail/attachment-limits.js";
import { DEFAULT_TASK_MAIL_APPROVAL_MINUTES, isTaskMailApprovalMinutes, taskMailApprovalKey } from "./task-mail-settings.js";
import { mailOwnerNoticeSql, mailSenderSql } from "./sql-governance-store.js";

const finishedStates = "('succeeded', 'unknown', 'failed', 'rejected', 'expired')";
const receiptWindowMs = 60 * 60_000;
type DueMail = {
  id: string; company_id: string; issue_id: string; run_id: string; agent_id: string; project_id: string | null;
  connection_id: string; connection_generation: number | string; tenant_id: string; home_account_id: string;
  state: OperationState; reserved_at: string | Date; mail_receipt_status: MailReceiptStatus | null; mail_intent_hash: string;
};
const receiptColumns = `id,company_id,issue_id,run_id,agent_id,project_id,connection_id,
  connection_generation,tenant_id,home_account_id,state,reserved_at,mail_receipt_status,mail_intent_hash`;

function receiptInput(row: DueMail) {
  // PostgreSQL bigint comes through the host bridge as a decimal string.
  const generation = Number(row.connection_generation);
  if (!Number.isSafeInteger(generation) || generation < 1 || String(generation) !== String(row.connection_generation) ||
      !row.reserved_at) throw new GovernanceError("operation_invalidated");
  return { companyId: row.company_id, agentId: row.agent_id, projectId: row.project_id,
    runId: row.run_id, connectionId: row.connection_id, connectionGeneration: generation,
    tenantId: row.tenant_id, homeAccountId: row.home_account_id, operationId: row.id,
    reservedAt: new Date(row.reserved_at).toISOString(), intentHash: row.mail_intent_hash };
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw new GovernanceError("input_invalid");
  return value.toLowerCase();
}

export function registerTaskMail(input: {
  ctx: PluginContext; governance: GovernanceService; runtime: Pick<DomainRuntime, "findMailReceipt" | "verifyTaskDraft">;
  registerAction: PluginContext["actions"]["register"];
  authorizeHuman: (context: PluginPerformActionContext) => Promise<{ companyId: string; userId: string }>;
  track: <T>(work: () => Promise<T>) => Promise<T>;
}) {
  const { ctx } = input;
  if (!/^[a-z_][a-z0-9_]*$/.test(ctx.db.namespace)) throw new GovernanceError("storage_unavailable");
  const operations = `"${ctx.db.namespace}"."operations"`;
  const connections = `"${ctx.db.namespace}"."connections"`;

  async function getIssue(companyId: string, issueId: string) {
    const issue = await ctx.issues.get(issueId, companyId);
    if (!issue || issue.companyId !== companyId || issue.id !== issueId) throw new GovernanceError("operation_not_found");
    return issue;
  }

  async function assertIssue(companyId: string, issueId: string, agentId: string, projectId: string | null) {
    const issue = await getIssue(companyId, issueId);
    if (issue.assigneeAgentId !== agentId || issue.projectId !== projectId || ["done", "cancelled"].includes(issue.status)) throw new GovernanceError("operation_invalidated");
  }

  const register: typeof input.registerAction = (name, handler) => input.registerAction(name, (params, context) => input.track(() => handler(params, context)));
  register("task-mail-approval-settings-get", async (_params, context) => {
    const { companyId } = await input.authorizeHuman(context);
    const minutes = await ctx.state.get(taskMailApprovalKey(companyId));
    return { minutes: isTaskMailApprovalMinutes(minutes) ? minutes : DEFAULT_TASK_MAIL_APPROVAL_MINUTES };
  });
  register("task-mail-approval-settings-set", async ({ minutes }, context) => {
    const { companyId } = await input.authorizeHuman(context);
    if (!isTaskMailApprovalMinutes(minutes)) throw new GovernanceError("expiry_invalid");
    await ctx.state.set(taskMailApprovalKey(companyId), minutes);
    return { minutes };
  });
  async function taskRows(issue: Awaited<ReturnType<typeof getIssue>>, userId: string, pendingOnly = false) {
    const { companyId, id: issueId } = issue;
    const rows = await ctx.db.query<{ id: string; snapshotHash: string; state: OperationState; reason: string | null; expiresAt: string; sentAt: string | null; ownerMissing: boolean }>(`SELECT
      o.id, o.company_id AS "companyId", o.issue_id AS "issueId", o.state, o.snapshot_hash AS "snapshotHash",
      CASE WHEN o.state='invalidated' AND o.audit -> -1 ->> 'reason' IN ('withdrawn','superseded') THEN o.audit -> -1 ->> 'reason'
        WHEN o.state <> 'pending' THEN NULL
        WHEN o.expires_at<=now() THEN 'expired'
        WHEN c.generation<>o.connection_generation THEN 'generation_changed'
        WHEN c.id IS NULL OR c.policy_revision<>o.policy_revision
          OR c.tenant_id IS NULL OR c.tenant_id<>o.tenant_id OR c.home_account_id IS NULL OR c.home_account_id<>o.home_account_id
          OR o.snapshot_envelope IS NULL THEN 'stale'
        WHEN $3::boolean THEN 'closed'
        WHEN o.agent_id IS DISTINCT FROM $4::uuid OR o.project_id IS DISTINCT FROM $5::uuid THEN 'assignment'
        WHEN c.status<>'connected' THEN 'unavailable'
        ELSE NULL END AS reason,
      o.expires_at AS "expiresAt", o.mail_receipt_status AS "receiptStatus", o.mail_sent_at AS "sentAt",
      c.owner_user_id IS NULL AS "ownerMissing"
      FROM ${operations} AS o LEFT JOIN ${connections} AS c ON c.company_id=o.company_id AND c.id=o.connection_id
      WHERE o.company_id=$1 AND o.issue_id=$2 AND o.operation_type='mail-send'
        AND (${mailSenderSql("c", "$6::text")} OR ${mailOwnerNoticeSql("o", "c", "$6::text")})
        AND (o.state='pending' OR o.id IN (SELECT id FROM ${operations}
          WHERE company_id=$1 AND issue_id=$2 AND state<>'pending' ORDER BY created_at DESC,id LIMIT 100))
        ${pendingOnly ? "AND o.state='pending' AND o.expires_at>now()" : ""}
      ORDER BY (o.state='pending' AND o.expires_at>now()) DESC, o.created_at DESC, o.id`,
    [companyId, issueId, ["done", "cancelled"].includes(issue.status), issue.assigneeAgentId, issue.projectId, userId]);
    const agent = issue.assigneeAgentId && rows.some(row => row.state === "pending" && !row.reason)
      ? await ctx.agents.get(issue.assigneeAgentId, companyId) : null;
    const assigned = agent && agent.id === issue.assigneeAgentId && agent.companyId === companyId;
    const available = assigned && ["idle", "running"].includes(agent.status);
    return rows.map(({ ownerMissing, ...row }) => {
      // Explain the missing owner instead of hiding the request. Expose no preview handle or message data.
      if (ownerMissing && row.state === "pending" && !row.reason) {
        return { id: row.id, companyId, issueId, state: "waiting_for_owner", reason: null, actionable: false,
          expiresAt: new Date(row.expiresAt).toISOString(), receiptStatus: null, sentAt: null };
      }
      // A runner failure is temporary. Keep the card visible without granting preview or execution.
      if (row.state === "pending" && !row.reason && assigned && agent.status === "error") {
        return { ...row, state: "waiting_for_agent", actionable: false,
          expiresAt: new Date(row.expiresAt).toISOString(), sentAt: null };
      }
      const reason = row.reason ?? (row.state === "pending" && !available ? "unavailable" : null);
      return { ...row, reason, state: reason === "expired" ? "expired" : reason ? "invalidated" : row.state,
        expiresAt: new Date(row.expiresAt).toISOString(), sentAt: row.sentAt && new Date(row.sentAt).toISOString(),
        actionable: row.state === "pending" && !reason };
    });
  }
  register("task-mail-list", async (params, context) => {
    const { companyId, userId } = await input.authorizeHuman(context);
    return taskRows(await getIssue(companyId, uuid(params.issueId)), userId);
  });
  register("task-mail-inbox", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const { companyId, userId } = human;
    // Discover only this viewer's pending tasks. Never mirror decisions into another store.
    const tasks = await ctx.db.query<{ issueId: string }>(`SELECT DISTINCT o.issue_id AS "issueId"
      FROM ${operations} AS o JOIN ${connections} AS c ON c.company_id=o.company_id AND c.id=o.connection_id
      WHERE o.company_id=$1 AND o.operation_type='mail-send' AND o.issue_id IS NOT NULL
        AND o.state='pending' AND o.expires_at>now() AND c.status='connected'
        AND (${mailSenderSql("c", "$3::text")} OR ${mailOwnerNoticeSql("o", "c", "$3::text")})
        AND ($2::uuid IS NULL OR o.issue_id=$2::uuid)`, [companyId, params.issueId === undefined ? null : uuid(params.issueId), userId]);
    const entries = [];
    for (const { issueId } of tasks) {
      const issue = await ctx.issues.get(issueId, companyId);
      if (!issue || issue.id !== issueId || issue.companyId !== companyId ||
          issue.visibility === "private" || issue.privacyRootIssueId || issue.hiddenAt) continue;
      for (const row of await taskRows(issue, userId, true)) {
        if (row.state === "waiting_for_owner") {
          entries.push({ companyId, issueId, identifier: issue.identifier ?? issueId, id: row.id,
            expiresAt: row.expiresAt, waitingForOwner: true });
          continue;
        }
        if (row.state === "waiting_for_agent") {
          entries.push({ companyId, issueId, identifier: issue.identifier ?? issueId, id: row.id,
            expiresAt: row.expiresAt, waitingForAgent: true });
          continue;
        }
        if (!row.actionable || !("snapshotHash" in row)) continue;
        const entry = { companyId, issueId, identifier: issue.identifier ?? issueId, issueTitle: issue.title, id: row.id,
          expiresAt: row.expiresAt, snapshotHash: row.snapshotHash };
        // A cache hint can only omit a label. It never grants access or authorizes a decision.
        if (params.known && typeof params.known === "object" &&
            (params.known as Record<string, unknown>)[row.id] === row.snapshotHash) {
          entries.push(entry);
          continue;
        }
        try {
          const preview = await input.governance.preview({ ...human, issueId, operationId: row.id });
          if (preview.operation.state !== "pending" || preview.snapshotHash !== row.snapshotHash ||
              preview.snapshot.operationType !== "mail-send") continue;
          const { message } = preview.snapshot.payload as { message: { subject: string; toRecipients?: Array<string | { emailAddress: { address: string } }> } };
          const first = message.toRecipients?.[0];
          entries.push({ ...entry, subject: message.subject.slice(0, 256),
            recipient: typeof first === "string" ? first : first?.emailAddress.address ?? "" });
        } catch (error) {
          if (!(error instanceof GovernanceError) || !["operation_not_found", "operation_invalidated", "operation_expired",
            "approval_forbidden", "operation_forbidden", "agent_unavailable", "connection_unavailable"].includes(error.code)) throw error;
        }
      }
    }
    return entries.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id));
  });
  register("task-mail-verify-draft", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const operationId = uuid(params.operationId);
    const issue = await getIssue(human.companyId, issueId);
    const { operation, snapshot, snapshotHash } = await input.governance.preview({ ...human, operationId, issueId });
    if (operation.state !== "pending" || issue.assigneeAgentId !== snapshot.agentId || issue.projectId !== snapshot.projectId ||
        snapshotHash !== params.snapshotHash) throw new GovernanceError("operation_invalidated");
    // This diagnostic can inspect a closed preparation without reopening it or returning message content.
    return { issueId, operationId, snapshotHash, current: await input.runtime.verifyTaskDraft(snapshot) };
  });
  register("task-mail-recheck", async (params, context) => {
    const { companyId, userId } = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const operationId = uuid(params.operationId);
    await getIssue(companyId, issueId);
    const scope = [companyId, issueId, operationId];
    const [row] = await ctx.db.query<DueMail>(`SELECT ${receiptColumns} FROM ${operations}
      WHERE company_id=$1 AND issue_id=$2 AND id=$3 AND state IN ('succeeded','unknown')
      AND metadata_purged_at IS NULL AND metadata_purge_after>now()`, scope);
    if (!row) throw new GovernanceError("operation_not_found");
    if (row.mail_receipt_status === "confirmed") return { issueId, operationId, confirmed: true, changed: false };
    if (row.mail_receipt_status !== "unconfirmed") throw new GovernanceError("operation_state_invalid");
    if (params.internetMessageId !== undefined && typeof params.internetMessageId !== "string") throw new GovernanceError("input_invalid");
    const sentAt = await input.runtime.findMailReceipt({ ...receiptInput(row), manualRecheck: true, internetMessageId: params.internetMessageId });
    if (!sentAt) return { issueId, operationId, confirmed: false, changed: false };
    const saved = await ctx.db.execute(`UPDATE ${operations} SET mail_receipt_status='confirmed',mail_sent_at=$4::timestamptz,
      audit=audit || jsonb_build_array(jsonb_build_object('state',state,'actorId',$5::text,'at',now(),'correlationId',id::text,'event','sent_items_confirmed'))
      WHERE company_id=$1 AND issue_id=$2 AND id=$3 AND state IN ('succeeded','unknown')
      AND mail_receipt_status='unconfirmed' AND metadata_purged_at IS NULL AND metadata_purge_after>now()`, [...scope, sentAt, userId]);
    if (saved.rowCount !== 1) throw new GovernanceError("operation_invalidated");
    return { issueId, operationId, confirmed: true, changed: true, sentAt };
  });
  register("task-mail-preview", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const preview = await input.governance.preview({ ...human, operationId: uuid(params.operationId), issueId });
    if (preview.operation.state !== "pending") throw new GovernanceError("operation_state_invalid");
    await assertIssue(human.companyId, issueId, preview.snapshot.agentId, preview.snapshot.projectId);
    const payload = preview.snapshot.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.version === 2 &&
        !await input.runtime.verifyTaskDraft(preview.snapshot)) throw new GovernanceError("operation_invalidated");
    return preview;
  });
  register("task-mail-attachment-options", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const preview = await input.governance.preview({ ...human, operationId: uuid(params.operationId), issueId });
    if (preview.operation.state !== "pending") throw new GovernanceError("operation_state_invalid");
    await assertIssue(human.companyId, issueId, preview.snapshot.agentId, preview.snapshot.projectId);
    const files = await listTaskAttachments(ctx, human.companyId, issueId);
    return { companyId: human.companyId, issueId, files: files.map(file => ({ id: file.id, name: file.originalFilename || "attachment", byteSize: file.byteSize })) };
  });
  register("task-mail-edit-attachments", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const operationId = uuid(params.operationId);
    const { snapshotHash, files, remove } = params;
    if (typeof snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(snapshotHash) || !Array.isArray(files) || files.length > MAX_MAIL_ATTACHMENTS) {
      throw new GovernanceError("input_invalid");
    }
    return input.governance.editPendingTaskMail({ ...human, issueId, operationId, snapshotHash }, async snapshot => {
      await assertIssue(human.companyId, issueId, snapshot.agentId, snapshot.projectId);
      const selected = await readTaskAttachments(ctx, human.companyId, issueId, params.issueAttachmentIds);
      return editTaskMailAttachments(snapshot.payload, [...files, ...selected], remove);
    });
  });
  register("task-mail-send", async (params, context) => {
    const { companyId, userId } = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const operationId = uuid(params.operationId);
    const { snapshotHash } = params;
    if (typeof snapshotHash !== "string" || !/^[0-9a-f]{64}$/.test(snapshotHash)) throw new GovernanceError("decision_invalid");
    return input.governance.execute({ companyId, operationId, taskApproval: { issueId, userId, snapshotHash,
      assertIssue: (agentId, projectId) => assertIssue(companyId, issueId, agentId, projectId) } });
  });
  register("task-mail-reject", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const preview = await input.governance.preview({ ...human, issueId, operationId: uuid(params.operationId) });
    await assertIssue(human.companyId, issueId, preview.snapshot.agentId, preview.snapshot.projectId);
    const { snapshotHash } = params;
    if (typeof snapshotHash !== "string" || !/^[0-9a-f]{64}$/.test(snapshotHash)) throw new GovernanceError("decision_invalid");
    return input.governance.decide({ ...human, issueId, operationId: uuid(params.operationId), snapshotHash, approve: false });
  });

  ctx.jobs.register("task-mail-reconcile", () => input.track(async () => {
    const rows = await readJobInput(() => ctx.db.query<DueMail>(`SELECT ${receiptColumns}
      FROM ${operations} WHERE issue_id IS NOT NULL AND mail_woken_at IS NULL AND state IN ${finishedStates}
      AND (mail_check_after IS NULL OR mail_check_after <= now()) ORDER BY mail_check_after NULLS FIRST,created_at LIMIT 4`));
    for (const row of rows) {
      try { await reconcile(row); }
      catch { ctx.logger.warn("task_mail_reconcile_deferred"); }
    }
  }));

  async function reconcile(row: DueMail) {
    const scope = [row.company_id, row.issue_id, row.id];
    const where = "company_id=$1 AND issue_id=$2 AND id=$3 AND mail_woken_at IS NULL";
    const claimed = await ctx.db.execute(`UPDATE ${operations} SET mail_check_after=now()+interval '3 minutes'
      WHERE ${where} AND (mail_check_after IS NULL OR mail_check_after<=now())`, scope);
    if (claimed.rowCount !== 1) return;

    let status = row.mail_receipt_status;
    const declined = row.state === "rejected" || row.state === "expired";
    if (!status && !declined) {
      let sentAt: string | null = null;
      if (row.state === "failed") status = "failed";
      else {
        const request = receiptInput(row);
        try {
          sentAt = await input.runtime.findMailReceipt(request);
        } catch { ctx.logger.warn("task_mail_receipt_lookup_deferred"); }
        if (sentAt) status = "confirmed";
        else if (Date.now() - Date.parse(request.reservedAt) >= receiptWindowMs) status = "unconfirmed";
      }
      if (!status) return;
      const saved = await ctx.db.execute(`UPDATE ${operations} SET mail_receipt_status=$4,mail_sent_at=$5::timestamptz
        WHERE ${where} AND mail_receipt_status IS NULL`, [...scope, status, sentAt]);
      if (saved.rowCount !== 1) return;
    }

    const issue = await ctx.issues.get(row.issue_id, row.company_id);
    if (issue && issue.id === row.issue_id && issue.companyId === row.company_id && !["done", "cancelled"].includes(issue.status) && issue.assigneeAgentId === row.agent_id && issue.projectId === row.project_id) {
      const wakeup = await ctx.issues.requestWakeup(row.issue_id, row.company_id, {
        reason: `m365_mail_${status ?? row.state}:${row.id}`, contextSource: "m365.task-mail-receipt", idempotencyKey: `m365-mail-receipt:${row.id}`,
      });
      if (!wakeup.queued && !wakeup.runId) return;
    }
    await ctx.db.execute(`UPDATE ${operations} SET mail_woken_at=now() WHERE ${where}`, scope);
  }
}
