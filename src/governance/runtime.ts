import { changeAccountAccess, type AccountAccess } from "./account-access.js";
import { COMPANY_MAIL_READ, operationTypes, type PermissionRule } from "./types.js";
import type { PluginContext, PluginPerformActionContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { GovernanceService, governanceFailureSignal, type GovernanceObserver, type GovernanceExecutor } from "./governance-service.js";
import { SqlGovernanceStore } from "./sql-governance-store.js";
import { GovernanceError, type AgentBinding, type AgentIdentity, type KeyResolver } from "./types.js";

import { governanceTools } from "./tool-declarations.js";
import { readJobInput } from "../host-scope.js";

export type GovernanceFactory = (ctx: PluginContext) => GovernanceService;
type RegisterAction = PluginContext["actions"]["register"];
const publicErrors = new Set([
  "approval_forbidden", "approver_unavailable", "authorization_unavailable", "agent_unavailable", "connection_not_found", "connection_unavailable",
  "decision_invalid", "executor_unavailable", "expiry_invalid", "identity_invalid", "input_invalid", "key_unavailable", "key_rate_limited", "connection_id_required",
  "limit_invalid", "operation_expired", "operation_invalidated", "operation_not_found", "operation_state_invalid",
  "operation_forbidden", "operation_type_invalid", "payload_invalid", "payload_too_large", "permission_denied",
  "account_setup_required", "policy_conflict", "policy_invalid", "resource_invalid", "snapshot_mismatch", "snapshot_unavailable", "storage_unavailable",
  "result_invalid", "result_unavailable", "retention_invalid",
]);
function safeCode(error: unknown) {
  return error instanceof GovernanceError && publicErrors.has(error.code) ? error.code : "governance_unavailable";
}

export function registerGovernance(input: {
  ctx: PluginContext; registerAction: RegisterAction; resolveKey: KeyResolver;
  authorizeHuman: (context: PluginPerformActionContext) => Promise<{ companyId: string; userId: string }>;
  track: <T>(operation: () => Promise<T>) => Promise<T>; factory?: GovernanceFactory;
  observe?: GovernanceObserver;
  executor?: GovernanceExecutor;
}) {
  const { ctx } = input;
  const authorizeHuman = async (context: PluginPerformActionContext) => {
    try { return await input.authorizeHuman(context); }
    catch { throw new GovernanceError("approval_forbidden"); }
  };
  const service = input.factory?.(ctx) ?? new GovernanceService({ store: new SqlGovernanceStore(ctx.db), resolveKey: input.resolveKey, observe: input.observe, executor: input.executor,
    authorizeAgent: async (companyId, agentId) => {
      const agent = await ctx.agents.get(agentId, companyId);
      return !!agent && agent.id === agentId && agent.companyId === companyId && ["idle", "running"].includes(agent.status);
    },
    authorizeApprover: async (companyId, userId) => {
      const members = await ctx.access.members.list({ companyId });
      return members.some((member) => member.companyId === companyId && member.principalType === "user" &&
        member.principalId === userId && member.status === "active" && member.grants.some((grant) =>
          grant.scope === null && ["tools:manage_connections", "tools:admin"].includes(grant.permissionKey)));
    },
  });
  const observeFailure = async (company: unknown, error: unknown) => {
    // Only host-created context supplies tenancy. Payload company/actor fields
    // never select a metrics namespace, including authorization failures.
    let companyId: string;
    try { companyId = uuid(company); } catch { return; }
    const event = governanceFailureSignal(error, "action");
    if (!event) return;
    try { await input.observe?.(companyId, event); } catch { /* host wrapper reports telemetry_unavailable */ }
  };
  const register: RegisterAction = (name, handler) => input.registerAction(name, async (params, context) => {
    try { return await input.track(() => handler(params, context)); }
    catch (error) { await observeFailure(context.companyId, error); throw new GovernanceError(safeCode(error)); }
  });
  register("policy-get", async (params, context) => {
    const human = await authorizeHuman(context);
    return service.getPolicy(human.companyId, uuid(params.connectionId));
  });
  register("mail-delegates-set", async (params, context) => {
    const { companyId, userId } = await authorizeHuman(context);
    const connectionId = uuid(params.connectionId);
    const revision = Number(params.expectedRevision);
    if (!Number.isSafeInteger(params.expectedRevision) || revision < 0 || !Array.isArray(params.userIds) || params.userIds.length > 100 ||
      params.userIds.some(id => typeof id !== "string" || !id.length || id.length > 128)) throw new GovernanceError("input_invalid");
    const current = await service.getPolicy(companyId, connectionId);
    if (current.ownerUserId !== userId) throw new GovernanceError("approval_forbidden");
    if (current.revision !== revision) throw new GovernanceError("policy_conflict");
    const delegates = [...new Set(params.userIds as string[])].filter(id => id !== userId);
    if (delegates.length) {
      const members = await ctx.access.members.list({ companyId });
      if (delegates.some(id => !members.some(member => member.companyId === companyId && member.principalType === "user" &&
        member.principalId === id && member.status === "active" && member.grants.some(grant => grant.scope === null &&
          ["tools:manage_connections", "tools:admin"].includes(grant.permissionKey))))) throw new GovernanceError("approver_unavailable");
    }
    if (!await new SqlGovernanceStore(ctx.db).setMailDelegates(companyId, connectionId, revision, userId, delegates)) throw new GovernanceError("policy_conflict");
    return service.getPolicy(companyId, connectionId);
  });
  register("policy-set", async (params, context) => {
    const human = await authorizeHuman(context);
    const connectionId = uuid(params.connectionId);
    if (!Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0 ||
      !Array.isArray(params.bindings) || params.bindings.length > 100 ||
      !Array.isArray(params.approverUserIds) || params.approverUserIds.length > 100) throw new GovernanceError("policy_invalid");
    for (const binding of params.bindings) {
      if (typeof binding !== "object" || !binding) throw new GovernanceError("policy_invalid");
      if (binding.agentId === COMPANY_MAIL_READ) continue;
      const agent = await ctx.agents.get(uuid(binding.agentId), human.companyId);
      if (!agent || agent.companyId !== human.companyId || agent.status === "terminated" || agent.status === "pending_approval") throw new GovernanceError("agent_unavailable");
    }
    const members = await ctx.access.members.list({ companyId: human.companyId });
    for (const userId of params.approverUserIds) {
      if (typeof userId !== "string" || !members.some((member) => member.companyId === human.companyId &&
        member.principalType === "user" && member.principalId === userId && member.status === "active" &&
        member.grants.some((grant) => grant.scope === null && ["tools:manage_connections", "tools:admin"].includes(grant.permissionKey)))) {
        throw new GovernanceError("approver_unavailable");
      }
    }
    return service.setPolicy({ companyId: human.companyId, connectionId, expectedRevision: Number(params.expectedRevision),
      bindings: params.bindings as AgentBinding[], approverUserIds: params.approverUserIds as string[], actorId: human.userId });
  });
  register("account-access-setup", async (params, context) => {
    const human = await authorizeHuman(context);
    const connectionId = uuid(params.connectionId);
    if (params.workAccountOnly !== true || !Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0) throw new GovernanceError("input_invalid");
    const current = await service.getPolicy(human.companyId, connectionId);
    if (current.revision !== params.expectedRevision) throw new GovernanceError("policy_conflict");
    if (current.status !== "connected" || current.bindings.length) throw new GovernanceError("account_setup_required");
    if (!/^[a-z_][a-z0-9_]*$/.test(ctx.db.namespace)) throw new GovernanceError("storage_unavailable");
    // The human explicitly attests this new account contains company data only.
    // No agent receives access here; assigning an agent is a separate reviewed action.
    const rules = operationTypes.map(operationType => ({ operationType, resources: ["*"] }));
    const result = await ctx.db.execute(`UPDATE "${ctx.db.namespace}"."connections"
      SET account_access_rules=$4::text::jsonb, policy_revision=policy_revision+1,
        policy_approver_user_ids=$5::text::jsonb, policy_changed_by=$6,policy_changed_at=now()
      WHERE company_id=$1 AND id=$2 AND policy_revision=$3 AND status='connected'
        AND account_access_rules='[]'::jsonb AND policy_bindings='[]'::jsonb`,
      [human.companyId,connectionId,current.revision,JSON.stringify(rules),
        JSON.stringify(current.approverUserIds.length ? current.approverUserIds : [human.userId]),human.userId]);
    if (result.rowCount !== 1) throw new GovernanceError("policy_conflict");
    return service.getPolicy(human.companyId, connectionId);
  });
  register("account-access-set", async (params, context) => {
    const human = await authorizeHuman(context);
    const connectionId = uuid(params.connectionId);
    const agentId = uuid(params.agentId);
    if (typeof params.level !== "string" || !["none", "read", "write"].includes(params.level) ||
      !Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0) throw new GovernanceError("input_invalid");
    const current = await service.getPolicy(human.companyId, connectionId);
    if (current.revision !== params.expectedRevision) throw new GovernanceError("policy_conflict");
    if (params.level !== "none") {
      const agent = await ctx.agents.get(agentId, human.companyId);
      if (!agent || agent.id !== agentId || agent.companyId !== human.companyId || !["idle", "running", "paused"].includes(agent.status)) throw new GovernanceError("agent_unavailable");
      if (current.status !== "connected") throw new GovernanceError("connection_unavailable");
    }
    if (!/^[a-z_][a-z0-9_]*$/.test(ctx.db.namespace)) throw new GovernanceError("storage_unavailable");
    const rows = await ctx.db.query<{ account_access_rules: PermissionRule[] }>(
      `SELECT account_access_rules FROM "${ctx.db.namespace}"."connections" WHERE company_id=$1 AND id=$2`, [human.companyId, connectionId]);
    if (rows.length !== 1) throw new GovernanceError("connection_not_found");
    const bindings = changeAccountAccess(current.bindings, agentId, rows[0]!.account_access_rules, params.level as AccountAccess);
    return service.setPolicy({ companyId: human.companyId, connectionId, expectedRevision: current.revision,
      bindings, approverUserIds: current.approverUserIds, actorId: human.userId });
  });
  register("operation-list", async (_params, context) => {
    const human = await authorizeHuman(context);
    return service.list({ companyId: human.companyId, limit: 100 });
  });
  register("operation-preview", async (params, context) => {
    const human = await authorizeHuman(context);
    return service.preview({ ...human, operationId: uuid(params.operationId) });
  });
  register("operation-decide", async (params, context) => {
    const human = await authorizeHuman(context);
    if (typeof params.approve !== "boolean" || typeof params.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(params.snapshotHash)) throw new GovernanceError("decision_invalid");
    return service.decide({ ...human, operationId: uuid(params.operationId), snapshotHash: params.snapshotHash, approve: params.approve });
  });
  register("operation-execute", async (params, context) => {
    const human = await authorizeHuman(context);
    // This separate stage only consumes a persisted approval. No payload enters from this action.
    return service.execute({ ...human, operationId: uuid(params.operationId) });
  });
  register("operation-invalidate", async (params, context) => {
    const human = await authorizeHuman(context);
    return service.invalidate({ ...human,operationId: uuid(params.operationId),
      ...(params.issueId ? { issueId: uuid(params.issueId), snapshotHash: String(params.snapshotHash) } : {}) });
  });
  register("operation-maintenance", async (_params, context) => {
    const human = await authorizeHuman(context);
    const recovered = await service.recover(human.companyId, new Date(Date.now() - 15 * 60_000).toISOString());
    const purged = await service.purge(human.companyId);
    return { recovered, purged };
  });
  ctx.jobs.register("operation-retention", async () => {
    try {
      await input.track(async () => {
        const namespace = `"${ctx.db.namespace.replaceAll('"', '""')}"`;
        const cutoff = new Date(Date.now() - 15 * 60_000).toISOString();
        const rows = await readJobInput(() => ctx.db.query<{ company_id: string }>(`SELECT DISTINCT company_id FROM ${namespace}.operations
          WHERE (expires_at <= now() AND snapshot_envelope IS NOT NULL AND state <> 'executing')
            OR (state = 'executing' AND reserved_at < $1::timestamptz)
            OR (state <> 'executing' AND private_result_envelope IS NOT NULL AND private_result_expires_at <= now())
            OR (state <> 'executing' AND metadata_purged_at IS NULL AND metadata_purge_after <= now()
              AND (state NOT IN ('pending','approved') OR expires_at <= now()))
          ORDER BY company_id LIMIT 100`, [cutoff]));
        if (rows.length > 100) throw new GovernanceError("storage_unavailable");
        for (const row of rows) {
          const companyId = uuid(row.company_id);
          await service.recover(companyId, cutoff);
          await service.purge(companyId);
        }
      });
    } catch (error) { throw new GovernanceError(safeCode(error)); }
  });
  for (const declaration of governanceTools) {
    ctx.tools.register(declaration.name, declaration, async (raw, runContext) => {
      try {
        return await input.track(async () => {
        const identity = await agentIdentity(ctx, runContext);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new GovernanceError("input_invalid");
        const params = raw as Record<string, unknown>;
        if (declaration.name === "operation-get-result") {
          return { data: await service.getResult({ identity,operationId: uuid(params.operationId) }) };
        }
        if (declaration.name === "operation-get-status") {
          const operation = await service.status({ identity, operationId: uuid(params.operationId) });
          if (operation.issueId && operation.state === "pending") {
            const issue = await ctx.issues.get(operation.issueId, identity.companyId);
            if (!issue || issue.id !== operation.issueId || issue.companyId !== identity.companyId ||
                ["done", "cancelled"].includes(issue.status) || issue.assigneeAgentId !== identity.agentId ||
                issue.projectId !== identity.projectId) return { data: { ...operation, state: "invalidated" } };
          }
          return { data: operation };
        }
        if (params.connectionId === undefined) throw new GovernanceError("connection_id_required");
        const policy = await service.getPolicy(identity.companyId, uuid(params.connectionId));
        if (!policy.bindings.some((binding) => (binding.agentId === identity.agentId || binding.agentId === COMPANY_MAIL_READ) && binding.rules.length > 0)) throw new GovernanceError("permission_denied");
        return { data: { connectionId: policy.connectionId, status: policy.status } };
        });
      } catch (error) {
        await observeFailure(runContext.companyId, error);
        return { error: safeCode(error) };
      }
    });
  }
  return service;
}

export async function agentIdentity(ctx: PluginContext, context: ToolRunContext): Promise<AgentIdentity> {
  // The host represents an unassigned project as an empty string.
  const identity = { companyId: uuid(context.companyId), agentId: uuid(context.agentId), runId: uuid(context.runId), projectId: context.projectId === "" || context.projectId === null ? null : uuid(context.projectId) };
  const agent = await ctx.agents.get(identity.agentId, identity.companyId);
  if (!agent || agent.companyId !== identity.companyId || !["idle", "running"].includes(agent.status)) throw new GovernanceError("agent_unavailable");
  return identity;
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new GovernanceError("input_invalid");
  return value.toLowerCase();
}
