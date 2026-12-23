import { createHash, randomUUID } from "node:crypto";
import type { Component, SignalEvent } from "../telemetry/types.js";
import type { ConnectionPolicy } from "./types.js";
import { ConnectionAccessError, MicrosoftAuthError, decryptCache, encryptCache, type CacheKey } from "../auth/connection-manager.js";
import { authorizePolicy, canonicalJson, draftSendIntentHash, immutableJson, MAX_RESULT_BYTES, MAX_PRIVATE_RESULT_BYTES, publicResult, privateResult, requireId, requireIdentity, requireOperationType, requireResource, validatePolicy } from "./policy.js";
import { GovernanceError, type AgentBinding, type AgentIdentity, type GovernanceStore, type Json, type KeyResolver, type OperationRecord, type FullOperationRecord, type PublicResultSummary, type PrivateOperationResult, type OperationSnapshot, type OperationType } from "./types.js";
import { DEFAULT_TASK_MAIL_APPROVAL_MINUTES, MAX_TASK_MAIL_APPROVAL_MINUTES } from "./task-mail-settings.js";

export type GovernanceExecutor = (snapshot: Readonly<OperationSnapshot>, assertCurrent: () => Promise<void>, operationId?: string) => Promise<{ state: "succeeded" | "failed" | "unknown"; result: PublicResultSummary | null; privateResult?: PrivateOperationResult | null }>;
export type GovernanceObserver = (companyId: string, event: SignalEvent) => Promise<void>;
/** Fixed codes only: never inspect or forward exception text/provider responses. */
export function governanceFailureSignal(error: unknown, component: Component): SignalEvent | null {
  if (error instanceof MicrosoftAuthError) return { kind: "fault", errorClass: "token", component };
  if (!(error instanceof GovernanceError) && !(error instanceof ConnectionAccessError)) return null;
  if (["approval_forbidden", "approver_unavailable", "authorization_unavailable", "agent_unavailable", "permission_denied", "operation_forbidden", "identity_invalid"].includes(error.code)) return { kind: "denial", errorClass: "authorization", component };
  if (error.code === "payload_too_large") return { kind: "denial", errorClass: "size", component };
  if (["key_unavailable", "snapshot_unavailable", "cache_invalid"].includes(error.code)) return { kind: "fault", errorClass: "secret", component };
  if (error.code === "storage_unavailable") return { kind: "fault", errorClass: "database", component };
  if (error.code === "token_unavailable") return { kind: "fault", errorClass: "token", component };
  return null;
}
export interface ReplacedTaskMail { operationId: string; editedByOperator: boolean }
export type PreparedOperation = PublicOperation & { replaced?: ReplacedTaskMail[] };
export type PublicOperation = Omit<OperationRecord, "envelope" | "tenantId" | "homeAccountId" | "privateResultEnvelope" | "privateResultExpiresAt" | "mailIntentHash">;
const snapshotKeys = ["schemaVersion", "companyId", "agentId", "runId", "projectId", "connectionId", "operationType", "resource", "payload", "policyRevision", "connectionGeneration", "expiresAt", "tenantId", "homeAccountId"].sort();

export class GovernanceService {
  readonly #store: GovernanceStore;
  readonly #resolveKey: KeyResolver;
  readonly #executor?: GovernanceExecutor;
  readonly #authorizeAgent: (companyId: string, agentId: string) => Promise<boolean>;
  readonly #authorizeApprover: (companyId: string, userId: string) => Promise<boolean>;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #privateResultTtlMs: number;
  readonly #metadataTtlMs: number;
  readonly #observe?: GovernanceObserver;
  readonly #taskOrder = new Map<string, Promise<void>>();
  constructor(input: { store: GovernanceStore; resolveKey: KeyResolver; executor?: GovernanceExecutor; authorizeAgent?: (companyId: string, agentId: string) => Promise<boolean>; authorizeApprover?: (companyId: string, userId: string) => Promise<boolean>; now?: () => Date; newId?: () => string; privateResultTtlMs?: number; metadataTtlMs?: number; observe?: GovernanceObserver }) {
    this.#store = input.store;
    this.#resolveKey = input.resolveKey;
    this.#executor = input.executor;
    this.#observe = input.observe;
    this.#authorizeAgent = input.authorizeAgent ?? (async () => false);
    this.#authorizeApprover = input.authorizeApprover ?? (async () => false);
    this.#now = input.now ?? (() => new Date());
    this.#newId = input.newId ?? randomUUID;
    this.#privateResultTtlMs = input.privateResultTtlMs ?? 24 * 60 * 60_000;
    this.#metadataTtlMs = input.metadataTtlMs ?? 30 * 24 * 60 * 60_000;
    if (!Number.isSafeInteger(this.#privateResultTtlMs) || this.#privateResultTtlMs < 60 * 60_000 || this.#privateResultTtlMs > 7 * 24 * 60 * 60_000 ||
        !Number.isSafeInteger(this.#metadataTtlMs) || this.#metadataTtlMs < 24 * 60 * 60_000 || this.#metadataTtlMs > 90 * 24 * 60 * 60_000) throw new GovernanceError("retention_invalid");
  }

  async getPolicy(companyId: string, connectionId: string) {
    requireId(companyId); requireId(connectionId);
    const policy = await this.#storage(() => this.#store.getPolicy(companyId, connectionId));
    if (!policy || policy.companyId !== companyId || policy.connectionId !== connectionId) throw new GovernanceError("connection_not_found");
    return immutableJson(policy);
  }

  async setPolicy(input: { companyId: string; connectionId: string; expectedRevision: number; bindings: AgentBinding[]; approverUserIds: string[]; actorId: string }) {
    requireId(input.actorId);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new GovernanceError("policy_invalid");
    const policy = await this.getPolicy(input.companyId, input.connectionId);
    validatePolicy(input.bindings, input.approverUserIds, policy.shareable);
    const safe = immutableJson(input, 256 * 1024);
    if (!await this.#storage(() => this.#store.setPolicy(safe))) throw new GovernanceError("policy_conflict");
    return this.getPolicy(input.companyId, input.connectionId);
  }

  async authorizeRead(input: { identity: AgentIdentity; connectionId: string; operationType: OperationType; resource: string }) {
    requireOperationType(input.operationType, true);
    requireIdentity(input.identity);
    await this.#currentAgent(input.identity);
    const policy = await this.getPolicy(input.identity.companyId, input.connectionId);
    authorizePolicy(policy, input.identity, input.operationType, input.resource);
    return { authorized: true as const, policyRevision: policy.revision, connectionGeneration: policy.generation };
  }

  async prepare(input: { identity: AgentIdentity; connectionId: string; operationType: OperationType; resource: string; payload: Json; ttlMs?: number; issueId?: string; replacesOperationIds?: string[];
    expectedAuthority?: Pick<ConnectionPolicy, "revision" | "generation" | "tenantId" | "homeAccountId"> }): Promise<PreparedOperation> {
    requireIdentity(input.identity); requireId(input.connectionId);
    requireOperationType(input.operationType, false); requireResource(input.resource);
    if (input.issueId !== undefined) {
      requireId(input.issueId);
      if (input.operationType !== "mail-send") throw new GovernanceError("operation_forbidden");
    } else if (input.replacesOperationIds !== undefined) throw new GovernanceError("input_invalid");
    input.replacesOperationIds?.forEach(requireId);
    const ttlMs = input.ttlMs ?? (input.issueId ? DEFAULT_TASK_MAIL_APPROVAL_MINUTES : 15) * 60_000;
    const maxTtlMs = (input.issueId ? MAX_TASK_MAIL_APPROVAL_MINUTES : 60) * 60_000;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > maxTtlMs) throw new GovernanceError("expiry_invalid");
    await this.#currentAgent(input.identity);
    const policy = await this.getPolicy(input.identity.companyId, input.connectionId);
    if (input.expectedAuthority && (policy.revision !== input.expectedAuthority.revision || policy.generation !== input.expectedAuthority.generation ||
        policy.tenantId !== input.expectedAuthority.tenantId || policy.homeAccountId !== input.expectedAuthority.homeAccountId)) throw new GovernanceError("operation_invalidated");
    authorizePolicy(policy, input.identity, input.operationType, input.resource);
    const now = this.#now();
    const snapshot: OperationSnapshot = immutableJson({
      schemaVersion: 1, companyId: input.identity.companyId, agentId: input.identity.agentId,
      runId: input.identity.runId, projectId: input.identity.projectId, connectionId: input.connectionId,
      operationType: input.operationType, resource: input.resource, payload: input.payload,
      policyRevision: policy.revision, connectionGeneration: policy.generation,
      tenantId: policy.tenantId, homeAccountId: policy.homeAccountId,
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      ...(input.issueId ? { issueId: input.issueId } : {}),
    });
    const canonical = canonicalJson(snapshot);
    const { issueId } = snapshot;
    if (!issueId) {
      const record = this.#newRecord(snapshot, canonical, now, await this.#key(snapshot.companyId));
      if (!await this.#storage(() => this.#store.insertOperation(record))) throw new GovernanceError("operation_invalidated");
      return publicOperation(record);
    }
    return this.#inTaskOrder(`${snapshot.companyId}:${issueId}`, async () => {
      const intents = taskMailIntents(snapshot);
      const key = await this.#key(snapshot.companyId);
      const outdated = await this.#outdatedTaskMail(snapshot, key, input.replacesOperationIds);
      const existing = await this.#existingTaskMail(snapshot, key, intents, outdated);
      const record = existing ? null : this.#newRecord(snapshot, canonical, now, key, intents[0]);
      const replacementId = existing?.id ?? record!.id;
      // Retire first: two versions of one mail must never be sendable at the same time.
      const replaced: ReplacedTaskMail[] = [];
      for (const old of outdated) {
        if (old.id === replacementId) continue;
        if (await this.#storage(() => this.#store.supersedeTaskMail!({ companyId: snapshot.companyId, issueId,
          operationId: old.id, agentId: snapshot.agentId, replacementId }))) {
          replaced.push({ operationId: old.id, editedByOperator: old.audit.filter(entry => entry.state === "pending").length > 1 });
        } else this.#assertNotSent(await this.#find(snapshot.companyId, old.id));
      }
      let operation = existing;
      if (record) {
        if (await this.#storage(() => this.#store.insertOperation(record))) operation = publicOperation(record);
        // Another preparation may have won the unique index race.
        else operation = await this.#existingTaskMail(snapshot, key, intents, []);
      }
      if (!operation) throw new GovernanceError("operation_invalidated");
      return replaced.length ? { ...operation, replaced } : operation;
    });
  }

  #newRecord(snapshot: Readonly<OperationSnapshot>, canonical: string, now: Date, key: CacheKey, mailIntentHash?: string): OperationRecord {
    const id = this.#newId(); requireId(id);
    let envelope;
    try { envelope = encryptCache(canonical, key, snapshot.companyId, `operation:${id}`); }
    catch { throw new GovernanceError("key_unavailable"); }
    return {
      id, companyId: snapshot.companyId, connectionId: snapshot.connectionId, agentId: snapshot.agentId,
      runId: snapshot.runId, projectId: snapshot.projectId, operationType: snapshot.operationType,
      resource: snapshot.resource, policyRevision: snapshot.policyRevision, connectionGeneration: snapshot.connectionGeneration,
      tenantId: snapshot.tenantId, homeAccountId: snapshot.homeAccountId,
      snapshotHash: hash(canonical), envelope, expiresAt: snapshot.expiresAt, createdAt: now.toISOString(),
      state: "pending", decisionUserId: null, decidedAt: null, executorNonce: null, reservedAt: null,
      completedAt: null, result: null, privateResultEnvelope: null, privateResultExpiresAt: null, metadataPurgedAt: null, metadataPurgeAfter: new Date(now.getTime()+this.#metadataTtlMs).toISOString(), audit: [{ state: "pending", actorId: snapshot.agentId, at: now.toISOString(), correlationId: id }],
      ...(snapshot.issueId ? { issueId: snapshot.issueId, mailIntentHash: mailIntentHash! } : {}),
    };
  }

  /** Runs preparations of one task one after another, so parallel calls cannot leave two versions open. */
  async #inTaskOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#taskOrder.get(key) ?? Promise.resolve()).then(work);
    const settled = run.then(() => {}, () => {});
    this.#taskOrder.set(key, settled);
    try { return await run; }
    finally { if (this.#taskOrder.get(key) === settled) this.#taskOrder.delete(key); }
  }

  /** Finds open requests the new mail replaces: the named ones, or by default those on the same draft or to a shared recipient. */
  async #outdatedTaskMail(snapshot: Readonly<OperationSnapshot>, key: CacheKey, named?: string[]): Promise<OperationRecord[]> {
    if (!this.#store.pendingTaskMail || !this.#store.supersedeTaskMail) throw new GovernanceError("storage_unavailable");
    const pending = await this.#storage(() => this.#store.pendingTaskMail!(snapshot.companyId, snapshot.issueId!, snapshot.connectionId));
    if (named) {
      for (const id of named.filter(id => !pending.some(record => record.id === id))) {
        const record = await this.#find(snapshot.companyId, id);
        if (record.issueId !== snapshot.issueId || record.connectionId !== snapshot.connectionId) throw new GovernanceError("operation_not_found");
        this.#assertNotSent(record);
      }
      return pending.filter(record => named.includes(record.id));
    }
    const draft = existingDraftId(snapshot);
    const recipients = mainRecipients(snapshot);
    const outdated: OperationRecord[] = [];
    for (const record of pending) {
      let previous;
      try { previous = await this.#snapshot(record as FullOperationRecord, key); }
      catch (error) {
        // An unreadable snapshot can never be sent, so it needs no replacement.
        if (error instanceof GovernanceError && ["snapshot_unavailable", "snapshot_mismatch"].includes(error.code)) continue;
        throw error;
      }
      if ((draft && existingDraftId(previous) === draft) || mainRecipients(previous).some(address => recipients.includes(address))) outdated.push(record);
    }
    return outdated;
  }

  #assertNotSent(record: OperationRecord) {
    if (!["rejected", "expired", "invalidated", "failed"].includes(publicOperation(record, this.#now().getTime()).state)) {
      throw new GovernanceError("operation_invalidated");
    }
  }

  async #existingTaskMail(snapshot: Readonly<OperationSnapshot>, key: CacheKey, intents: string[], outdated: OperationRecord[]): Promise<PublicOperation | null> {
    if (!this.#store.taskMailMatches) throw new GovernanceError("storage_unavailable");
    const matches = await this.#storage(() => this.#store.taskMailMatches!(snapshot.companyId, snapshot.issueId!, intents, true));
    if (!matches.length) return null;
    if (matches.length !== 1) throw new GovernanceError("operation_invalidated");
    const record = await this.#find(snapshot.companyId, matches[0]!);
    if (record.state !== "pending" || record.agentId !== snapshot.agentId || record.projectId !== snapshot.projectId ||
        record.connectionId !== snapshot.connectionId || record.issueId !== snapshot.issueId ||
        record.connectionGeneration !== snapshot.connectionGeneration || record.policyRevision !== snapshot.policyRevision ||
        record.tenantId !== snapshot.tenantId || record.homeAccountId !== snapshot.homeAccountId ||
        Date.parse(record.expiresAt) <= this.#now().getTime()) throw new GovernanceError("operation_invalidated");
    const previous = await this.#snapshot(record, key);
    if (taskMailIntents(previous)[0] !== intents[0]) throw new GovernanceError("operation_invalidated");
    if (existingDraftId(snapshot) && canonicalJson(previous.payload) !== canonicalJson(snapshot.payload)) {
      // The Outlook draft changed since the last request. The new version replaces it.
      if (outdated.some(old => old.id === record.id)) return null;
      throw new GovernanceError("operation_invalidated");
    }
    return publicOperation(record);
  }

  async #uniqueTaskIntent(snapshot: Readonly<OperationSnapshot>, operationId: string) {
    const intents = taskMailIntents(snapshot);
    if (!this.#store.taskMailMatches) throw new GovernanceError("storage_unavailable");
    const matches = await this.#storage(() => this.#store.taskMailMatches!(snapshot.companyId, snapshot.issueId!, intents, false));
    if (matches.some(id => id !== operationId)) throw new GovernanceError("operation_invalidated");
    return intents[0]!;
  }

  async preview(input: { companyId: string; operationId: string; userId: string; issueId?: string }) {
    requireId(input.userId);
    const record = await this.#find(input.companyId, input.operationId);
    if (record.issueId !== input.issueId) throw new GovernanceError("operation_not_found");
    await this.#currentPolicy(record, input.userId);
    const snapshot = await this.#snapshot(record);
    return { operation: publicOperation(record), snapshot, snapshotHash: record.snapshotHash };
  }

  async editPendingTaskMail(input: { companyId: string; operationId: string; issueId: string; userId: string; snapshotHash: string },
    edit: (snapshot: Readonly<OperationSnapshot>) => Promise<Json>) {
    requireId(input.userId); requireId(input.issueId);
    const record = await this.#find(input.companyId, input.operationId);
    if (record.issueId !== input.issueId || record.operationType !== "mail-send") throw new GovernanceError("operation_not_found");
    if (record.state !== "pending") throw new GovernanceError("operation_state_invalid");
    if (record.snapshotHash !== input.snapshotHash) throw new GovernanceError("snapshot_mismatch");
    await this.#currentPolicy(record, input.userId);
    const previous = await this.#snapshot(record);
    if (existingDraftId(previous)) throw new GovernanceError("operation_forbidden");
    const payload = await edit(previous);
    const snapshot = immutableJson({ ...previous, payload });
    const mailIntentHash = await this.#uniqueTaskIntent(snapshot, record.id);
    const canonical = canonicalJson(snapshot);
    const key = await this.#key(input.companyId);
    let envelope;
    try { envelope = encryptCache(canonical, key, input.companyId, `operation:${record.id}`); }
    catch { throw new GovernanceError("key_unavailable"); }
    await this.#currentPolicy(record, input.userId);
    if (!await this.#storage(() => this.#store.replacePendingTaskMail?.({ ...input, expectedHash: input.snapshotHash,
      snapshotHash: hash(canonical), envelope, mailIntentHash, correlationId: this.#newId() }) ?? Promise.resolve(false))) {
      throw new GovernanceError("operation_invalidated");
    }
    return this.preview(input);
  }

  async decide(input: { companyId: string; operationId: string; userId: string; snapshotHash: string; approve: boolean; issueId?: string }): Promise<PublicOperation> {
    requireId(input.userId);
    if (typeof input.approve !== "boolean") throw new GovernanceError("decision_invalid");
    const record = await this.#find(input.companyId, input.operationId);
    if (record.issueId !== input.issueId || (record.issueId && input.approve)) throw new GovernanceError("operation_not_found");
    if (record.state !== "pending") throw new GovernanceError("operation_state_invalid");
    await this.#currentPolicy(record, input.userId);
    await this.#snapshot(record);
    if (record.snapshotHash !== input.snapshotHash) throw new GovernanceError("snapshot_mismatch");
    if (!await this.#storage(() => this.#store.decide({ ...input, correlationId: this.#newId() }))) throw new GovernanceError("operation_invalidated");
    if (input.approve) await this.#emit(record.companyId, { kind: "operation", operationType: record.operationType, outcome: "approved", durationMs: this.#elapsed(record.createdAt) });
    return publicOperation(await this.#find(input.companyId, input.operationId));
  }

  async execute(input: { companyId: string; operationId: string; userId?: string; taskApproval?: { issueId: string; userId: string; snapshotHash: string; assertIssue: (agentId: string, projectId: string | null) => Promise<void> } }): Promise<PublicOperation> {
    if (!this.#executor) throw new GovernanceError("executor_unavailable");
    const { taskApproval, userId, ...operation } = input;
    const record = await this.#find(input.companyId, input.operationId);
    if (record.issueId !== taskApproval?.issueId) throw new GovernanceError("operation_not_found");
    if (taskApproval && taskApproval.snapshotHash !== record.snapshotHash) throw new GovernanceError("snapshot_mismatch");
    const approver = taskApproval?.userId ?? record.decisionUserId;
    if (record.state !== (taskApproval ? "pending" : "approved") || !approver) throw new GovernanceError("operation_state_invalid");
    if (record.operationType === "mail-send" && !taskApproval && userId !== approver) throw new GovernanceError("approval_forbidden");
    await this.#currentPolicy(record, approver);
    if (taskApproval) {
      await this.#uniqueTaskIntent(await this.#snapshot(record), record.id);
      await taskApproval.assertIssue(record.agentId, record.projectId);
    }
    const executorNonce = this.#newId(); requireId(executorNonce);
    if (!await this.#storage(() => this.#store.reserve({ ...operation, snapshotHash: record.snapshotHash, executorNonce, correlationId: this.#newId(),
      ...(taskApproval ? { taskApproval: { issueId: taskApproval.issueId, userId: taskApproval.userId } } : {}) }))) throw new GovernanceError("operation_invalidated");
    const startedAt = this.#now().toISOString();
    await this.#emit(record.companyId, { kind: "operation", operationType: record.operationType, outcome: "executing", durationMs: this.#elapsed(record.createdAt), ...(record.decidedAt ? { approvalDelayMs: this.#elapsed(record.decidedAt) } : {}) });
    let state: "succeeded" | "failed" | "unknown" = "unknown";
    let result: PublicResultSummary | null = null;
    let privateResultEnvelope: OperationRecord["privateResultEnvelope"] = null;
    let privateResultExpiresAt: string | null = null;
    let snapshot: Readonly<OperationSnapshot>;
    try {
      const reserved = await this.#find(input.companyId, input.operationId);
      if (reserved.state !== "executing" || reserved.executorNonce !== executorNonce || reserved.snapshotHash !== record.snapshotHash || !reserved.decisionUserId) throw new GovernanceError("operation_invalidated");
      await this.#currentPolicy(reserved, reserved.decisionUserId);
      snapshot = await this.#snapshot(reserved);
      // Key resolution may await an external backend; recheck all live authority immediately before dispatch.
      await this.#currentPolicy(reserved, reserved.decisionUserId);
    } catch (error) {
      // No external call happened. Persist a definite failure; a failed write remains recoverable.
      if (!await this.#storage(() => this.#store.finish({ ...operation, executorNonce, state: "failed", result: null, correlationId: this.#newId() }))) throw new GovernanceError("operation_invalidated");
      await this.#failure(record.companyId, error);
      await this.#emit(record.companyId, { kind: "operation", operationType: record.operationType, outcome: "failed", durationMs: this.#elapsed(startedAt) });
      return publicOperation(await this.#find(input.companyId, input.operationId));
    }
    try {
      const assertCurrent = async () => {
        const live = await this.#find(input.companyId, input.operationId);
        if (live.state !== "executing" || live.executorNonce !== executorNonce || live.snapshotHash !== record.snapshotHash || !live.decisionUserId) throw new GovernanceError("operation_invalidated");
        await this.#currentPolicy(live, live.decisionUserId);
        await taskApproval?.assertIssue(record.agentId, record.projectId);
      };
      const outcome = await this.#executor(snapshot, assertCurrent, record.id);
      if (!["succeeded", "failed", "unknown"].includes(outcome.state)) throw new Error("invalid outcome");
      result = publicResult(outcome.result, outcome.state);
      const privateData = privateResult(outcome.privateResult);
      if (privateData?.attachment && record.operationType !== "mail-download-attachment") throw new GovernanceError("result_invalid");
      if (privateData) {
        const key = await this.#key(record.companyId);
        privateResultEnvelope = encryptCache(canonicalJson(privateData,MAX_PRIVATE_RESULT_BYTES),key,record.companyId,`result:${record.id}`);
        const metadataLifetime = Date.parse(record.metadataPurgeAfter) - Date.parse(record.createdAt);
        privateResultExpiresAt = new Date(this.#now().getTime() + Math.min(this.#privateResultTtlMs, metadataLifetime)).toISOString();
      }
      state = outcome.state;
    } catch (error) {
      // An exception cannot establish whether the external side effect happened.
      state = "unknown"; result = null; privateResultEnvelope = null; privateResultExpiresAt = null;
      await this.#failure(record.companyId, error);
    }
    if (!await this.#storage(() => this.#store.finish({ ...operation, executorNonce, state, result, privateResultEnvelope, privateResultExpiresAt, correlationId: this.#newId() }))) throw new GovernanceError("operation_invalidated");
    await this.#emit(record.companyId, { kind: "operation", operationType: record.operationType, outcome: state, durationMs: this.#elapsed(startedAt) });
    return publicOperation(await this.#find(input.companyId, input.operationId));
  }

  async status(input: { identity: AgentIdentity; operationId: string }): Promise<PublicOperation> {
    requireIdentity(input.identity);
    const record = await this.#find(input.identity.companyId, input.operationId);
    if (record.agentId !== input.identity.agentId || record.projectId !== input.identity.projectId) throw new GovernanceError("operation_not_found");
    await this.#currentAgent(input.identity);
    const policy = await this.getPolicy(record.companyId, record.connectionId);
    authorizePolicy(policy, input.identity, record.operationType, record.resource);
    if (record.issueId && record.state === "pending" && Date.parse(record.expiresAt) > this.#now().getTime() && (policy.generation !== record.connectionGeneration ||
        policy.revision !== record.policyRevision || policy.tenantId !== record.tenantId || policy.homeAccountId !== record.homeAccountId)) {
      return publicOperation({ ...record, state: "invalidated" });
    }
    return publicOperation(record, this.#now().getTime());
  }

  async getResult(input: { identity: AgentIdentity; operationId: string }) {
    requireIdentity(input.identity);
    const record = await this.#find(input.identity.companyId,input.operationId);
    if (record.agentId!==input.identity.agentId || record.projectId!==input.identity.projectId) throw new GovernanceError("operation_not_found");
    const check = async (current: FullOperationRecord) => {
      if (current.agentId !== input.identity.agentId || current.projectId !== input.identity.projectId) throw new GovernanceError("operation_not_found");
      await this.#currentAgent(input.identity);
      const policy = await this.getPolicy(current.companyId,current.connectionId);
      authorizePolicy(policy,input.identity,current.operationType,current.resource);
      if (policy.generation!==current.connectionGeneration || policy.tenantId!==current.tenantId || policy.homeAccountId!==current.homeAccountId) throw new GovernanceError("operation_invalidated");
      if (!current.privateResultEnvelope || !current.privateResultExpiresAt ||
          Date.parse(current.privateResultExpiresAt)<=this.#now().getTime() || Date.parse(current.metadataPurgeAfter)<=this.#now().getTime()) throw new GovernanceError("result_unavailable");
    };
    await check(record);
    let data: PrivateOperationResult | null;
    try { data = privateResult(JSON.parse(decryptCache(record.privateResultEnvelope!,await this.#key(record.companyId),record.companyId,`result:${record.id}`))); }
    catch { throw new GovernanceError("result_unavailable"); }
    // Retention may redact the operation while key resolution awaits. Never authorize
    // release using the earlier record alone, even if its cached expiry is still future.
    const current = await this.#find(input.identity.companyId,input.operationId);
    await check(current);
    if (current.snapshotHash !== record.snapshotHash || current.privateResultExpiresAt !== record.privateResultExpiresAt ||
        canonicalJson(current.privateResultEnvelope,2 * MAX_PRIVATE_RESULT_BYTES) !== canonicalJson(record.privateResultEnvelope,2 * MAX_PRIVATE_RESULT_BYTES)) throw new GovernanceError("result_unavailable");
    return { operationId: current.id,result: publicResult(current.result),privateResult: data };
  }

  async invalidate(input: { companyId: string; operationId: string; userId: string; issueId?: string; snapshotHash?: string }) {
    requireId(input.userId);
    let permitted: boolean;
    try { permitted = await this.#authorizeApprover(input.companyId,input.userId); }
    catch { throw new GovernanceError("authorization_unavailable"); }
    if (!permitted) throw new GovernanceError("approval_forbidden");
    const record = await this.#find(input.companyId,input.operationId);
    if (record.issueId !== input.issueId || (record.issueId && record.snapshotHash !== input.snapshotHash)) throw new GovernanceError("operation_invalidated");
    if (!await this.#storage(()=>this.#store.invalidate({ ...input,correlationId: this.#newId() }))) throw new GovernanceError("operation_state_invalid");
    return publicOperation(await this.#find(input.companyId,input.operationId));
  }

  async list(input: { companyId: string; limit?: number }): Promise<PublicOperation[]> {
    requireId(input.companyId);
    const limit = input.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new GovernanceError("limit_invalid");
    const rows = await this.#storage(() => this.#store.listOperations(input.companyId, limit));
    if (rows.length > limit || rows.some((row) => row.companyId !== input.companyId)) throw new GovernanceError("storage_unavailable");
    const now = this.#now().getTime();
    return rows.map((row) => publicOperation(row, now));
  }

  async recover(companyId: string, olderThan: string): Promise<number> {
    requireId(companyId);
    const cutoff = Date.parse(olderThan);
    if (!Number.isFinite(cutoff) || cutoff > this.#now().getTime()) throw new GovernanceError("expiry_invalid");
    return this.#storage(() => this.#store.recoverUncertain(companyId, new Date(cutoff).toISOString()));
  }

  async purge(companyId: string): Promise<number> {
    requireId(companyId);
    return this.#storage(() => this.#store.purgeExpired(companyId));
  }

  async #find(companyId: string, operationId: string): Promise<FullOperationRecord> {
    requireId(companyId); requireId(operationId);
    const record = await this.#storage(() => this.#store.findOperation(companyId, operationId));
    if (!record || record.companyId !== companyId || record.id !== operationId) throw new GovernanceError("operation_not_found");
    if (record.metadataPurgedAt!==null || [record.connectionId,record.agentId,record.runId,record.resource,record.policyRevision,record.connectionGeneration,record.tenantId,record.homeAccountId].some((value)=>value===null)) throw new GovernanceError("operation_not_found");
    return record as FullOperationRecord;
  }

  async #currentPolicy(record: FullOperationRecord, approver: string) {
    if (approver === record.agentId) throw new GovernanceError("approval_forbidden");
    await this.#currentAgent(record);
    const policy = await this.getPolicy(record.companyId, record.connectionId);
    authorizePolicy(policy, record, record.operationType, record.resource);
    if (policy.revision !== record.policyRevision || policy.generation !== record.connectionGeneration ||
        policy.tenantId !== record.tenantId || policy.homeAccountId !== record.homeAccountId) throw new GovernanceError("operation_invalidated");
    const permitted = record.operationType === "mail-send"
      ? !!policy.ownerUserId && (policy.ownerUserId === approver || policy.mailDelegateUserIds?.includes(approver))
      : policy.approverUserIds.includes(approver);
    if (!permitted) throw new GovernanceError("approval_forbidden");
    let authorized: boolean;
    try { authorized = await this.#authorizeApprover(record.companyId, approver); }
    catch { throw new GovernanceError("authorization_unavailable"); }
    if (authorized !== true) throw new GovernanceError("approval_forbidden");
    if (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= this.#now().getTime()) throw new GovernanceError("operation_expired");
    return policy;
  }

  async #snapshot(record: FullOperationRecord, knownKey?: CacheKey): Promise<Readonly<OperationSnapshot>> {
    if (!record.envelope) throw new GovernanceError("snapshot_unavailable");
    const key = knownKey ?? await this.#key(record.companyId);
    let text: string;
    try { text = decryptCache(record.envelope, key, record.companyId, `operation:${record.id}`); }
    catch { throw new GovernanceError("snapshot_unavailable"); }
    try {
      const snapshot = immutableJson(JSON.parse(text)) as OperationSnapshot;
      const canonical = canonicalJson(snapshot);
      if (text !== canonical || hash(canonical) !== record.snapshotHash || snapshot.schemaVersion !== 1 ||
          JSON.stringify(Object.keys(snapshot).sort()) !== JSON.stringify(record.issueId ? [...snapshotKeys, "issueId"].sort() : snapshotKeys) || snapshot.issueId !== record.issueId) throw new Error("mismatch");
      requireIdentity(snapshot); requireId(snapshot.connectionId); requireOperationType(snapshot.operationType, false); requireResource(snapshot.resource);
      for (const field of ["companyId", "connectionId", "agentId", "runId", "projectId", "operationType", "resource", "policyRevision", "connectionGeneration", "expiresAt", "tenantId", "homeAccountId"] as const) {
        if (snapshot[field] !== record[field]) throw new Error("mismatch");
      }
      return snapshot;
    } catch { throw new GovernanceError("snapshot_mismatch"); }
  }

  async #currentAgent(identity: AgentIdentity): Promise<void> {
    requireIdentity(identity);
    let authorized: boolean;
    try { authorized = await this.#authorizeAgent(identity.companyId, identity.agentId); }
    catch { throw new GovernanceError("authorization_unavailable"); }
    if (authorized !== true) throw new GovernanceError("agent_unavailable");
  }

  async #key(companyId: string) {
    try { return await this.#resolveKey(companyId); }
    catch (error) {
      if (error instanceof ConnectionAccessError && error.code === "key_rate_limited") throw new GovernanceError(error.code);
      throw new GovernanceError("key_unavailable");
    }
  }

  async #storage<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch { throw new GovernanceError("storage_unavailable"); }
  }
  #elapsed(since: string): number { return Math.max(0, this.#now().getTime() - Date.parse(since)); }
  async #failure(companyId: string, error: unknown) {
    const event = governanceFailureSignal(error, "executor");
    if (event) await this.#emit(companyId, event);
  }
  async #emit(companyId: string, event: SignalEvent) {
    // Business state is authoritative. Adapter failure must never turn a committed
    // transition into a retryable error or change a known execution result.
    try { await this.#observe?.(companyId, event); } catch { /* host wrapper reports telemetry_unavailable */ }
  }
}

function hash(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function existingDraftId(snapshot: Readonly<OperationSnapshot>): string | undefined {
  const { payload } = snapshot;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.version !== 2) return undefined;
  const { source } = payload;
  if (!source || typeof source !== "object" || Array.isArray(source) || typeof source.id !== "string") {
    throw new GovernanceError("payload_invalid");
  }
  return source.id;
}
/** The To recipients, or the first filled list when a mail has none. */
function mainRecipients(snapshot: Readonly<OperationSnapshot>): string[] {
  const { message } = snapshot.payload as { message: Record<string, Array<string | { emailAddress: { address: string } }> | undefined> };
  const list = [message.toRecipients, message.ccRecipients, message.bccRecipients].find(entries => entries?.length) ?? [];
  return list.map(entry => (typeof entry === "string" ? entry : entry.emailAddress.address).trim().toLowerCase());
}
function taskMailIntents(snapshot: Readonly<OperationSnapshot>): string[] {
  const draftId = existingDraftId(snapshot);
  if (draftId) return [draftSendIntentHash(snapshot.connectionId, draftId)];
  const { connectionId, payload } = snapshot;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !payload.message ||
      typeof payload.message !== "object" || Array.isArray(payload.message)) throw new GovernanceError("payload_invalid");
  // The first hash is canonical. Older records used every combination of absent and empty optional lists.
  const message = { ...payload.message };
  const optional = ["ccRecipients", "bccRecipients", "attachments"].filter(key =>
    message[key] === undefined || (Array.isArray(message[key]) && message[key].length === 0));
  for (const key of optional) delete message[key];
  return Array.from({ length: 1 << optional.length }, (_, mask) => {
    const variant = { ...message };
    optional.forEach((key, index) => { if (mask & (1 << index)) variant[key] = []; });
    return hash(canonicalJson({ connectionId, payload: { ...payload, message: variant } }));
  });
}
function publicOperation(record: OperationRecord, now?: number): PublicOperation {
  const { envelope: _envelope, tenantId: _tenantId, homeAccountId: _homeAccountId, privateResultEnvelope: _private, privateResultExpiresAt: _privateExpiry, mailIntentHash: _intent, ...metadata } = record;
  // The retention job may not have run when a reader checks the deadline.
  if (now !== undefined && (record.state === "pending" || record.state === "approved") && Date.parse(record.expiresAt) <= now) {
    metadata.state = "expired";
  }
  metadata.result = publicResult(metadata.result);
  return immutableJson(metadata, MAX_RESULT_BYTES + 256 * 1024);
}
