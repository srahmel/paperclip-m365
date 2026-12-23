import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { GraphClient } from "../graph/client.js";
import { NodeHttpsTransport } from "../graph/node-http.js";
import { GraphError, type GraphRequest, type HttpTransport } from "../graph/types.js";
import type { GovernanceExecutor, GovernanceObserver, GovernanceService, ReplacedTaskMail } from "../governance/governance-service.js";
import { authorizePolicy, canonicalJson, immutableJson, privateResult, requireId } from "../governance/policy.js";
import { agentIdentity } from "../governance/runtime.js";
import { isTaskMailApprovalMinutes, taskMailApprovalKey } from "../governance/task-mail-settings.js";
import { GovernanceError, type AgentIdentity, type ConnectionPolicy, type OperationSnapshot } from "../governance/types.js";
import { ConnectionAccessError, type ConnectionManager } from "../auth/connection-manager.js";
import type { DomainContext, DomainModule } from "./types.js";
import { appendMailAttachments, findTaskMailReceipt, resolveSentItems, reviewExistingDraft, saveDraft, validateMailId, verifyCreatedDraft } from "./mail/index.js";
import { readTaskAttachments } from "./mail/task-attachments.js";

type Authority = { identity: AgentIdentity; connectionId: string; policy: ConnectionPolicy;
  resource: string; assertCurrent: () => Promise<void>; snapshot?: Readonly<OperationSnapshot> };

type RequestScope = {
  controller: AbortController;
  mutationEntered: boolean;
  mailRead?: { binding: string; token: string };
};

/** Per-request async authority prevents concurrent agents from sharing a token context. */
/** Undefined keeps the default. An empty list keeps every open request. */
function replacedIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 20 || value.some(id => typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
    throw new GovernanceError("input_invalid");
  }
  return value.map(id => id.toLowerCase());
}
function replacementNote(replaced: ReplacedTaskMail[] = []): string {
  if (!replaced.length) return "";
  const edited = replaced.filter(item => item.editedByOperator).map(item => item.operationId);
  return ` It replaced ${replaced.map(item => item.operationId).join(", ")}, which can no longer be sent. ` +
    "If that was a separate mail, prepare it again with replacesOperationIds set to []." +
    (edited.length ? ` The operator had changed the attachments of ${edited.join(", ")}. Tell them to check the attachments of the new mail.` : "");
}

export class DomainRuntime {
  readonly #scope = new AsyncLocalStorage<RequestScope>();
  readonly #operations = new Set<AbortController>();
  readonly #authority = new AsyncLocalStorage<Authority>();
  readonly #clients = new Map<string, { hosts: string; client: GraphClient }>();
  readonly #configQueues = new Map<string, Promise<void>>();
  readonly #activeCompanies = new Map<string, number>();
  readonly #draftWrites = new Set<string>();
  #active = 0;
  #admissions: { companyId: string; at: number }[] = [];
  #lastAdmissionTime = 0;
  #closed = false;
  constructor(private readonly input: {
    ctx: PluginContext; service: () => GovernanceService; modules: DomainModule[];
    manager: (companyId: string) => Promise<ConnectionManager>;
    track: <T>(work: () => Promise<T>) => Promise<T>;
    observe?: GovernanceObserver; http?: HttpTransport; now?: () => number;
  }) {}

  #guard() {
    const scope = this.#scope.getStore();
    if (this.#closed || scope?.controller.signal.aborted) {
      const code = scope?.controller.signal.reason === "timeout" ? "timeout" : "aborted";
      throw new GraphError(code, undefined, scope?.mutationEntered ? "unknown" : "failed");
    }
  }

  #run<T>(companyId: string, work: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
    const release = this.#admit(companyId);
    const scope: RequestScope = { controller: new AbortController(), mutationEntered: false };
    this.#operations.add(scope.controller);
    let timer: ReturnType<typeof setTimeout>;
    let onAbort!: () => void;
    const expired = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new GraphError(scope.controller.signal.reason === "timeout" ? "timeout" : "aborted", undefined, scope.mutationEntered ? "unknown" : "failed"));
      scope.controller.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => scope.controller.abort("timeout"), timeoutMs);
    });
    const raw = this.#scope.run(scope, async () => {
      try { this.#guard(); return await work(); }
      finally { delete scope.mailRead; release(); this.#operations.delete(scope.controller); }
    });
    // Only the bounded outer race is host-tracked. Uncancellable host calls retain
    // their admission slot until settled, so abandoned raw work never grows unbounded.
    return Promise.race([raw, expired]).finally(() => {
      clearTimeout(timer!); scope.controller.signal.removeEventListener("abort", onAbort);
    });
  }

  #admit(companyId: string): () => void {
    requireId(companyId);
    if (this.#closed) throw new GraphError("aborted");
    const active = this.#activeCompanies.get(companyId) ?? 0;
    if (this.#active >= 8 || active >= 2) throw new GraphError("capacity_exceeded");
    const time = (this.input.now ?? Date.now)();
    if (!Number.isFinite(time)) throw new GraphError("request_invalid");
    const at = Math.max(time, this.#lastAdmissionTime); this.#lastAdmissionTime = at;
    this.#admissions = this.#admissions.filter(entry => entry.at > at - 60_000);
    if (this.#admissions.length >= 240 || this.#admissions.filter(entry => entry.companyId === companyId).length >= 60) throw new GraphError("capacity_exceeded");
    this.#admissions.push({ companyId, at });
    this.#active++; this.#activeCompanies.set(companyId, active + 1);
    return () => {
      this.#active--;
      const remaining = this.#activeCompanies.get(companyId)! - 1;
      if (remaining) this.#activeCompanies.set(companyId, remaining); else this.#activeCompanies.delete(companyId);
    };
  }

  async #configured<T>(companyId: string, work: (hosts: string[], key: string) => T): Promise<T> {
    const previous = this.#configQueues.get(companyId) ?? Promise.resolve();
    const result = previous.then(async () => {
      this.#guard();
      const config = await this.input.ctx.config.get(companyId);
      this.#guard();
      const hosts = config.graphDownloadHosts ?? [];
      if (!Array.isArray(hosts) || hosts.length > 32 || hosts.some(h => typeof h !== "string")) throw new GraphError("request_invalid");
      const ref = config.cacheEncryptionKey as { type?: string; secretId?: string; version?: unknown } | undefined;
      return work([...hosts], JSON.stringify([[...hosts].sort(), config.microsoftClientId, ref?.type, ref?.secretId, ref?.version]));
    });
    const tail = result.then(() => undefined, () => undefined);
    this.#configQueues.set(companyId, tail);
    try { return await result; }
    finally { if (this.#configQueues.get(companyId) === tail) this.#configQueues.delete(companyId); }
  }

  async #client(companyId: string) {
    return this.#configured(companyId, (hosts, key) => this.#clientFor(companyId, hosts, key));
  }
  #clientFor(companyId: string, hosts: string[], key: string) {
    this.#guard();
    const old = this.#clients.get(companyId);
    if (old?.hosts === key) return old.client;
    if (!old && this.#clients.size >= 64) throw new GraphError("capacity_exceeded");
    const client = new GraphClient({ http: this.input.http ?? new NodeHttpsTransport(), downloadHosts: hosts,
      authorize: async (request, scopes, signal, forceRefresh) => {
        const authority = this.#authority.getStore();
        if (!authority || request.binding.companyId !== authority.identity.companyId || request.binding.agentId !== authority.identity.agentId ||
            request.binding.projectId !== authority.identity.projectId || request.binding.connectionId !== authority.connectionId) throw new GraphError("authority_unavailable");
        await this.#configured(companyId, (_hosts, current) => { if (current !== key) throw new GraphError("authority_unavailable"); });
        await this.#check(authority, request);
        const scope = this.#scope.getStore()!;
        // A multi-step mail read (especially attachment verification) uses one
        // token within this invocation. Every GET still checks live authority.
        const binding = request.method === "GET" && scopes.length === 1 && scopes[0] === "Mail.Read"
          ? JSON.stringify([key, request.binding, authority.identity.runId, authority.policy.revision]) : null;
        if (forceRefresh || request.method !== "GET") delete scope.mailRead;
        let token = binding && scope.mailRead?.binding === binding ? scope.mailRead.token : undefined;
        if (!token) {
          const manager = await this.input.manager(companyId);
          for (let attempt = 0; ; attempt++) {
            await this.#check(authority, request);
            if (signal.aborted) throw new GraphError("aborted");
            try {
              token = await manager.acquireAccessToken(companyId, authority.connectionId, [...scopes], signal, forceRefresh);
              break;
            } catch (error) {
              if (!(error instanceof ConnectionAccessError)) throw error;
              const { code } = error;
              if (code === "cache_conflict" || code === "token_temporarily_unavailable") {
                if (attempt === 0 && request.method === "GET" && !forceRefresh) {
                  await delay(code === "cache_conflict" ? 25 : 300, undefined, { signal });
                  continue;
                }
                throw new GraphError(code);
              }
              if (code === "key_rate_limited" || code === "interaction_required" || code === "consent_revoked") throw new GraphError(code);
              throw error;
            }
          }
        }
        await this.#configured(companyId, (_hosts, current) => { if (current !== key) throw new GraphError("authority_unavailable"); });
        await this.#check(authority, request);
        if (signal.aborted || this.#closed) throw new GraphError("aborted");
        if (binding) scope.mailRead = { binding, token };
        return token;
      },
      emit: event => { void this.input.observe?.(companyId, { kind: "graph", operationType: event.operationType,
        statusClass: event.statusClass, throttled: event.errorClass === "throttled", retryAfterSeconds: event.retryAfterSeconds ?? 0,
        durationMs: event.durationMs }).catch(() => undefined); },
    });
    old?.client.dispose();
    this.#clients.set(companyId, { hosts: key, client });
    return client;
  }

  async #check(authority: Authority, request?: GraphRequest) {
    this.#guard();
    await authority.assertCurrent();
    this.#guard();
    const agent = await this.input.ctx.agents.get(authority.identity.agentId, authority.identity.companyId);
    this.#guard();
    if (!agent || agent.companyId !== authority.identity.companyId || !["idle", "running"].includes(agent.status)) throw new GovernanceError("agent_unavailable");
    const live = await this.input.service().getPolicy(authority.identity.companyId, authority.connectionId);
    this.#guard();
    if (live.revision !== authority.policy.revision || live.generation !== authority.policy.generation ||
        live.tenantId !== authority.policy.tenantId || live.homeAccountId !== authority.policy.homeAccountId) throw new GovernanceError("operation_invalidated");
    if (request) {
      authorizePolicy(live, authority.identity, request.operationType, authority.resource);
      if ((request.method !== "GET" || request.operationType === "mail-download-attachment") && (!authority.snapshot || request.operationType !== authority.snapshot.operationType || authority.resource !== authority.snapshot.resource)) throw new GovernanceError("operation_forbidden");
      if (request.binding.generation !== live.generation || request.binding.tenantId !== live.tenantId || request.binding.homeAccountId !== live.homeAccountId) throw new GraphError("authority_unavailable");
    }
    await authority.assertCurrent();
    this.#guard();
  }

  #context(base: Omit<Authority, "resource">): DomainContext {
    let mutationStarted = false;
    const dispatch = async <T>(resource: string, request: Omit<GraphRequest, "binding">, download: boolean): Promise<T> => {
      if (request.method !== "GET") {
        if (!base.snapshot || mutationStarted) throw new GovernanceError("operation_forbidden");
        mutationStarted = true;
      }
      const authority = { ...base, resource };
      const full: GraphRequest = { ...request, binding: { companyId: base.identity.companyId, agentId: base.identity.agentId,
        projectId: base.identity.projectId, connectionId: base.connectionId, generation: base.policy.generation,
        tenantId: base.policy.tenantId!, homeAccountId: base.policy.homeAccountId! } };
      return this.#authority.run(authority, async () => {
        let client: GraphClient;
        try {
          await this.#check(authority, full);
          client = await this.#client(base.identity.companyId);
        } catch (error) {
          // No transport was entered; a rejected preflight is a definite failure.
          if (error instanceof GraphError || (error instanceof GovernanceError &&
            (!base.snapshot || (request.operationType === "mail-list-folders" && request.method === "GET" && error.code === "operation_forbidden")))) throw error;
          throw new GraphError("authority_unavailable");
        }
        this.#guard();
        const scope = this.#scope.getStore()!;
        if (request.method !== "GET") scope.mutationEntered = true;
        const result = download ? await client.download(full, scope.controller.signal) : await client.request(full, scope.controller.signal);
        // Never hand content to an agent whose rights changed during the request.
        try { await this.#check(authority, full); }
        catch (error) {
          if (request.method !== "GET") throw new GraphError("authority_unavailable", undefined, "unknown");
          throw error;
        }
        return result as T;
      });
    };
    return { accountUsername: base.policy.accountUsername, request: (resource, request) => dispatch(resource, request, false),
      download: (resource, request) => dispatch(resource, request, true),
      assertCurrent: () => this.#check({ ...base, resource: base.snapshot?.resource ?? "internal" }) };
  }

  readonly execute: GovernanceExecutor = async (snapshot, assertCurrent, operationId) => {
    try { return await this.#run(snapshot.companyId, async () => {
    const module = this.input.modules.find(m => m.tools.some(t => t.name.startsWith(snapshot.operationType.split("-")[0] + "-")));
    if (!module) throw new GovernanceError("executor_unavailable");
    const policy = await this.input.service().getPolicy(snapshot.companyId, snapshot.connectionId);
    this.#guard();
    await assertCurrent();
    this.#guard();
    const context = this.#context({ identity: snapshot, connectionId: snapshot.connectionId, policy, snapshot, assertCurrent });
    if (snapshot.issueId) {
      try { await this.#receiptFolder(context, snapshot, policy); }
      catch { return { state: "failed", result: { schemaVersion: 1, code: "failed", resourceKind: "mail", errorCode: "validation_failed" } }; }
    }
    return await module.execute(snapshot, context, operationId);
    }); } catch (error) {
      // Capacity, shutdown and timed-out preflight can positively establish that
      // no mutation transport was entered. Preserve that proof for governance.
      if (error instanceof GraphError && error.mutationOutcome === "failed") return { state: "failed", result: {
        schemaVersion: 1, code: "failed", resourceKind: "none", errorCode: "validation_failed",
      } };
      throw error;
    }
  };

  async #receiptFolder(context: DomainContext, identity: AgentIdentity, policy: ConnectionPolicy) {
    const folder = await resolveSentItems(context);
    authorizePolicy(policy, identity, "mail-list-messages", `mail-folder:${folder}`);
    return folder;
  }

  async verifyTaskDraft(snapshot: Readonly<OperationSnapshot>) {
    const payload = snapshot.payload;
    if (!snapshot.issueId || snapshot.operationType !== "mail-send" || !payload || typeof payload !== "object" ||
        Array.isArray(payload) || payload.version !== 2) throw new GovernanceError("input_invalid");
    const source = payload.source;
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new GovernanceError("input_invalid");
    return this.#run(snapshot.companyId, async () => {
      const policy = await this.input.service().getPolicy(snapshot.companyId, snapshot.connectionId);
      if (policy.generation !== snapshot.connectionGeneration || policy.revision !== snapshot.policyRevision ||
          policy.tenantId !== snapshot.tenantId || policy.homeAccountId !== snapshot.homeAccountId) throw new GovernanceError("operation_invalidated");
      const context = this.#context({ identity: snapshot, connectionId: snapshot.connectionId, policy, assertCurrent: async () => {} });
      const current = await reviewExistingDraft(context, validateMailId(source.parentFolderId), validateMailId(source.id));
      return canonicalJson(current) === canonicalJson(payload);
    });
  }

  async findMailReceipt(input: AgentIdentity & { connectionId: string; connectionGeneration: number; tenantId: string; homeAccountId: string; operationId: string; reservedAt: string; intentHash?: string; manualRecheck?: boolean; internetMessageId?: string }): Promise<string | null> {
    return this.#run(input.companyId, async () => {
      const policy = await this.input.service().getPolicy(input.companyId, input.connectionId);
      // Only a human-initiated evidence lookup can cross a reauthentication of the same account.
      if ((policy.generation !== input.connectionGeneration && !(input.manualRecheck && policy.generation > input.connectionGeneration)) ||
          policy.tenantId !== input.tenantId || policy.homeAccountId !== input.homeAccountId) throw new GovernanceError("operation_invalidated");
      const context = this.#context({ identity: input, connectionId: input.connectionId, policy, assertCurrent: async () => {} });
      const folder = await this.#receiptFolder(context, input, policy);
      return findTaskMailReceipt(context, folder, input.operationId, input.reservedAt,
        input.intentHash ? { connectionId: input.connectionId, hash: input.intentHash } : undefined, input.internetMessageId);
    });
  }

  async #taskAuthority(identity: AgentIdentity, rawIssueId: unknown) {
    if (typeof rawIssueId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(rawIssueId)) throw new GovernanceError("input_invalid");
    const issueId = rawIssueId.toLowerCase();
    const assertTask = async () => {
      // A host-authenticated follow-up may prepare mail for another open task
      // owned by the same agent in the same project. Run history is not a grant.
      const { companyId, projectId, agentId } = identity;
      const issue = await this.input.ctx.issues.get(issueId, companyId);
      if (!issue || issue.id !== issueId || issue.companyId !== companyId ||
        ["done", "cancelled"].includes(issue.status)) throw new GovernanceError("task_unavailable");
      if (issue.projectId !== projectId) throw new GovernanceError("task_project_mismatch");
      if (issue.assigneeAgentId !== agentId) throw new GovernanceError("task_assignee_mismatch");
    };
    await assertTask();
    return { issueId, assertTask };
  }

  async #createTaskDraft(module: DomainModule, identity: AgentIdentity, connectionId: string, policy: ConnectionPolicy, params: Record<string, unknown>) {
    const { issueId, createMode, folderId, ...fields } = params;
    if (createMode !== "new" && createMode !== "reply") throw new GovernanceError("input_invalid");
    const reply = createMode === "reply";
    const folder = validateMailId(folderId);
    const resource = `mail-folder:${folder}`;
    const operationType = reply ? "mail-create-reply-draft" : "mail-create-draft";
    authorizePolicy(policy, identity, operationType, resource);
    authorizePolicy(policy, identity, "mail-get-message", resource);
    const { assertTask } = await this.#taskAuthority(identity, issueId);
    const key = JSON.stringify([identity.companyId, connectionId, issueId, createMode, fields.messageId]);
    if (this.#draftWrites.has(key)) throw new GovernanceError("draft_save_in_progress");
    this.#draftWrites.add(key);
    try {
      const base = { identity, connectionId, policy, assertCurrent: assertTask };
      const prepared = await module.prepare(reply ? "mail-prepare-reply-draft" : "mail-prepare-create-draft",
        { ...fields, draftsFolderId: folder }, this.#context(base));
      if (prepared.operationType !== operationType || prepared.resource !== resource) throw new GovernanceError("operation_forbidden");
      const snapshot: OperationSnapshot = { schemaVersion: 1, ...identity, connectionId, ...prepared,
        policyRevision: policy.revision, connectionGeneration: policy.generation,
        tenantId: policy.tenantId, homeAccountId: policy.homeAccountId,
        expiresAt: new Date((this.input.now ?? Date.now)() + 120_000).toISOString() };
      await assertTask();
      const ctx = this.#context({ ...base, snapshot });
      const outcome = await module.execute(snapshot, ctx);
      if (outcome.state === "unknown") throw new GovernanceError("draft_save_unverified");
      if (outcome.state !== "succeeded") throw new GovernanceError("operation_invalidated");
      const id = privateResult(outcome.privateResult)?.resourceId;
      if (!id) throw new GovernanceError("draft_save_unverified");
      return await verifyCreatedDraft(ctx, folder, id, snapshot.payload);
    } finally { this.#draftWrites.delete(key); }
  }

  async #saveTaskDraft(identity: AgentIdentity, connectionId: string, policy: ConnectionPolicy, params: Record<string, unknown>) {
    const resource = `mail-folder:${validateMailId(params.folderId)}`;
    const messageId = validateMailId(params.messageId);
    authorizePolicy(policy, identity, "mail-update-draft", resource);
    if (!policy.tenantId || !policy.homeAccountId) throw new GovernanceError("connection_unavailable");
    const { issueId, assertTask } = await this.#taskAuthority(identity, params.issueId);
    const key = JSON.stringify([identity.companyId, connectionId, messageId]);
    if (this.#draftWrites.has(key)) throw new GovernanceError("draft_save_in_progress");
    this.#draftWrites.add(key);
    try {
      const files = await readTaskAttachments(this.input.ctx, identity.companyId, issueId,
        params.issueAttachmentId === undefined ? undefined : [params.issueAttachmentId]);
      const snapshot: OperationSnapshot = { schemaVersion: 1, ...identity, connectionId, resource, operationType: "mail-update-draft", payload: null,
        policyRevision: policy.revision, connectionGeneration: policy.generation, tenantId: policy.tenantId, homeAccountId: policy.homeAccountId,
        expiresAt: new Date((this.input.now ?? Date.now)() + 120_000).toISOString() };
      return await saveDraft(this.#context({ identity, connectionId, policy, snapshot, assertCurrent: assertTask }), params, files[0]);
    } finally { this.#draftWrites.delete(key); }
  }

  register() {
    for (const module of this.input.modules) for (const tool of module.tools) {
      this.input.ctx.tools.register(tool.name, tool, async (raw, run) => {
        try {
          return await this.input.track(() => this.#run(run.companyId, async () => {
          const identity = await agentIdentity(this.input.ctx, run);
          this.#guard();
          const params = immutableJson(raw) as Record<string, unknown>;
          if (!params || typeof params !== "object" || Array.isArray(params)) throw new GovernanceError("input_invalid");
          if (params.connectionId === undefined) throw new GovernanceError("connection_id_required");
          requireId(params.connectionId);
          const connectionId = params.connectionId;
          const policy = await this.input.service().getPolicy(identity.companyId, connectionId);
          this.#guard();
          const context = this.#context({ identity, connectionId, policy, assertCurrent: async () => {} });
          if (tool.name === "mail-save-draft" && params.createMode !== undefined) {
            return { data: await this.#createTaskDraft(module, identity, connectionId, policy, params) };
          }
          if (tool.name === "mail-save-draft") return { data: await this.#saveTaskDraft(identity, connectionId, policy, params) };
          if (["mail-download-attachment", "mail-prepare-download-attachment"].includes(tool.name)) {
            // Assigned reads inherit the existing message and folder grants.
            const prepared = await module.prepare("mail-prepare-download-attachment", params, context);
            await context.assertCurrent();
            if (!policy.tenantId || !policy.homeAccountId) throw new GovernanceError("connection_unavailable");
            const snapshot: OperationSnapshot = { schemaVersion: 1, ...identity, connectionId, ...prepared,
              policyRevision: policy.revision, connectionGeneration: policy.generation,
              tenantId: policy.tenantId, homeAccountId: policy.homeAccountId,
              expiresAt: new Date((this.input.now ?? Date.now)() + 120_000).toISOString() };
            const downloadContext = this.#context({ identity, connectionId, policy, snapshot, assertCurrent: async () => {} });
            const outcome = await module.execute(snapshot, downloadContext);
            await downloadContext.assertCurrent();
            if (outcome.state !== "succeeded") return { error: outcome.result?.errorCode ?? "domain_unavailable" };
            const result = privateResult(outcome.privateResult);
            if (!result?.attachment) throw new GovernanceError("result_invalid");
            return { data: { attachment: result.attachment } };
          }
          if (tool.name.includes("-prepare-")) {
            let issueId: string | undefined;
            let assertTask: (() => Promise<void>) | undefined;
            let changeParams = params;
            if (tool.name === "mail-prepare-send" && (params.issueAttachmentIds !== undefined || params.replacesOperationIds !== undefined) && params.issueId === undefined) throw new GovernanceError("input_invalid");
            if (tool.name === "mail-prepare-send-draft" || tool.name === "mail-prepare-send" && params.issueId !== undefined) {
              authorizePolicy(policy, identity, "mail-send", "mailbox:self");
              ({ issueId, assertTask } = await this.#taskAuthority(identity, params.issueId));
            }
            if (tool.name === "mail-prepare-send" && issueId) {
              const { issueId: _issueId, issueAttachmentIds, replacesOperationIds: _replaces, ...mail } = params;
              const files = await readTaskAttachments(this.input.ctx, identity.companyId, issueId, issueAttachmentIds);
              changeParams = files.length ? { ...mail, message: appendMailAttachments(mail.message, files) } : mail;
            }
            const prepared = await module.prepare(tool.name, changeParams, context);
            if (issueId) await this.#receiptFolder(context, identity, policy);
            const approvalMinutes = issueId ? await this.input.ctx.state.get(taskMailApprovalKey(identity.companyId)) : null;
            await context.assertCurrent();
            await assertTask?.();
            const operation = await this.input.service().prepare({ identity, connectionId, ...prepared, issueId, ...(issueId ? { replacesOperationIds: replacedIds(params.replacesOperationIds) } : {}),
              ttlMs: isTaskMailApprovalMinutes(approvalMinutes) ? approvalMinutes * 60_000 : undefined,
              expectedAuthority: { revision: policy.revision, generation: policy.generation, tenantId: policy.tenantId, homeAccountId: policy.homeAccountId } });
            if (prepared.operationType === "mail-send") {
              if (issueId) return { data: operation, content: `Mail prepared in this task's Microsoft 365 section. Request ${operation.id} expires at ${operation.expiresAt}. The operator can review and send it there. The plugin checks Sent Items and resumes the task with the result.${replacementNote(operation.replaced)}` };
              const content = `Mail prepared, awaiting approval in plugin settings. Expires at ${operation.expiresAt}. ` +
                `Operator review path: Settings → Plugins → Microsoft 365 → Open account → Action approvals and account setup → Refresh requests. ` +
                `Request ${operation.id}: Review exact operation → Approve this exact operation → Execute approved operation now.`;
              return { data: operation, content };
            }
            return { data: operation };
          }
          const data = await module.read(tool.name, params, context);
          await context.assertCurrent();
          return { data };
        }, ["mail-list-messages", "mail-get-message"].includes(tool.name) ? 9_500 : 120_000)); } catch (error) {
          // Neither arbitrary domain nor provider exception text crosses the tool boundary.
          const code = error instanceof GraphError ? error.code : error instanceof GovernanceError &&
            ["input_invalid", "connection_id_required", "connection_not_found", "key_rate_limited", "permission_denied", "operation_forbidden", "operation_invalidated", "agent_unavailable", "connection_unavailable", "payload_too_large",
              "task_unavailable", "task_project_mismatch", "task_assignee_mismatch",
              "draft_attachment_conflict", "draft_save_unverified", "draft_save_in_progress", "operation_not_found"].includes(error.code) ? error.code : "domain_unavailable";
          return { error: code, ...(error instanceof GraphError && error.diagnostic ? { diagnostic: error.diagnostic } : {}) };
        }
      });
    }
  }

  dispose() { this.#closed = true; for (const controller of this.#operations) controller.abort("shutdown"); for (const entry of this.#clients.values()) entry.client.dispose(); this.#clients.clear(); this.#admissions = []; return { pendingOperations: this.#operations.size }; }
}
