import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import type { DomainRuntime } from "../domains/runtime.js";
import type { GovernanceService } from "./governance-service.js";
import { GovernanceError, type MailReceiptStatus, type OperationState } from "./types.js";
import { editTaskMailAttachments } from "../domains/mail/index.js";
import { listTaskAttachments, readTaskAttachments } from "../domains/mail/task-attachments.js";
import { MAX_MAIL_ATTACHMENTS } from "../domains/mail/attachment-limits.js";
import { DEFAULT_TASK_MAIL_APPROVAL_MINUTES, isTaskMailApprovalMinutes, taskMailApprovalKey } from "./task-mail-settings.js";

const finishedStates = "('succeeded', 'unknown', 'failed', 'rejected', 'expired')";
const receiptWindowMs = 60 * 60_000;
type DueMail = {
  id: string; company_id: string; issue_id: string; run_id: string; agent_id: string; project_id: string | null;
  connection_id: string; connection_generation: number; tenant_id: string; home_account_id: string;
  state: OperationState; reserved_at: string | Date; mail_receipt_status: MailReceiptStatus | null; mail_intent_hash: string;
};

function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw new GovernanceError("input_invalid");
  return value.toLowerCase();
}

export function registerTaskMail(input: {
  ctx: PluginContext; governance: GovernanceService; runtime: Pick<DomainRuntime, "findMailReceipt">;
  registerAction: PluginContext["actions"]["register"];
  authorizeHuman: (context: PluginPerformActionContext) => Promise<{ companyId: string; userId: string }>;
  track: <T>(work: () => Promise<T>) => Promise<T>;
}) {
  const { ctx } = input;
  if (!/^[a-z_][a-z0-9_]*$/.test(ctx.db.namespace)) throw new GovernanceError("storage_unavailable");
  const operations = `"${ctx.db.namespace}"."operations"`;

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
  register("task-mail-list", async (params, context) => {
    const { companyId } = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    await getIssue(companyId, issueId);
    return ctx.db.query(`SELECT id, company_id AS "companyId", issue_id AS "issueId",
      CASE WHEN state='pending' AND expires_at<=now() THEN 'expired' ELSE state END AS state,
      expires_at AS "expiresAt", mail_receipt_status AS "receiptStatus", mail_sent_at AS "sentAt"
      FROM ${operations} WHERE company_id=$1 AND issue_id=$2 ORDER BY created_at DESC, id LIMIT 12`, [companyId, issueId]);
  });
  register("task-mail-preview", async (params, context) => {
    const human = await input.authorizeHuman(context);
    const issueId = uuid(params.issueId);
    const preview = await input.governance.preview({ ...human, operationId: uuid(params.operationId), issueId });
    await assertIssue(human.companyId, issueId, preview.snapshot.agentId, preview.snapshot.projectId);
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
    await getIssue(human.companyId, issueId);
    const { snapshotHash } = params;
    if (typeof snapshotHash !== "string" || !/^[0-9a-f]{64}$/.test(snapshotHash)) throw new GovernanceError("decision_invalid");
    return input.governance.decide({ ...human, issueId, operationId: uuid(params.operationId), snapshotHash, approve: false });
  });

  ctx.jobs.register("task-mail-reconcile", () => input.track(async () => {
    const rows = await ctx.db.query<DueMail>(`SELECT id,company_id,issue_id,run_id,agent_id,project_id,connection_id,
      connection_generation,tenant_id,home_account_id,state,reserved_at,mail_receipt_status,mail_intent_hash
      FROM ${operations} WHERE issue_id IS NOT NULL AND mail_woken_at IS NULL AND state IN ${finishedStates}
      AND (mail_check_after IS NULL OR mail_check_after <= now()) ORDER BY mail_check_after NULLS FIRST,created_at LIMIT 4`);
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
        const reservedAt = new Date(row.reserved_at).toISOString();
        try {
          sentAt = await input.runtime.findMailReceipt({ companyId: row.company_id, agentId: row.agent_id, projectId: row.project_id,
            runId: row.run_id, connectionId: row.connection_id, connectionGeneration: row.connection_generation,
            tenantId: row.tenant_id, homeAccountId: row.home_account_id, operationId: row.id, reservedAt, intentHash: row.mail_intent_hash });
        } catch { ctx.logger.warn("task_mail_receipt_lookup_deferred"); }
        if (sentAt) status = "confirmed";
        else if (Date.now() - Date.parse(reservedAt) >= receiptWindowMs) status = "unconfirmed";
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
