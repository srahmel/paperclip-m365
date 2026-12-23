import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GovernanceService, governanceFailureSignal, type GovernanceExecutor, type GovernanceObserver } from "../src/governance/governance-service.js";
import { GovernanceError } from "../src/governance/types.js";
import { ConnectionAccessError, MicrosoftAuthError } from "../src/auth/connection-manager.js";
import { canonicalJson, validatePolicy, MAX_SNAPSHOT_BYTES } from "../src/governance/policy.js";
import type { AgentIdentity, ConnectionPolicy, GovernanceStore, Json, OperationRecord } from "../src/governance/types.js";

const identity: AgentIdentity = { companyId: "company-a", agentId: "agent-a", runId: "run-a", projectId: "project-a" };
const key = { value: Buffer.alloc(32, 3).toString("base64"), version: "v1" };
const request = { identity, connectionId: "connection-a", operationType: "mail-send" as const, resource: "mailbox-a", payload: { subject: "Synthetic message", recipients: ["synthetic@example.test"] } };

function fixture(executor?: GovernanceExecutor, observe?: GovernanceObserver, retention: Pick<ConstructorParameters<typeof GovernanceService>[0], "privateResultTtlMs" | "metadataTtlMs"> = {}) {
  let now = new Date("2026-11-19T12:00:00Z");
  let nextId = 0;
  let auditFails = false;
  const policy: ConnectionPolicy = {
    companyId: identity.companyId, connectionId: request.connectionId, revision: 1, generation: 1,
    status: "connected", shareable: false, tenantId: "tenant-a", homeAccountId: "account-a.tenant-a",
    bindings: [{ agentId: identity.agentId, rules: [{ operationType: "mail-send", resources: ["mailbox-a"] }, { operationType: "mail-get-message", resources: ["mailbox-a"] }] }],
    approverUserIds: ["user-a"],
    ownerUserId: "user-a", mailDelegateUserIds: [],
  };
  const operations = new Map<string, OperationRecord>();
  const live = (record: OperationRecord | undefined) => !!record && record.companyId === policy.companyId && record.connectionId === policy.connectionId &&
    record.policyRevision === policy.revision && record.connectionGeneration === policy.generation && policy.status === "connected" &&
    record.tenantId === policy.tenantId && record.homeAccountId === policy.homeAccountId &&
    Date.parse(record.expiresAt) > now.getTime() && policy.bindings.some((binding) => binding.agentId === record.agentId && binding.rules.some((rule) => rule.operationType === record.operationType && (rule.resources.includes(record.resource!) || rule.resources.includes("*"))));
  const audit = () => { if (auditFails) throw new Error("private database audit failure"); };
  const canApprove = (record: OperationRecord, userId: string) => record.operationType === "mail-send"
    ? !!policy.ownerUserId && (policy.ownerUserId === userId || policy.mailDelegateUserIds?.includes(userId))
    : policy.approverUserIds.includes(userId);
  const store: GovernanceStore = {
    async getPolicy(company, connection) { return company === policy.companyId && connection === policy.connectionId ? structuredClone(policy) : null; },
    async setPolicy(input) {
      if (input.companyId !== policy.companyId || input.connectionId !== policy.connectionId || input.expectedRevision !== policy.revision) return false;
      audit(); policy.bindings = structuredClone(input.bindings); policy.approverUserIds = [...input.approverUserIds]; policy.revision++; return true;
    },
    async insertOperation(record) { if (!live(record) || operations.has(record.id)) return false; audit(); operations.set(record.id, structuredClone(record)); return true; },
    async taskMailMatches(company, issue, hashes) {
      return [...operations.values()].filter(row => row.companyId === company && row.issueId === issue &&
        row.mailIntentHash && hashes.includes(row.mailIntentHash) && live(row) && !["rejected", "expired", "invalidated", "failed"].includes(row.state)).map(row => row.id);
    },
    pendingTaskMail: async (company, issue, connection) => [...operations.values()].filter(row => row.companyId === company && row.issueId === issue &&
      row.connectionId === connection && row.state === "pending" && Date.parse(row.expiresAt) > now.getTime()).map(row => structuredClone(row)),
    supersedeTaskMail: async input => {
      const record = operations.get(input.operationId);
      if (!record || record.companyId !== input.companyId || record.issueId !== input.issueId || record.state !== "pending") return false;
      record.state = "invalidated"; record.envelope = null;
      record.audit.push({ state: "invalidated", reason: "superseded", actorId: input.agentId, at: now.toISOString(), correlationId: input.replacementId });
      return true;
    },
    async findOperation(company, id) { const record = operations.get(id); return record?.companyId === company ? structuredClone(record) : null; },
    async listOperations(company, limit) { return [...operations.values()].filter((record) => record.companyId === company).slice(0, limit).map((record) => structuredClone(record)); },
    async decide(input) {
      const record = operations.get(input.operationId);
      if (!live(record) || record!.companyId !== input.companyId || record!.state !== "pending" || record!.snapshotHash !== input.snapshotHash || !canApprove(record!, input.userId)) return false;
      audit(); record!.state = input.approve ? "approved" : "rejected"; record!.decisionUserId = input.userId; record!.decidedAt = now.toISOString();
      record!.audit.push({ state: record!.state, actorId: input.userId, at: now.toISOString(), correlationId: input.correlationId }); return true;
    },
    async reserve(input) {
      const record = operations.get(input.operationId);
      if (input.taskApproval) {
        if (!live(record) || record!.companyId !== input.companyId || record!.state !== "pending" || record!.snapshotHash !== input.snapshotHash ||
            record!.issueId !== input.taskApproval.issueId || record!.operationType !== "mail-send" || !canApprove(record!, input.taskApproval.userId)) return false;
        audit(); record!.state = "executing"; record!.decisionUserId = input.taskApproval.userId; record!.decidedAt = now.toISOString();
        record!.executorNonce = input.executorNonce; record!.reservedAt = now.toISOString();
        record!.audit.push({ state: "approved", actorId: input.taskApproval.userId, at: now.toISOString(), correlationId: input.correlationId },
          { state: "executing", actorId: "executor", at: now.toISOString(), correlationId: input.correlationId }); return true;
      }
      if (!live(record) || record!.companyId !== input.companyId || record!.state !== "approved" || record!.snapshotHash !== input.snapshotHash || !canApprove(record!, record!.decisionUserId!)) return false;
      audit(); record!.state = "executing"; record!.executorNonce = input.executorNonce; record!.reservedAt = now.toISOString();
      record!.audit.push({ state: "executing", actorId: "executor", at: now.toISOString(), correlationId: input.correlationId }); return true;
    },
    async finish(input) {
      const record = operations.get(input.operationId);
      if (!record || record.companyId !== input.companyId || record.state !== "executing" || record.executorNonce !== input.executorNonce) return false;
      audit(); record.state = input.state; record.result = input.result; record.privateResultEnvelope=input.privateResultEnvelope ?? null; record.privateResultExpiresAt=input.privateResultExpiresAt ?? null; record.completedAt = now.toISOString();
      record.audit.push({ state: input.state, actorId: "executor", at: now.toISOString(), correlationId: input.correlationId }); return true;
    },
    async invalidate(input) {
      const record=operations.get(input.operationId);
      if (!record || record.companyId!==input.companyId || !["pending","approved"].includes(record.state)) return false;
      audit();record.state="invalidated";record.envelope=null;record.decisionUserId=input.userId;record.decidedAt=now.toISOString();
      record.audit.push({state:"invalidated",actorId:input.userId,at:now.toISOString(),correlationId:input.correlationId});return true;
    },
    async recoverUncertain(company, olderThan) { let count = 0; for (const record of operations.values()) if (record.companyId === company && record.state === "executing" && record.reservedAt! < olderThan) { audit(); record.state = "unknown"; count++; } return count; },
    async purgeExpired(company) {
      let count=0;
      for (const record of operations.values()) if (record.companyId===company && record.state!=="executing") {
        let changed=false;
        if (record.envelope && Date.parse(record.expiresAt)<=now.getTime()) {record.envelope=null;if(record.state==="pending")record.state="expired";changed=true;}
        if(record.privateResultExpiresAt && Date.parse(record.privateResultExpiresAt)<=now.getTime()){record.privateResultEnvelope=null;record.privateResultExpiresAt=null;changed=true;}
        if(!record.metadataPurgedAt && Date.parse(record.metadataPurgeAfter)<=now.getTime()){
          for(const field of ["connectionId","agentId","runId","projectId","tenantId","homeAccountId","resource","policyRevision","connectionGeneration","decisionUserId"] as const)record[field]=null;
          record.envelope=null;record.privateResultEnvelope=null;record.privateResultExpiresAt=null;record.result=null;record.audit=[];record.metadataPurgedAt=now.toISOString();changed=true;
        }
        if(changed)count++;
      }
      return count;
    },
  };
  const resolveKey = vi.fn(async (_companyId: string) => key);
  const authorizeAgent = vi.fn(async (_company: string, _agent: string) => true);
  const authorizeApprover = vi.fn(async (_company: string, _user: string) => true);
  const service = new GovernanceService({ store, resolveKey, executor, authorizeAgent, authorizeApprover, observe, now: () => now, newId: () => `id-${++nextId}`, ...retention });
  const approve = async (id: string, snapshotHash: string) => service.decide({ companyId: identity.companyId, operationId: id, userId: "user-a", snapshotHash, approve: true });
  const execute = service.execute.bind(service);
  service.execute = input => execute({ userId: "user-a", ...input });
  return { service, store, operations, policy, resolveKey, authorizeAgent, authorizeApprover, approve, setNow: (value: string) => { now = new Date(value); }, failAudit: () => { auditFails = true; } };
}

it("does not treat a general approver as a sender for someone else's mailbox", async () => {
  const executor = vi.fn<GovernanceExecutor>();
  const f = fixture(executor);
  Object.assign(f.policy, { ownerUserId: "user-b", mailDelegateUserIds: [] });
  const operation = await f.service.prepare(request);
  await expect(f.approve(operation.id, operation.snapshotHash)).rejects.toMatchObject({ code: "approval_forbidden" });
  expect(executor).not.toHaveBeenCalled();
});

it("allows an explicit delegate but rejects execution by a different user", async () => {
  const executor = vi.fn<GovernanceExecutor>().mockResolvedValue({ state: "succeeded", result: null });
  const f = fixture(executor);
  Object.assign(f.policy, { ownerUserId: "user-b", mailDelegateUserIds: ["user-a"] });
  const operation = await f.service.prepare(request);
  await f.approve(operation.id, operation.snapshotHash);
  await expect(f.service.execute({ companyId: identity.companyId, operationId: operation.id, userId: "user-b" })).rejects.toMatchObject({ code: "approval_forbidden" });
  await expect(f.service.execute({ companyId: identity.companyId, operationId: operation.id, userId: "user-a" })).resolves.toMatchObject({ state: "succeeded" });
  expect(executor).toHaveBeenCalledOnce();
});

it("blocks a legacy mailbox without an owner and a revoked delegate on an approved send", async () => {
  const executor = vi.fn<GovernanceExecutor>();
  const f = fixture(executor);
  Object.assign(f.policy, { ownerUserId: null, mailDelegateUserIds: ["user-a"] });
  const operation = await f.service.prepare(request);
  await expect(f.approve(operation.id, operation.snapshotHash)).rejects.toMatchObject({ code: "approval_forbidden" });
  f.policy.ownerUserId = "user-b";
  await f.approve(operation.id, operation.snapshotHash);
  f.policy.mailDelegateUserIds = [];
  await expect(f.service.execute({ companyId: identity.companyId, operationId: operation.id })).rejects.toMatchObject({ code: "approval_forbidden" });
  expect(executor).not.toHaveBeenCalled();
});

it("keeps throttled preparation distinct from key loss and creates no partial approval", async () => {
  const f = fixture();
  f.resolveKey.mockRejectedValueOnce(new ConnectionAccessError("key_rate_limited"));
  await expect(f.service.prepare(request)).rejects.toMatchObject({ code: "key_rate_limited" });
  expect(f.operations.size).toBe(0);
  await expect(f.service.prepare(request)).resolves.toMatchObject({ state: "pending" });
  expect(f.operations.size).toBe(1);
});

describe("governance canonical JSON", () => {
  it("rejects malformed nested policy records without leaking property-access errors", () => {
    for (const bindings of [[null], [{ agentId: "agent-a", rules: [null] }], [{ agentId: "agent-a", rules: [], extra: "ignored-authority" }]]) {
      expect(() => validatePolicy(bindings as never, ["user-a"], true)).toThrow("policy_invalid");
    }
  });
  it("is stable and rejects non-JSON values, accessors, prototypes, cycles and oversized snapshots", () => {
    expect(canonicalJson({ z: [1, true], a: "value" })).toBe('{"a":"value","z":[1,true]}');
    const getter = vi.fn(() => "private");
    const accessor = Object.defineProperty({}, "a", { enumerable: true, get: getter });
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const input of [NaN, Infinity, -0, Number.MAX_SAFE_INTEGER + 1, undefined, 1n, () => undefined, new Date(), Object.create({ a: 1 }), accessor, cycle, [undefined], new Array(1), JSON.parse('{"__proto__":{}}'), { constructor: "unsafe" }, { value: Symbol("unsafe") }]) {
      expect(() => canonicalJson(input)).toThrow("payload_invalid");
    }
    expect(getter).not.toHaveBeenCalled();
    expect(() => canonicalJson("x".repeat(MAX_SNAPSHOT_BYTES))).toThrow("payload_too_large");
  });
});

describe("GovernanceService", () => {
  it.each(["revision", "generation", "tenantId", "homeAccountId"] as const)("rejects a changed %s between domain preparation and snapshot persistence", async field => {
    const f = fixture();
    const expectedAuthority = { revision: f.policy.revision, generation: f.policy.generation, tenantId: f.policy.tenantId, homeAccountId: f.policy.homeAccountId };
    if (field === "revision" || field === "generation") f.policy[field]++;
    else f.policy[field] = "different-account";
    await expect(f.service.prepare({ ...request, expectedAuthority })).rejects.toThrow("operation_invalidated");
    expect(f.operations.size).toBe(0); expect(f.resolveKey).not.toHaveBeenCalled();
  });
  it.each(["nonce", "state", "policy", "approver", "expiry"])("executor current-authority callback rejects changed %s", async change => {
    let blocked = false;
    const f = fixture(async (_snapshot, assertCurrent) => {
      await assertCurrent();
      const record = [...f.operations.values()][0]!;
      if (change === "nonce") record.executorNonce = "other-nonce";
      if (change === "state") record.state = "unknown";
      if (change === "policy") f.policy.revision++;
      if (change === "approver") f.policy.ownerUserId = null;
      if (change === "expiry") f.setNow("2026-11-19T13:00:00Z");
      try { await assertCurrent(); } catch { blocked = true; }
      return { state: "failed", result: null };
    });
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await f.service.execute({ companyId: identity.companyId, operationId: op.id }).catch(() => undefined);
    expect(blocked).toBe(true);
  });
  it("observes only committed transitions with approval/execution durations and no payload", async () => {
    const observe = vi.fn();
    const f = fixture(async () => { f.setNow("2026-11-19T12:10:05Z"); return { state: "succeeded", result: null }; }, observe);
    observe.mockImplementation(async (_company, event) => {
      const record = [...f.operations.values()][0]!;
      expect(record.state).toBe(event.outcome);
    });
    const op = await f.service.prepare(request);
    expect(observe).not.toHaveBeenCalled();
    f.setNow("2026-11-19T12:10:00Z"); await f.approve(op.id, op.snapshotHash);
    f.setNow("2026-11-19T12:10:03Z");
    await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(observe.mock.calls).toEqual([
      [identity.companyId, { kind: "operation", operationType: "mail-send", outcome: "approved", durationMs: 600000 }],
      [identity.companyId, { kind: "operation", operationType: "mail-send", outcome: "executing", durationMs: 603000, approvalDelayMs: 3000 }],
      [identity.companyId, { kind: "operation", operationType: "mail-send", outcome: "succeeded", durationMs: 2000 }],
    ]);
    expect(JSON.stringify(observe.mock.calls)).not.toMatch(/Synthetic|recipients|mailbox|user-a|snapshot/);
  });
  it.each(["succeeded", "failed", "unknown"] as const)("observer failure cannot mask committed %s or repeat an executor", async (state) => {
    const observe = vi.fn().mockRejectedValue(new Error("private-observer-error"));
    const executor = vi.fn(async () => ({ state, result: null })); const f = fixture(executor, observe);
    const op = await f.service.prepare(request); await expect(f.approve(op.id, op.snapshotHash)).resolves.toMatchObject({ state: "approved" });
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).resolves.toMatchObject({ state });
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_state_invalid");
    expect(executor).toHaveBeenCalledOnce(); expect(observe).toHaveBeenCalledTimes(3);
  });
  it("does not emit approvals on failed persistence, and emits definite failure for a key loss before dispatch", async () => {
    const observe = vi.fn().mockResolvedValue(undefined); const execute = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(execute, observe); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    f.resolveKey.mockRejectedValue(new Error("private-key-error"));
    expect(await f.service.execute({ companyId: identity.companyId, operationId: op.id })).toMatchObject({ state: "failed" });
    expect(execute).not.toHaveBeenCalled();
    expect(observe.mock.calls.map((call) => call[1])).toContainEqual({ kind: "fault", errorClass: "secret", component: "executor" });
    expect(observe.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "operation", outcome: "failed" });
    const blocked = fixture(undefined, observe); const pending = await blocked.service.prepare(request); observe.mockClear(); blocked.failAudit();
    await expect(blocked.approve(pending.id, pending.snapshotHash)).rejects.toThrow("storage_unavailable"); expect(observe).not.toHaveBeenCalled();
  });
  it("classifies only typed fixed error codes and never copies exception details", () => {
    for (const [code, kind, errorClass] of [["permission_denied", "denial", "authorization"], ["payload_too_large", "denial", "size"], ["key_unavailable", "fault", "secret"], ["storage_unavailable", "fault", "database"]]) {
      expect(governanceFailureSignal(new GovernanceError(code!), "action")).toEqual({ kind, errorClass, component: "action" });
    }
    expect(governanceFailureSignal(new MicrosoftAuthError("consent_revoked"), "executor")).toEqual({ kind: "fault", errorClass: "token", component: "executor" });
    expect(governanceFailureSignal(new Error("private-token-canary"), "action")).toBeNull();
    expect(governanceFailureSignal(new GovernanceError("private-code-canary"), "action")).toBeNull();
  });
  it("encrypts private result handles and returns them only to the live requesting agent/project", async () => {
    const f=fixture(async()=>({state:"succeeded",result:{schemaVersion:1,code:"created",resourceKind:"mail",errorCode:null},privateResult:{resourceId:"private-canary-id",etag:'W/"private-canary-etag"'}}));
    const op=await f.service.prepare(request);await f.approve(op.id,op.snapshotHash);
    const complete=await f.service.execute({companyId:identity.companyId,operationId:op.id});
    expect(JSON.stringify(complete)).not.toContain("private-canary");
    expect(JSON.stringify(await f.service.list({companyId:identity.companyId}))).not.toContain("private-canary");
    expect(JSON.stringify(await f.service.status({identity,operationId:op.id}))).not.toContain("private-canary");
    expect(JSON.stringify(f.operations.get(op.id))).not.toContain("private-canary");
    const reopened=new GovernanceService({store:f.store,resolveKey:f.resolveKey,authorizeAgent:f.authorizeAgent,authorizeApprover:f.authorizeApprover,now:()=>new Date("2026-11-19T12:01:00Z")});
    await expect(reopened.getResult({identity:{...identity,runId:"fresh-run"},operationId:op.id})).resolves.toMatchObject({privateResult:{resourceId:"private-canary-id",etag:'W/"private-canary-etag"'}});
    for(const changed of [{companyId:"foreign"},{agentId:"other-agent"},{projectId:"other-project"}]) {
      await expect(reopened.getResult({identity:{...identity,...changed},operationId:op.id})).rejects.toThrow("operation_not_found");
    }
    f.authorizeAgent.mockResolvedValue(false);
    await expect(reopened.getResult({identity,operationId:op.id})).rejects.toThrow("agent_unavailable");
  });

  it.each([
    {result:{schemaVersion:1,code:"created",resourceKind:"mail",errorCode:null,body:"private-body-canary"}},
    {result:{schemaVersion:1,code:"private-code-canary",resourceKind:"mail",errorCode:null}},
    {result:null,privateResult:{resourceId:"https://private.example/file"}},
    {result:null,privateResult:{resourceId:"id",downloadUrl:"https://private.example/file"}},
    {result:null,privateResult:{etag:'"https://private.example/file"'}},
  ])("rejects uncurated executor output without persisting private canaries", async (extra) => {
    const f=fixture((async()=>({state:"succeeded",...extra})) as unknown as GovernanceExecutor);
    const op=await f.service.prepare(request);await f.approve(op.id,op.snapshotHash);
    const complete=await f.service.execute({companyId:identity.companyId,operationId:op.id});
    expect(complete.state).toBe("unknown");expect(complete.result).toBeNull();
    expect(JSON.stringify(f.operations.get(op.id))).not.toContain("private-");
    expect(f.operations.get(op.id)?.privateResultEnvelope).toBeNull();
  });

  it("bounds private-result lifetime by the shorter metadata lifetime", async () => {
    const f = fixture(async () => ({ state: "succeeded", result: null, privateResult: { resourceId: "private-id" } }), undefined,
      { privateResultTtlMs: 7 * 86400000, metadataTtlMs: 86400000 });
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(f.operations.get(op.id)!.privateResultExpiresAt).toBe("2026-11-20T12:00:00.000Z");
    f.setNow("2026-11-20T12:00:00Z");
    await expect(f.service.getResult({ identity, operationId: op.id })).rejects.toThrow("result_unavailable");
  });

  it("reloads the stored result after key resolution and rejects a concurrently redacted tombstone", async () => {
    const f = fixture(async () => ({ state: "succeeded", result: null, privateResult: { resourceId: "private-id" } }), undefined,
      { privateResultTtlMs: 7 * 86400000, metadataTtlMs: 86400000 });
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    const reads = vi.spyOn(f.store, "findOperation");
    f.resolveKey.mockImplementationOnce(async () => {
      f.setNow("2026-11-20T12:00:00Z"); await f.service.purge(identity.companyId); return key;
    });
    await expect(f.service.getResult({ identity, operationId: op.id })).rejects.toThrow("operation_not_found");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(f.operations.get(op.id)!.metadataPurgedAt).not.toBeNull();
  });

  it("rejects private result removal or replacement while the key is being resolved", async () => {
    const f = fixture(async () => ({ state: "succeeded", result: null, privateResult: { resourceId: "private-id" } }));
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    f.resolveKey.mockImplementationOnce(async () => { f.operations.get(op.id)!.privateResultEnvelope = null; return key; });
    await expect(f.service.getResult({ identity, operationId: op.id })).rejects.toThrow("result_unavailable");
  });

  it("physically purges private results and later redacts metadata without replaying tombstones", async () => {
    const f=fixture(async()=>({state:"unknown",result:{schemaVersion:1,code:"unknown",resourceKind:"mail",errorCode:"unknown"},privateResult:{resourceId:"private-id"}}));
    const op=await f.service.prepare(request);await f.approve(op.id,op.snapshotHash);
    await f.service.execute({companyId:identity.companyId,operationId:op.id});
    const nonce=f.operations.get(op.id)!.executorNonce;
    f.setNow("2026-11-20T12:00:00Z");
    await expect(f.service.getResult({identity,operationId:op.id})).rejects.toThrow("result_unavailable");
    await f.service.purge(identity.companyId);
    expect(f.operations.get(op.id)?.privateResultEnvelope).toBeNull();
    f.setNow("2026-12-20T12:00:00Z");await f.service.purge(identity.companyId);
    const tombstone=f.operations.get(op.id)!;
    expect(tombstone).toMatchObject({id:op.id,state:"unknown",snapshotHash:op.snapshotHash,executorNonce:nonce,agentId:null,resource:null,audit:[],result:null,decisionUserId:null});
    await expect(f.service.execute({companyId:identity.companyId,operationId:op.id})).rejects.toThrow("operation_not_found");
    await expect(f.service.getResult({identity,operationId:op.id})).rejects.toThrow("operation_not_found");
    expect(await f.service.list({companyId:identity.companyId})).toHaveLength(1);
  });

  it("invalidates pending or approved requests before key rotation without decrypting and never resets executing/unknown", async () => {
    const f=fixture(async()=>({state:"unknown",result:null}));
    const pending=await f.service.prepare(request);const approved=await f.service.prepare(request);const unknown=await f.service.prepare(request);
    await f.approve(approved.id,approved.snapshotHash);await f.approve(unknown.id,unknown.snapshotHash);
    await f.service.execute({companyId:identity.companyId,operationId:unknown.id});
    f.resolveKey.mockRejectedValue(new Error("key-removed"));
    for(const op of [pending,approved]) {
      await expect(f.service.invalidate({companyId:identity.companyId,operationId:op.id,userId:"user-a"})).resolves.toMatchObject({state:"invalidated"});
      expect(f.operations.get(op.id)?.envelope).toBeNull();
      await expect(f.service.execute({companyId:identity.companyId,operationId:op.id})).rejects.toThrow("operation_state_invalid");
    }
    await expect(f.service.invalidate({companyId:identity.companyId,operationId:unknown.id,userId:"user-a"})).rejects.toThrow("operation_state_invalid");
    f.operations.get(unknown.id)!.state="executing";
    await expect(f.service.invalidate({companyId:identity.companyId,operationId:unknown.id,userId:"user-a"})).rejects.toThrow("operation_state_invalid");
    f.authorizeApprover.mockResolvedValue(false);
    await expect(f.service.invalidate({companyId:identity.companyId,operationId:pending.id,userId:"user-a"})).rejects.toThrow("approval_forbidden");
  });

  it("bounds configurable technical retention periods", () => {
    const f=fixture();
    for(const options of [{privateResultTtlMs:3599999},{privateResultTtlMs:8*86400000},{metadataTtlMs:86399999},{metadataTtlMs:91*86400000}]) {
      expect(()=>new GovernanceService({store:f.store,resolveKey:f.resolveKey,...options})).toThrow("retention_invalid");
    }
    expect(()=>new GovernanceService({store:f.store,resolveKey:f.resolveKey,privateResultTtlMs:3600000,metadataTtlMs:86400000})).not.toThrow();
  });
  it("stores encrypted immutable snapshots and executes exactly the approved content", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: { schemaVersion: 1 as const,code: "created" as const,resourceKind: "mail" as const,errorCode: null },privateResult: { resourceId: "external-id" } }));
    const f = fixture(executor);
    const payload = { subject: "original" };
    const prepared = await f.service.prepare({ ...request, payload });
    payload.subject = "changed after preparation";
    expect(prepared).not.toHaveProperty("envelope");
    expect(prepared).not.toHaveProperty("payload");
    expect(prepared).not.toHaveProperty("tenantId");
    expect(prepared).not.toHaveProperty("homeAccountId");
    expect(JSON.stringify(f.operations.get(prepared.id))).not.toContain("original");
    const preview = await f.service.preview({ companyId: identity.companyId, operationId: prepared.id, userId: "user-a" });
    expect(preview.snapshot.payload).toEqual({ subject: "original" });
    expect(preview.snapshot.tenantId).toBe("tenant-a");
    expect(preview.snapshot.homeAccountId).toBe("account-a.tenant-a");
    expect(Object.isFrozen(preview.snapshot.payload)).toBe(true);
    expect(preview.snapshotHash).toBe(prepared.snapshotHash);
    expect(f.resolveKey).toHaveBeenCalledWith(identity.companyId);
    await f.approve(prepared.id, prepared.snapshotHash);
    const result = await f.service.execute({ companyId: identity.companyId, operationId: prepared.id });
    expect(result.state).toBe("succeeded");
    expect(executor).toHaveBeenCalledWith(preview.snapshot, expect.any(Function), prepared.id);
    expect(result.audit.map((entry) => entry.state)).toEqual(["pending", "approved", "executing", "succeeded"]);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: prepared.id })).rejects.toThrow("operation_state_invalid");
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("fails closed for company, agent, operation kind and resource permissions", async () => {
    const f = fixture();
    await expect(f.service.authorizeRead({ ...request, operationType: "mail-get-message" })).resolves.toMatchObject({ authorized: true });
    await expect(f.service.authorizeRead(request)).rejects.toThrow("operation_type_invalid");
    await expect(f.service.prepare({ ...request, operationType: "mail-get-message" })).rejects.toThrow("operation_type_invalid");
    await expect(f.service.prepare({ ...request, resource: "mailbox-b" })).rejects.toThrow("operation_forbidden");
    await expect(f.service.prepare({ ...request, identity: { ...identity, agentId: "agent-b" } })).rejects.toThrow("operation_forbidden");
    await expect(f.service.prepare({ ...request, identity: { ...identity, companyId: "company-b" } })).rejects.toThrow("connection_not_found");
    expect(f.operations.size).toBe(0);
  });

  it("enforces private binding, approvers, bounded TTL, payload and list sizes", async () => {
    const f = fixture();
    const base = { companyId: identity.companyId, connectionId: request.connectionId, expectedRevision: 1, actorId: "user-a", bindings: f.policy.bindings, approverUserIds: ["user-a"] };
    await expect(f.service.setPolicy({ ...base, bindings: [...base.bindings, { agentId: "agent-b", rules: [] }] })).rejects.toThrow("policy_invalid");
    await expect(f.service.setPolicy({ ...base, approverUserIds: [] })).rejects.toThrow("policy_invalid");
    for (const ttlMs of [0, 999, 3_600_001, NaN, 1.5]) await expect(f.service.prepare({ ...request, ttlMs })).rejects.toThrow("expiry_invalid");
    await expect(f.service.prepare({ ...request, payload: "x".repeat(MAX_SNAPSHOT_BYTES) })).rejects.toThrow("payload_too_large");
    await expect(f.service.list({ companyId: identity.companyId, limit: 101 })).rejects.toThrow("limit_invalid");
    expect(f.operations.size).toBe(0);
  });

  it("allows task mail for up to 30 days and expires the snapshot at its original deadline", async () => {
    const f = fixture();
    const issueId = "issue-a";
    const ttlMs = 30 * 24 * 60 * 60_000;
    await expect(f.service.prepare({ ...request, issueId, ttlMs: ttlMs + 1 })).rejects.toThrow("expiry_invalid");
    const operation = await f.service.prepare({ ...request, issueId, ttlMs, payload: { version: 1, message: request.payload, attachmentHashes: [] } });
    const preview = () => f.service.preview({ companyId: identity.companyId, operationId: operation.id, userId: "user-a", issueId });
    f.setNow("2026-12-19T11:59:59Z");
    await expect(preview()).resolves.toMatchObject({ operation: { state: "pending" } });
    f.setNow("2026-12-19T12:00:00Z");
    await expect(preview()).rejects.toThrow("operation_expired");
  });

  it("executes task mail once through inline approval without reopening repeated attempts", async () => {
    const executor = vi.fn(async (_snapshot, assertCurrent) => { await assertCurrent(); return { state: "succeeded" as const, result: null }; });
    const assertIssue = vi.fn(async (_agentId: string, _projectId: string | null) => undefined);
    const f = fixture(executor); const issueId = "issue-a";
    const taskRequest = { ...request, issueId, payload: { version: 1, message: request.payload, attachmentHashes: [] } };
    const op = await f.service.prepare(taskRequest);
    await expect(f.service.decide({ companyId: identity.companyId, operationId: op.id, userId: "user-a", snapshotHash: op.snapshotHash, approve: true, issueId })).rejects.toThrow("operation_not_found");
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id,
      taskApproval: { issueId, userId: "user-a", snapshotHash: op.snapshotHash, assertIssue } })).resolves.toMatchObject({ state: "succeeded" });
    expect(f.operations.get(op.id)?.audit.map(entry => entry.state)).toEqual(["pending", "approved", "executing", "succeeded"]);
    expect(executor).toHaveBeenCalledOnce(); expect(assertIssue).toHaveBeenCalledTimes(2);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id,
      taskApproval: { issueId, userId: "user-a", snapshotHash: op.snapshotHash, assertIssue } })).rejects.toThrow("operation_state_invalid");
    await expect(f.service.prepare(taskRequest)).rejects.toThrow("operation_invalidated");
    expect(f.operations.size).toBe(1);
  });

  describe("a newer version of a task mail", () => {
    const issueId = "issue-a";
    const mail = (to: string[], bodyText: string, extra: Record<string, Json> = {}) => ({ ...request, issueId,
      payload: { version: 1, message: { subject: "Synthetic", bodyText, toRecipients: to, ...extra }, attachmentHashes: [] } });
    const open = (f: ReturnType<typeof fixture>) => [...f.operations.values()].filter(row => row.state === "pending").map(row => row.id);

    it("replaces the previous one to the same person, even with another subject, spelling or recipient list", async () => {
      const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
      const f = fixture(executor);
      const first = await f.service.prepare(mail(["one@example.test"], "First"));
      const second = await f.service.prepare(mail(["ONE@example.test", "two@example.test"], "Second", { subject: "New subject" }));
      expect(first).not.toHaveProperty("replaced");
      expect(second.replaced).toEqual([{ operationId: first.id, editedByOperator: false }]);
      expect(open(f)).toEqual([second.id]);
      expect(f.operations.get(first.id)).toMatchObject({ state: "invalidated", envelope: null });
      expect(f.operations.get(first.id)!.audit.at(-1)).toMatchObject({ reason: "superseded", correlationId: second.id });
      await expect(f.service.execute({ companyId: identity.companyId, operationId: first.id,
        taskApproval: { issueId, userId: "user-a", snapshotHash: first.snapshotHash, assertIssue: async () => {} } })).rejects.toThrow("operation_state_invalid");
      expect(executor).not.toHaveBeenCalled();
      // Going back to the first wording is a new version too.
      const third = await f.service.prepare(mail(["one@example.test"], "First"));
      expect(third.replaced?.map(item => item.operationId)).toEqual([second.id]);
      expect(open(f)).toEqual([third.id]);
    });

    it("keeps mails to other people, in other tasks and explicitly separate ones", async () => {
      const f = fixture();
      const first = await f.service.prepare(mail(["one@example.test"], "First"));
      const others = [
        await f.service.prepare(mail(["two@example.test"], "Other person", { ccRecipients: ["one@example.test"] })),
        await f.service.prepare({ ...mail(["one@example.test"], "Other task"), issueId: "issue-b" }),
        await f.service.prepare({ ...mail(["one@example.test"], "Separate"), replacesOperationIds: [] }),
      ];
      expect(open(f)).toEqual([first.id, ...others.map(item => item.id)]);
      expect(others.some(item => item.replaced)).toBe(false);
    });

    it("replaces named requests after a corrected recipient and rejects foreign or sent ones", async () => {
      const f = fixture(vi.fn(async () => ({ state: "succeeded" as const, result: null })));
      const wrong = await f.service.prepare(mail(["wrong@example.test"], "Text"));
      const foreign = await f.service.prepare({ ...mail(["wrong@example.test"], "Text"), issueId: "issue-b" });
      const right = (id: string) => ({ ...mail(["right@example.test"], "Text"), replacesOperationIds: [id] });
      await expect(f.service.prepare(right(foreign.id))).rejects.toThrow("operation_not_found");
      const corrected = await f.service.prepare(right(wrong.id));
      expect(corrected.replaced?.map(item => item.operationId)).toEqual([wrong.id]);
      // A retry finds the same request and does not fail because the old one is gone.
      expect((await f.service.prepare(right(wrong.id))).id).toBe(corrected.id);
      await f.service.execute({ companyId: identity.companyId, operationId: corrected.id,
        taskApproval: { issueId, userId: "user-a", snapshotHash: corrected.snapshotHash, assertIssue: async () => {} } });
      await expect(f.service.prepare({ ...mail(["third@example.test"], "Text"), replacesOperationIds: [corrected.id] })).rejects.toThrow("operation_invalidated");
      await expect(f.service.prepare({ ...request, replacesOperationIds: [] })).rejects.toThrow("input_invalid");
      expect(open(f)).toEqual([foreign.id]);
    });

    it("leaves one version open after parallel calls and none beside a send that just started", async () => {
      const f = fixture();
      const versions = await Promise.all(["A", "B", "C"].map(text => f.service.prepare(mail(["one@example.test"], text))));
      expect(open(f)).toEqual([versions[2]!.id]);
      vi.spyOn(f.store, "supersedeTaskMail").mockImplementationOnce(async input => {
        f.operations.get(input.operationId)!.state = "executing";
        return false;
      });
      await expect(f.service.prepare(mail(["one@example.test"], "D"))).rejects.toThrow("operation_invalidated");
      expect(open(f)).toEqual([]);
    });
  });

  it("rejects self-approval and execution even if a colliding agent ID is listed as a live human approver", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); f.policy.ownerUserId = identity.agentId;
    const op = await f.service.prepare(request);
    await expect(f.service.preview({ companyId: identity.companyId, operationId: op.id, userId: identity.agentId })).rejects.toThrow("approval_forbidden");
    await expect(f.service.decide({ companyId: identity.companyId, operationId: op.id, userId: identity.agentId, snapshotHash: op.snapshotHash, approve: true })).rejects.toThrow("approval_forbidden");
    const record = f.operations.get(op.id)!; record.state = "approved"; record.decisionUserId = identity.agentId;
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("approval_forbidden");
    expect(executor).not.toHaveBeenCalled();
  });

  it("binds preview and approval to current approvers and exact hash", async () => {
    const f = fixture(); const op = await f.service.prepare(request);
    await expect(f.service.preview({ companyId: identity.companyId, operationId: op.id, userId: "user-b" })).rejects.toThrow("approval_forbidden");
    await expect(f.approve(op.id, "0".repeat(64))).rejects.toThrow("snapshot_mismatch");
    expect(f.operations.get(op.id)?.state).toBe("pending");
    await f.approve(op.id, op.snapshotHash);
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("operation_state_invalid");
  });

  it.each(["resource", "operationType", "runId", "projectId", "agentId", "snapshotHash", "expiresAt", "tenantId", "homeAccountId"] as const)("rejects tampered stored %s", async (field) => {
    const f = fixture(); const op = await f.service.prepare(request);
    const row = f.operations.get(op.id)!;
    if (field === "operationType") row.operationType = "mail-delete";
    else if (field === "expiresAt") row.expiresAt = "2026-11-19T12:16:00.000Z";
    else row[field] = "tampered";
    await expect(f.approve(op.id, row.snapshotHash)).rejects.toThrow();
    expect(row.state).toBe("pending");
  });

  it("rejects ciphertext/key tampering and policy revocation after approval", async () => {
    const f = fixture(async () => ({ state: "succeeded", result: null }));
    const op = await f.service.prepare(request); const row = f.operations.get(op.id)!;
    const original = structuredClone(row.envelope!);
    row.envelope!.ciphertext = "invalid";
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("snapshot_unavailable");
    row.envelope = original;
    f.resolveKey.mockResolvedValueOnce({ ...key, version: "v2" });
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("snapshot_unavailable");
    await f.approve(op.id, op.snapshotHash);
    f.policy.revision++;
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_invalidated");
    expect(row.state).toBe("approved");
  });

  it.each(["tenantId", "homeAccountId"] as const)("requires a concrete Microsoft %s before authorizing work", async (field) => {
    const f = fixture(); f.policy[field] = null;
    await expect(f.service.prepare(request)).rejects.toThrow("connection_unavailable");
    await expect(f.service.authorizeRead({ ...request, operationType: "mail-get-message" })).rejects.toThrow("connection_unavailable");
    expect(f.operations.size).toBe(0);
  });

  it.each(["tenantId", "homeAccountId"] as const)("invalidates approval and execution after a Microsoft %s swap without a generation change", async (field) => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request);
    const original = f.policy[field]; f.policy[field] = "changed-identity";
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("operation_invalidated");
    f.policy[field] = original; await f.approve(op.id, op.snapshotHash);
    f.policy[field] = "changed-identity";
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_invalidated");
    expect(executor).not.toHaveBeenCalled();
  });

  it.each(["tenantId", "homeAccountId"] as const)("rechecks Microsoft %s after executor reservation", async (field) => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    const reserve = f.store.reserve.bind(f.store);
    vi.spyOn(f.store, "reserve").mockImplementation(async (input) => {
      const reserved = await reserve(input); f.policy[field] = "changed-after-reservation"; return reserved;
    });
    const outcome = await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(outcome.state).toBe("failed"); expect(executor).not.toHaveBeenCalled();
  });

  it("reports expired pending or approved operations before the retention job runs", async () => {
    const f = fixture();
    const pending = await f.service.prepare({ ...request, ttlMs: 1_000 });
    const approved = await f.service.prepare({ ...request, ttlMs: 1_000 });
    await f.approve(approved.id, approved.snapshotHash);
    const status = (operationId: string) => f.service.status({ identity, operationId });
    expect(await status(pending.id)).toMatchObject({ state: "pending" });
    expect(await status(approved.id)).toMatchObject({ state: "approved" });

    f.setNow("2026-11-19T12:00:01Z");
    expect(await status(pending.id)).toMatchObject({ state: "expired", decisionUserId: null });
    expect(await status(approved.id)).toMatchObject({ state: "expired", decisionUserId: "user-a" });
    expect(await f.service.list({ companyId: identity.companyId })).toMatchObject([
      { id: pending.id, state: "expired" },
      { id: approved.id, state: "expired" },
    ]);
    expect(f.operations.get(pending.id)?.state).toBe("pending");
    expect(f.operations.get(approved.id)?.state).toBe("approved");
  });

  it("does not execute after expiry or approval revocation", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare({ ...request, ttlMs: 1_000 });
    await f.approve(op.id, op.snapshotHash);
    f.policy.ownerUserId = "user-b";
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("approval_forbidden");
    f.policy.ownerUserId = "user-a";
    f.setNow("2026-11-19T12:00:01Z");
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_expired");
    expect(executor).not.toHaveBeenCalled();
    await f.service.purge(identity.companyId);
    expect(f.operations.get(op.id)?.envelope).toBeNull();
  });

  it("elects one executor with a CAS and never automatically retries unknown outcomes", async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const executor = vi.fn(async () => { await barrier; throw new Error("private-provider-token"); });
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    const first = f.service.execute({ companyId: identity.companyId, operationId: op.id });
    const second = f.service.execute({ companyId: identity.companyId, operationId: op.id });
    const results = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(executor).toHaveBeenCalledTimes(1));
    release();
    const settled = await results;
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(f.operations.get(op.id)?.state).toBe("unknown");
    expect(JSON.stringify(f.operations.get(op.id))).not.toContain("private-provider-token");
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_state_invalid");
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("denies live agent work by default and after host authorization fails", async () => {
    const f = fixture();
    const withoutAgent = new GovernanceService({ store: f.store, resolveKey: f.resolveKey, authorizeApprover: f.authorizeApprover });
    await expect(withoutAgent.prepare(request)).rejects.toThrow("agent_unavailable");
    await expect(withoutAgent.authorizeRead({ ...request, operationType: "mail-get-message" })).rejects.toThrow("agent_unavailable");
    const op = await f.service.prepare(request);
    f.authorizeAgent.mockResolvedValue(false);
    await expect(f.service.status({ identity, operationId: op.id })).rejects.toThrow("agent_unavailable");
    await expect(f.service.preview({ companyId: identity.companyId, operationId: op.id, userId: "user-a" })).rejects.toThrow("agent_unavailable");
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("agent_unavailable");
    f.authorizeAgent.mockRejectedValue(new Error("private host detail"));
    await expect(f.service.authorizeRead({ ...request, operationType: "mail-get-message" })).rejects.toThrow(/^authorization_unavailable$/);
  });

  it("does not reserve execution after the requesting agent is withdrawn", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    const reserve = vi.spyOn(f.store, "reserve");
    f.authorizeAgent.mockResolvedValue(false);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("agent_unavailable");
    expect(reserve).not.toHaveBeenCalled(); expect(executor).not.toHaveBeenCalled();
    expect(f.operations.get(op.id)?.state).toBe("approved");
  });

  it.each(["after-reserve", "during-key-resolution"])("does not dispatch when agent withdrawal occurs %s", async (timing) => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    if (timing === "after-reserve") {
      const reserve = f.store.reserve.bind(f.store);
      vi.spyOn(f.store, "reserve").mockImplementation(async (input) => {
        const result = await reserve(input); f.authorizeAgent.mockResolvedValue(false); return result;
      });
    } else {
      f.resolveKey.mockImplementationOnce(async () => { f.authorizeAgent.mockResolvedValue(false); return key; });
    }
    const result = await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(result.state).toBe("failed"); expect(executor).not.toHaveBeenCalled();
    expect(f.authorizeAgent).toHaveBeenCalledWith(identity.companyId, identity.agentId);
  });

  it.each(["policy-revision", "approver-revoked", "expired", "connection-disconnected"])("rechecks %s after asynchronous key resolution before dispatch", async (fault) => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    f.resolveKey.mockImplementationOnce(async () => {
      if (fault === "policy-revision") f.policy.revision++;
      if (fault === "approver-revoked") f.authorizeApprover.mockResolvedValue(false);
      if (fault === "expired") f.setNow("2026-11-19T12:15:00Z");
      if (fault === "connection-disconnected") f.policy.status = "disconnected";
      return key;
    });
    const result = await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(result.state).toBe("failed"); expect(result.result).toBeNull(); expect(executor).not.toHaveBeenCalled();
  });

  it("requires current host authorization and defaults to deny", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request);
    const withoutHost = new GovernanceService({ store: f.store, resolveKey: f.resolveKey, authorizeAgent: f.authorizeAgent, now: () => new Date("2026-11-19T12:00:00Z") });
    await expect(withoutHost.preview({ companyId: identity.companyId, operationId: op.id, userId: "user-a" })).rejects.toThrow("approval_forbidden");
    await f.approve(op.id, op.snapshotHash);
    f.authorizeApprover.mockResolvedValue(false);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("approval_forbidden");
    expect(executor).not.toHaveBeenCalled();
  });

  it.each(["ciphertext", "host-revoked", "read-failure"])("reloads reserved state and prevents execution after %s", async (fault) => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    const reserve = f.store.reserve.bind(f.store);
    vi.spyOn(f.store, "reserve").mockImplementation(async (input) => {
      const reserved = await reserve(input);
      if (fault === "ciphertext") f.operations.get(op.id)!.envelope!.ciphertext = "tampered-after-reservation";
      if (fault === "host-revoked") f.authorizeApprover.mockResolvedValue(false);
      if (fault === "read-failure") vi.spyOn(f.store, "findOperation").mockRejectedValueOnce(new Error("private storage detail"));
      return reserved;
    });
    const result = await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(result.state).toBe("failed");
    expect(executor).not.toHaveBeenCalled();
    expect(result.result).toBeNull();
  });

  it("leaves an unreserved approved operation when no internal executor is installed", async () => {
    const f = fixture(); const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("executor_unavailable");
    expect(f.operations.get(op.id)?.state).toBe("approved");
    expect(f.operations.get(op.id)?.executorNonce).toBeNull();
  });

  it("fails closed if audit persistence fails before approval or execution", async () => {
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null }));
    const f = fixture(executor); const op = await f.service.prepare(request); f.failAudit();
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("storage_unavailable");
    expect(f.operations.get(op.id)?.state).toBe("pending");
    const other = fixture(executor); const approved = await other.service.prepare(request); await other.approve(approved.id, approved.snapshotHash); other.failAudit();
    await expect(other.service.execute({ companyId: identity.companyId, operationId: approved.id })).rejects.toThrow("storage_unavailable");
    expect(other.operations.get(approved.id)?.state).toBe("approved");
    expect(executor).not.toHaveBeenCalled();
  });

  it("sanitizes oversized executor results into unknown outcomes", async () => {
    const f = fixture((async () => ({ state: "succeeded", result: "x".repeat(65_536) })) as unknown as GovernanceExecutor);
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    const result = await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(result.state).toBe("unknown"); expect(result.result).toBeNull();
  });

  it("rejects policy revocation between preparation validation and persistence", async () => {
    const f = fixture();
    const insert = f.store.insertOperation.bind(f.store);
    vi.spyOn(f.store, "insertOperation").mockImplementation(async (record) => { f.policy.revision++; return insert(record); });
    await expect(f.service.prepare(request)).rejects.toThrow("operation_invalidated");
    expect(f.operations.size).toBe(0);
    const failed = fixture(); failed.failAudit();
    await expect(failed.service.prepare(request)).rejects.toThrow("storage_unavailable");
    expect(failed.operations.size).toBe(0);
  });

  it("recovers uncertain work only for the explicit company and never reopens it", async () => {
    const f = fixture(); const op = await f.service.prepare(request);
    const row = f.operations.get(op.id)!; row.state = "executing"; row.reservedAt = "2026-11-19T11:59:00.000Z"; row.executorNonce = "nonce-a";
    await expect(f.service.recover("company-b", "2026-11-19T12:00:00Z")).resolves.toBe(0);
    await expect(f.service.recover(identity.companyId, "2026-11-19T12:00:01Z")).rejects.toThrow("expiry_invalid");
    await expect(f.service.recover(identity.companyId, "2026-11-19T12:00:00Z")).resolves.toBe(1);
    expect(row.state).toBe("unknown"); expect(row.executorNonce).toBe("nonce-a");
    await expect(f.approve(op.id, op.snapshotHash)).rejects.toThrow("operation_state_invalid");
  });

  it("keeps uncertain completion reserved until explicit scoped recovery", async () => {
    const f = fixture(async () => { f.failAudit(); return { state: "succeeded", result: null }; });
    const op = await f.service.prepare(request); await f.approve(op.id, op.snapshotHash);
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("storage_unavailable");
    expect(f.operations.get(op.id)?.state).toBe("executing");
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow("operation_state_invalid");
  });

  it("restricts agent status to its company/project and live binding while allowing a fresh run", async () => {
    const f = fixture(); const op = await f.service.prepare(request);
    for (const changed of [{ companyId: "company-b" }, { agentId: "agent-b" }, { projectId: "project-b" }]) {
      await expect(f.service.status({ identity: { ...identity, ...changed }, operationId: op.id })).rejects.toThrow("operation_not_found");
    }
    const status = await f.service.status({ identity, operationId: op.id });
    expect(status).not.toHaveProperty("envelope");
    await expect(f.service.status({ identity: { ...identity, runId: "new-run" }, operationId: op.id })).resolves.toMatchObject({ id: op.id });
    f.policy.bindings = [];
    await expect(f.service.status({ identity, operationId: op.id })).rejects.toThrow("operation_forbidden");
    expect(await f.service.list({ companyId: "company-b" })).toEqual([]);
  });
});


describe("attachment result approval and confidentiality", () => {
  it("requires human approval and keeps file bytes encrypted and owner-scoped", async () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 7);
    const attachment = { name: "offer.pdf", contentType: "application/pdf", size: bytes.length, contentBase64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    const executor = vi.fn(async () => ({ state: "succeeded" as const, result: null, privateResult: { attachment } }));
    const f = fixture(executor);
    f.policy.bindings[0]!.rules.push({ operationType: "mail-download-attachment", resources: ["mailbox-a"] });
    const op = await f.service.prepare({ ...request, operationType: "mail-download-attachment" });
    await expect(f.service.execute({ companyId: identity.companyId, operationId: op.id })).rejects.toThrow();
    expect(executor).not.toHaveBeenCalled();
    await f.approve(op.id, op.snapshotHash);
    await f.service.execute({ companyId: identity.companyId, operationId: op.id });
    expect(JSON.stringify(f.operations.get(op.id))).not.toContain(attachment.contentBase64);
    expect(JSON.stringify(await f.service.getResult({ identity, operationId: op.id }))).toContain(attachment.contentBase64);
    await expect(f.service.getResult({ identity: { ...identity, agentId: "other-agent" }, operationId: op.id })).rejects.toThrow();
    expect(JSON.stringify(await f.service.list({ companyId: identity.companyId }))).not.toContain(attachment.contentBase64);
  });
});
