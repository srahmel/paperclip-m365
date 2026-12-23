import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { Agent, Issue, IssueAttachment } from "@paperclipai/shared";
import { createHash } from "node:crypto";
import manifest from "../src/manifest.js";
import { createMailModule, taskMailHeader } from "../src/domains/mail/index.js";
import { DomainRuntime } from "../src/domains/runtime.js";
import { GovernanceService } from "../src/governance/governance-service.js";
import { taskMailApprovalKey } from "../src/governance/task-mail-settings.js";
import { registerTaskMail } from "../src/governance/task-mail.js";
import { companyMailReadBinding, type ConnectionPolicy, type GovernanceStore, type OperationRecord } from "../src/governance/types.js";
import { authorizePolicy, canonicalJson, validatePolicy } from "../src/governance/policy.js";
import type { ConnectionManager } from "../src/auth/connection-manager.js";
import type { HttpRequest } from "../src/graph/types.js";

const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const agentId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const identity = { companyId, agentId, runId: "44444444-4444-4444-8444-444444444444", projectId: "55555555-5555-4555-8555-555555555555" };
const issueId = "66666666-6666-4666-8666-666666666666";
const runtimes: DomainRuntime[] = [];
afterEach(() => { runtimes.splice(0).forEach((runtime) => runtime.dispose()); vi.useRealTimers(); });
const message = { subject: "Synthetic frozen subject", bodyText: "Synthetic frozen body", to: ["to@example.test"], cc: ["cc@example.test"], bcc: ["bcc@example.test"], attachments: [{ name: "synthetic.bin", contentType: "application/octet-stream", contentBase64: "AAEC" }] };

function fixture() {
  const harness = createTestHarness({ manifest });
  vi.spyOn(harness.ctx.agents, "get").mockImplementation(async (id, company) => ({ id, companyId: company, status: "idle" } as Agent));
  const policy: ConnectionPolicy = { companyId, connectionId, revision: 1, generation: 1, status: "connected", shareable: true, tenantId: "tenant", homeAccountId: "account", approverUserIds: ["approver"], ownerUserId: "approver", bindings: [{ agentId, rules: [
    { operationType: "mail-list-folders", resources: ["mail-folder:drafts", "mailbox:self"] },
    { operationType: "mail-get-message", resources: ["mail-folder:inbox"] },
    { operationType: "mail-create-draft", resources: ["mail-folder:drafts"] },
    { operationType: "mail-send", resources: ["mailbox:self"] },
  ] }] };
  const records = new Map<string, OperationRecord>();
  // Storage double tests the runtime/service/transport seam; SQL CAS is covered by PG tests.
  const store: GovernanceStore = {
    getPolicy: async (company, connection) => company === companyId && connection === connectionId ? structuredClone(policy) : null,
    setPolicy: async () => false,
    insertOperation: async (record) => { records.set(record.id, structuredClone(record)); return true; },
    taskMailMatches: async (company, issue, hashes) => [...records.values()].filter(row =>
      row.companyId === company && row.issueId === issue && row.mailIntentHash && hashes.includes(row.mailIntentHash) &&
      ((row.state === "pending" && Date.parse(row.expiresAt) > Date.now()) ||
        ["approved", "executing", "succeeded", "unknown"].includes(row.state))).map(row => row.id),
    pendingTaskMail: async (company, issue, connection) => [...records.values()].filter(row => row.companyId === company && row.issueId === issue &&
      row.connectionId === connection && row.state === "pending" && Date.parse(row.expiresAt) > Date.now()).map(row => structuredClone(row)),
    supersedeTaskMail: async input => {
      const record = records.get(input.operationId);
      if (!record || record.companyId !== input.companyId || record.issueId !== input.issueId || record.state !== "pending") return false;
      record.state = "invalidated"; record.envelope = null;
      record.audit.push({ state: "invalidated", reason: "superseded", actorId: input.agentId, at: new Date().toISOString(), correlationId: input.replacementId });
      return true;
    },
    replacePendingTaskMail: async input => {
      const record = records.get(input.operationId);
      if (!record || record.companyId !== input.companyId || record.issueId !== input.issueId || record.state !== "pending" || record.snapshotHash !== input.expectedHash) return false;
      record.snapshotHash = input.snapshotHash;
      record.envelope = input.envelope;
      record.mailIntentHash = input.mailIntentHash;
      return true;
    },
    findOperation: async (company, id) => records.get(id)?.companyId === company ? structuredClone(records.get(id)!) : null,
    listOperations: async () => [],
    decide: async (input) => { const record = records.get(input.operationId); if (!record || record.state !== "pending") return false; record.state = input.approve ? "approved" : "rejected"; record.decisionUserId = input.userId; record.decidedAt = new Date().toISOString(); return true; },
    reserve: async (input) => {
      const record = records.get(input.operationId);
      if (!record || record.issueId !== input.taskApproval?.issueId || record.state !== (input.taskApproval ? "pending" : "approved")) return false;
      if (input.taskApproval) record.decisionUserId = input.taskApproval.userId;
      record.state = "executing"; record.executorNonce = input.executorNonce; record.reservedAt = new Date().toISOString(); return true;
    },
    finish: async (input) => { const record = records.get(input.operationId); if (!record || record.state !== "executing" || record.executorNonce !== input.executorNonce) return false; record.state = input.state; record.result = input.result; record.privateResultEnvelope = input.privateResultEnvelope ?? null; record.privateResultExpiresAt = input.privateResultExpiresAt ?? null; record.completedAt = new Date().toISOString(); return true; },
    invalidate: async () => false, recoverUncertain: async () => 0, purgeExpired: async () => 0,
  };
  const token = vi.fn(async () => "synthetic-token");
  const send = vi.fn(async (request: HttpRequest) => {
    const url = new URL(request.url);
    if (request.method !== "GET") return { status: url.pathname === "/v1.0/me/sendMail" ? 202 : 201, headers: {}, body: url.pathname === "/v1.0/me/sendMail" ? new Uint8Array() : Buffer.from('{"id":"created-draft"}') };
    const data = url.pathname === "/v1.0/me/mailFolders/drafts" ? { id: "drafts" } : { id: "message", parentFolderId: "inbox", changeKey: "version-1", isDraft: false, subject: "Synthetic", body: { contentType: "text", content: "Synthetic read" }, from: { emailAddress: { address: "from@example.test" } } };
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(data)) };
  });
  const observe = vi.fn(async () => undefined);
  let runtime!: DomainRuntime;
  const service = new GovernanceService({ store, resolveKey: async () => ({ value: Buffer.alloc(32, 7).toString("base64"), version: "synthetic" }), authorizeAgent: async () => true, authorizeApprover: async () => true,
    executor: (snapshot, current, operationId) => runtime.execute(snapshot, current, operationId) });
  runtime = new DomainRuntime({ ctx: harness.ctx, service: () => service, modules: [createMailModule()], manager: async () => ({ acquireAccessToken: token }) as unknown as ConnectionManager, track: (work) => work(), http: { send }, observe });
  runtimes.push(runtime); runtime.register();
  const prepare = async () => {
    const result = await harness.executeTool("mail-prepare-send", { connectionId, message }, identity);
    expect(result).toHaveProperty("data"); return result.data as unknown as OperationRecord;
  };
  const approve = async (operation: OperationRecord) => service.decide({ companyId, operationId: operation.id, snapshotHash: operation.snapshotHash, userId: "approver", approve: true });
  const execute = service.execute.bind(service);
  service.execute = input => execute({ userId: "approver", ...input });
  return { harness, service, runtime, policy, token, send, observe, records, prepare, approve };
}

describe("real mail domain / host runtime / GraphClient seam", () => {
  it("acquires one Mail.Read token per logical read and refreshes once on a rejected token", async () => {
    const f = fixture();
    const read = () => f.harness.executeTool("mail-get-message", { connectionId, folderId: "inbox", messageId: "message" }, identity);
    f.send.mockResolvedValueOnce({ status: 401, headers: {}, body: Buffer.alloc(0) });
    expect(await read()).toHaveProperty("data");
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.token.mock.calls.map(args => (args as unknown[])[4])).toEqual([false, true]);
    expect(await read()).toHaveProperty("data");
    expect(f.token).toHaveBeenCalledTimes(3);
  });
  it.each(["mail-download-attachment", "mail-prepare-download-attachment"])("keeps the full %s check within one silent token acquisition", async name => {
    const f = fixture();
    const file = { id: "file", name: "test.txt", contentType: "text/plain", size: 3, isInline: false, "@odata.type": "#microsoft.graph.fileAttachment" };
    const original = f.send.getMockImplementation()!;
    f.send.mockImplementation(async request => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/$value")) return { status: 200, headers: {}, body: Buffer.from("abc") };
      if (pathname.endsWith("/attachments/file")) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(file)) };
      return original(request);
    });
    const params = { connectionId, folderId: "inbox", messageId: "message", attachmentId: "file" };
    await expect(f.harness.executeTool(name, params, identity)).resolves.toMatchObject({ data: { attachment: { size: 3, contentBase64: "YWJj" } } });
    expect(f.token).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledTimes(8);
    expect(f.send.mock.calls.every(([req]) => req.method === "GET")).toBe(true);
    expect(f.records.size).toBe(0);
  });
  it("does not reuse a read token across authority changes or return partial data", async () => {
    const f = fixture();
    const handler = f.send.getMockImplementation()!;
    f.send.mockImplementationOnce(async request => { f.policy.revision++; return handler(request); });
    const result = await f.harness.executeTool("mail-get-message", { connectionId, folderId: "inbox", messageId: "message" }, identity);
    expect(result).toHaveProperty("error");
    expect(result).not.toHaveProperty("data");
    expect(f.send).toHaveBeenCalledOnce();
  });
  it("identifies missing connection input without guessing an account", async () => {
    const f = fixture();
    expect(await f.harness.executeTool("mail-list-folders", {}, identity)).toEqual({ error: "connection_id_required" });
    expect(f.token).not.toHaveBeenCalled();
  });
  it("projects authorized pending operations without dispatch, hidden tasks, history or cached authority", async () => {
    const f = fixture();
    const { ctx } = f.harness;
    const human = { companyId, actor: { type: "user" as const, userId: "approver" } };
    const task = { id: issueId, identifier: "TST-21", companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_review" } as Issue;
    const getIssue = vi.spyOn(ctx.issues, "get").mockResolvedValue(task);
    for (const subject of ["A", "B"]) {
      const prepared = await createMailModule().prepare("mail-prepare-send", { connectionId, message: { ...message, subject } },
        { assertCurrent: async () => {} } as Parameters<ReturnType<typeof createMailModule>["prepare"]>[2]);
      await f.service.prepare({ identity, connectionId, ...prepared, issueId, replacesOperationIds: [] });
    }
    let reason: string | null = null;
    let ownerMissing = false;
    vi.spyOn(ctx.db, "query").mockImplementation(async (sql, args) => {
      expect(args?.[0]).toBe(companyId);
      expect(args?.at(-1)).toBe("approver");
      expect(sql).toContain("mail_delegate_user_ids ?");
      if (sql.includes("SELECT DISTINCT")) return [{ issueId }];
      return [...f.records.values()].map(({ id, state, expiresAt, snapshotHash }) => ({
        companyId, id, issueId, expiresAt, state, snapshotHash, reason, sentAt: null, ownerMissing,
      }));
    });
    const write = vi.spyOn(ctx.db, "execute");
    registerTaskMail({ ctx, governance: f.service, runtime: f.runtime, registerAction: ctx.actions.register,
      authorizeHuman: async () => ({ companyId, userId: "approver" }), track: work => work() });
    const read = (known = {}) => f.harness.performAction<Array<{ id: string; subject?: string; snapshotHash: string }>>(
      "task-mail-inbox", { known, companyId: "other", userId: "other" }, human);
    const entries = await read();
    expect(entries.map(row => row.subject).sort()).toEqual(["A", "B"]);
    expect(entries[0]).toMatchObject({ identifier: "TST-21", recipient: "to@example.test" });
    expect(JSON.stringify(entries)).not.toMatch(/Synthetic frozen body|bcc@example|contentBytes|attachmentHashes/);
    // The task card limits the same query to its own task.
    await f.harness.performAction("task-mail-inbox", { issueId }, human);
    expect(vi.mocked(ctx.db.query).mock.calls.filter(call => call[0].includes("SELECT DISTINCT")).at(-1)?.[1]).toEqual([companyId, issueId, "approver"]);
    const cache = Object.fromEntries(entries.map(row => [row.id, row.snapshotHash]));
    expect((await read(cache)).every(row => row.subject === undefined)).toBe(true);
    const preview = vi.spyOn(f.service, "preview");
    const agentError = { id: agentId, companyId, status: "error" } as Agent;
    vi.mocked(ctx.agents.get).mockResolvedValueOnce(agentError);
    const blocked = await read(cache);
    expect(blocked).toHaveLength(2);
    expect(blocked.map(row => row.id)).toEqual(entries.map(row => row.id));
    for (const row of blocked) {
      expect(row).toMatchObject({ waitingForAgent: true, identifier: "TST-21" });
      expect(Object.keys(row).sort()).toEqual(["companyId", "expiresAt", "id", "identifier", "issueId", "waitingForAgent"]);
    }
    vi.mocked(ctx.agents.get).mockResolvedValueOnce(agentError);
    const taskRows = await f.harness.performAction<Array<{ state: string; actionable: boolean }>>("task-mail-list", { issueId }, human);
    expect(taskRows).toHaveLength(2);
    expect(taskRows.every(row => row.state === "waiting_for_agent" && !row.actionable)).toBe(true);
    ownerMissing = true;
    const ownerless = await read(cache);
    expect(ownerless).toHaveLength(2);
    for (const row of ownerless) {
      expect(row).toMatchObject({ waitingForOwner: true, identifier: "TST-21" });
      expect(Object.keys(row).sort()).toEqual(["companyId", "expiresAt", "id", "identifier", "issueId", "waitingForOwner"]);
    }
    const ownerlessRows = await f.harness.performAction<Array<{ state: string; actionable: boolean; snapshotHash?: string }>>("task-mail-list", { issueId }, human);
    expect(ownerlessRows).toHaveLength(2);
    expect(ownerlessRows.every(row => row.state === "waiting_for_owner" && !row.actionable && !("snapshotHash" in row))).toBe(true);
    ownerMissing = false;
    for (const status of ["paused", "terminated", "pending_approval"]) {
      vi.mocked(ctx.agents.get).mockResolvedValueOnce({ ...agentError, status } as Agent);
      expect(await read(cache)).toEqual([]);
    }
    expect(preview).not.toHaveBeenCalled();
    expect((await read()).map(row => row.subject).sort()).toEqual(["A", "B"]);
    for (const hidden of [{ visibility: "private" }, { privacyRootIssueId: issueId }, { hiddenAt: new Date() }, { companyId: "other" }]) {
      getIssue.mockResolvedValueOnce({ ...task, ...hidden } as Issue);
      expect(await read(cache)).toEqual([]);
    }
    for (reason of ["expired", "closed", "stale", "assignment", "unavailable"]) expect(await read(cache)).toEqual([]);
    reason = null;
    vi.mocked(ctx.agents.get).mockResolvedValueOnce(null);
    expect(await read(cache)).toEqual([]);
    const first = f.records.get(entries[0]!.id)!;
    for (const state of ["invalidated", "rejected", "expired", "executing", "succeeded", "unknown", "failed"] as const) {
      first.state = state;
      expect((await read(cache)).map(row => row.id)).toEqual([entries[1]!.id]);
    }
    f.policy.ownerUserId = "someone-else";
    expect(await read()).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("reuses equivalent requests without extending expiry, blocks completed sends and keeps real changes distinct", async () => {
    const f = fixture();
    const prepare = async (extra: object) => {
      const change = await createMailModule().prepare("mail-prepare-send", { connectionId, message: {
        to: message.to, subject: message.subject, bodyText: message.bodyText, ...extra,
      } }, { assertCurrent: async () => {} } as Parameters<ReturnType<typeof createMailModule>["prepare"]>[2]);
      return f.service.prepare({ identity, connectionId, ...change, issueId });
    };
    const original = await prepare({});
    expect(await prepare({ cc: [], bcc: [], attachments: [] })).toEqual(original);
    const row = f.records.get(original.id)!;
    const preview = await f.service.preview({ companyId, operationId: original.id, issueId, userId: "approver" });
    const payload = preview.snapshot.payload as { message: object };
    const legacy = { ...payload, message: { ...payload.message, bccRecipients: [] } };
    row.mailIntentHash = createHash("sha256").update(canonicalJson({ connectionId, payload: legacy })).digest("hex");
    expect((await prepare({ bcc: [] })).id).toBe(original.id);
    for (const extra of [{ cc: message.cc }, { bcc: message.bcc }, { attachments: message.attachments },
      { bodyText: "Other body" }, { subject: "Other" }, { to: ["elsewhere@example.test"] }]) {
      expect((await prepare(extra)).id).not.toBe(original.id);
    }
    for (const state of ["executing", "succeeded", "unknown"] as const) {
      row.state = state;
      await expect(prepare({})).rejects.toThrow("operation_invalidated");
    }
    row.state = "pending";
    f.policy.generation++;
    await expect(prepare({})).rejects.toThrow("operation_invalidated");
    expect(f.send).not.toHaveBeenCalled();
  });
  it("permits an explicit receipt-only recheck across reauthentication of the same account, never another mailbox", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:sent"] });
    const request = { ...identity, connectionId, connectionGeneration: 1, tenantId: "tenant", homeAccountId: "account",
      operationId: issueId, reservedAt: new Date().toISOString() };
    f.policy.generation = 2;
    await expect(f.runtime.findMailReceipt(request)).rejects.toThrow("operation_invalidated");
    for (const change of [{ tenantId: "other" }, { homeAccountId: "other" }]) {
      await expect(f.runtime.findMailReceipt({ ...request, ...change, manualRecheck: true })).rejects.toThrow("operation_invalidated");
    }
    expect(f.send).not.toHaveBeenCalled();
    f.send.mockImplementation(async req => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(
      req.url.includes("/messages?") ? { value: [] } : { id: "sent" })) }));
    await expect(f.runtime.findMailReceipt({ ...request, manualRecheck: true })).resolves.toBeNull();
    expect(f.send.mock.calls.map(([r]) => r.method)).toEqual(["GET", "GET"]);
  });
  it.each([{ configuredMinutes: null, days: 7 }, { configuredMinutes: 4320, days: 3 }])("keeps a verified reply draft pending for $days days until the human sends it", async ({ configuredMinutes, days }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-19T12:00:00Z"));
    const f = fixture();
    const { ctx } = f.harness;
    if (configuredMinutes !== null) await ctx.state.set(taskMailApprovalKey(companyId), configuredMinutes);
    f.policy.bindings[0]!.rules.find(rule => rule.operationType === "mail-get-message")!.resources.push("mail-folder:drafts");
    f.policy.bindings[0]!.rules.push(
      { operationType: "mail-update-draft", resources: ["mail-folder:drafts"] },
      { operationType: "mail-list-messages", resources: ["mail-folder:sent"] },
    );
    vi.spyOn(ctx.issues, "get").mockResolvedValue({ id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_review" } as Issue);
    const file = Buffer.from("synthetic PDF");
    const fileId = "77777777-7777-4777-8777-777777777777";
    const fileMeta = { id: fileId, companyId, issueId, originalFilename: "offer.pdf", contentType: "application/pdf",
      byteSize: file.length, sha256: createHash("sha256").update(file).digest("hex") };
    vi.spyOn(ctx.issues, "listAttachments").mockResolvedValue([fileMeta as IssueAttachment]);
    vi.spyOn(ctx.issues, "getAttachmentContent").mockResolvedValue({ ...fileMeta, attachmentId: fileId, contentBase64: file.toString("base64") });
    const attachment = { id: "pdf", name: "offer.pdf", size: file.length, isInline: false, contentType: "application/pdf", "@odata.type": "#microsoft.graph.fileAttachment" };
    let change = 1, attached = false, sent = false;
    let text = "Previous text";
    let sender = "owner@example.test";
    f.policy.accountUsername = sender;
    f.send.mockImplementation(async request => {
      const { pathname } = new URL(request.url);
      const json = (data: unknown, status = 200) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(data)) });
      if (pathname === "/v1.0/me/mailFolders/drafts") return json({ id: "drafts" });
      if (pathname === "/v1.0/me/mailFolders/sentitems") return json({ id: "sent" });
      if (pathname === "/v1.0/me/mailFolders/sent/messages") return json({ value: sent ? [{ id: "reply", parentFolderId: "sent", isDraft: false, sentDateTime: new Date().toISOString() }] : [] });
      if (pathname === "/v1.0/me/messages/reply/send") {
        expect(request.method).toBe("POST");
        expect(request.body).toBeUndefined();
        sent = true;
        return { status: 202, headers: {}, body: new Uint8Array() };
      }
      if (pathname === "/v1.0/me/messages/reply/attachments/pdf") return json({ ...attachment, contentBytes: file.toString("base64") });
      if (pathname === "/v1.0/me/messages/reply/attachments") {
        if (request.method === "GET") return json({ value: attached ? [attachment] : [] });
        expect(JSON.parse(Buffer.from(request.body!).toString()).contentBytes).toBe(file.toString("base64"));
        attached = true;
        change++;
        return json(attachment, 201);
      }
      expect(pathname).toBe("/v1.0/me/messages/reply");
      if (request.method === "PATCH") {
        text = JSON.parse(Buffer.from(request.body!).toString()).body.content;
        change++;
      }
      return json({ id: "reply", parentFolderId: "drafts", changeKey: `v${change}`, isDraft: true, subject: "Re: Offer",
        body: { contentType: "text", content: text }, toRecipients: [{ emailAddress: { address: "to@example.test" } }],
        ccRecipients: [], bccRecipients: [], sender: { emailAddress: { address: sender } } });
    });
    const draft = { connectionId, issueId, folderId: "drafts", messageId: "reply" };
    const folderGrant = f.policy.bindings[0]!.rules.find(rule => rule.operationType === "mail-list-folders")!;
    folderGrant.resources = ["mail-folder:drafts"];
    await expect(f.harness.executeTool("mail-save-draft", { ...draft, changeKey: "v0", bodyText: "New text" }, identity))
      .resolves.toMatchObject({ error: "operation_invalidated" });
    await expect(f.harness.executeTool("mail-save-draft", { ...draft, changeKey: "v1", bodyText: "New text" }, identity))
      .resolves.toMatchObject({ data: { id: "reply", changeKey: "v2", verified: true } });
    await expect(f.harness.executeTool("mail-save-draft", { ...draft, changeKey: "v2", issueAttachmentId: fileId }, identity))
      .resolves.toMatchObject({ data: { attachmentId: "pdf", changeKey: "v3", verified: true } });
    await expect(f.harness.executeTool("mail-save-draft", { ...draft, changeKey: "v3", issueAttachmentId: fileId }, identity))
      .resolves.toMatchObject({ data: { attachmentId: "pdf", changeKey: "v3", verified: true } });
    expect(f.send.mock.calls.filter(([req]) => req.method === "POST")).toHaveLength(1);
    folderGrant.resources.push("mailbox:self");
    sender = "other@example.test";
    await expect(f.harness.executeTool("mail-prepare-send-draft", draft, identity)).resolves.toMatchObject({ error: "operation_forbidden" });
    expect(sent).toBe(false);
    sender = "OWNER@example.test";
    const prepared = await f.harness.executeTool("mail-prepare-send-draft", draft, identity);
    expect(prepared).toHaveProperty("data");
    const operation = prepared.data as unknown as OperationRecord;
    const expiry = Date.now() + days * 24 * 60 * 60_000;
    expect(Date.parse(operation.expiresAt)).toBe(expiry);
    const human = { companyId, actor: { type: "user" as const, userId: "approver" } };
    registerTaskMail({ ctx, governance: f.service, runtime: f.runtime, registerAction: ctx.actions.register,
      authorizeHuman: async () => ({ companyId, userId: "approver" }), track: work => work() });
    const target = { issueId, operationId: operation.id, snapshotHash: operation.snapshotHash };
    const task = { id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId };
    vi.mocked(ctx.issues.get).mockResolvedValue({ ...task, status: "done" } as Issue);
    await expect(f.harness.performAction("task-mail-verify-draft", target, human)).resolves.toMatchObject({ current: true });
    for (const action of ["task-mail-send", "task-mail-preview", "task-mail-reject"]) {
      await expect(f.harness.performAction(action, target, human)).rejects.toThrow("operation_invalidated");
    }
    vi.mocked(ctx.issues.get).mockResolvedValue({ ...task, status: "in_review" } as Issue);
    change++;
    await expect(f.harness.performAction("task-mail-verify-draft", target, human)).resolves.toMatchObject({ current: false });
    await expect(f.harness.performAction("task-mail-preview", target, human)).rejects.toThrow("operation_invalidated");
    change--;
    vi.setSystemTime(expiry);
    await expect(f.harness.performAction("task-mail-send", target, human)).rejects.toThrow("operation_expired");
    expect(sent).toBe(false);
    vi.setSystemTime(expiry - 60_000);
    const preview = await f.service.preview({ companyId, operationId: operation.id, issueId, userId: "approver" });
    expect(preview.snapshot.payload).toMatchObject({ version: 2, message: { bodyText: "New text", attachments: [{ name: "offer.pdf" }] } });
    expect(sent).toBe(false);
    await expect(f.service.execute({ companyId, operationId: operation.id, taskApproval: {
      issueId, userId: "approver", snapshotHash: preview.snapshotHash, assertIssue: async () => {},
    } })).resolves.toMatchObject({ state: "succeeded", result: { code: "accepted" } });
    const record = f.records.get(operation.id)!;
    await expect(f.runtime.findMailReceipt({ ...identity, connectionId, connectionGeneration: 1, tenantId: "tenant", homeAccountId: "account",
      operationId: operation.id, reservedAt: record.reservedAt!, intentHash: record.mailIntentHash })).resolves.toEqual(expect.any(String));
  });

  it("tells the agent which open request a new version replaced and keeps a separate mail on request", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:sent"] });
    vi.spyOn(f.harness.ctx.issues, "get").mockResolvedValue({ id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_review" } as Issue);
    f.send.mockResolvedValue({ status: 200, headers: {}, body: Buffer.from('{"id":"sent"}') });
    const prepare = (bodyText: string, extra = {}) => f.harness.executeTool("mail-prepare-send", { connectionId, issueId, message: { ...message, bodyText }, ...extra }, identity);
    const id = (result: { data?: unknown }) => (result.data as OperationRecord).id;
    const first = await prepare("First");
    expect(first.content).not.toContain("replaced");
    const second = await prepare("Second");
    expect(second.data).toMatchObject({ replaced: [{ operationId: id(first), editedByOperator: false }] });
    expect(second.content).toContain(`It replaced ${id(first)}`);
    expect(second.content).not.toContain("attachments");
    f.records.get(id(second))!.audit.push({ state: "pending", actorId: "approver", at: new Date().toISOString(), correlationId: "edit" });
    const separate = await prepare("Separate", { replacesOperationIds: [] });
    expect([...f.records.values()].filter(row => row.state === "pending").map(row => row.id)).toEqual([id(second), id(separate)]);
    const third = await prepare("Third", { replacesOperationIds: [id(second).toUpperCase()] });
    expect(third.content).toContain(`The operator had changed the attachments of ${id(second)}`);
    for (const extra of [{ replacesOperationIds: ["not-an-id"] }, { replacesOperationIds: id(third) }]) {
      await expect(prepare("Invalid", extra)).resolves.toEqual({ error: "input_invalid" });
    }
    await expect(f.harness.executeTool("mail-prepare-send", { connectionId, message, replacesOperationIds: [] }, identity)).resolves.toEqual({ error: "input_invalid" });
    expect(f.records.get(id(third))?.state).toBe("pending");
  });

  it("prepares an assigned task from a follow-up without target run history, sends once after approval, and wakes the task only after recording the exact Sent Items match", async () => {
    const f = fixture();
    const { ctx } = f.harness;
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:sent"] });
    const assignedTask = { id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_review" } as Issue;
    const getTask = vi.spyOn(ctx.issues, "get").mockResolvedValue(assignedTask);
    const file = Buffer.from("synthetic task attachment");
    const issueAttachmentId = "77777777-7777-4777-8777-777777777777";
    const sha256 = createHash("sha256").update(file).digest("hex");
    const fileMeta = { id: issueAttachmentId, companyId, issueId, originalFilename: "task-file.txt", contentType: "text/plain", byteSize: file.length, sha256 };
    vi.spyOn(ctx.issues, "listAttachments").mockResolvedValue([fileMeta as IssueAttachment]);
    const download = vi.spyOn(ctx.issues, "getAttachmentContent").mockResolvedValue({ ...fileMeta, attachmentId: issueAttachmentId, contentBase64: file.toString("base64") });
    const sentAt = new Date().toISOString();
    let receiptId = "other-operation";
    let postCount = 0;
    f.send.mockImplementation(async request => {
      const url = new URL(request.url);
      if (request.method === "POST") {
        postCount++;
        expect(url.pathname).toBe("/v1.0/me/sendMail");
        expect(JSON.parse(Buffer.from(request.body!).toString())).toMatchObject({ saveToSentItems: true, message: {
          subject: message.subject, body: { content: message.bodyText }, internetMessageHeaders: [{ name: taskMailHeader, value: operation.id }],
          attachments: [{ name: "local.txt", contentBytes: "YQ==" }, { name: "task-file.txt", contentBytes: file.toString("base64") }],
        } });
        return { status: 202, headers: {}, body: new Uint8Array() };
      }
      const data = url.pathname.endsWith("/messages") ? { value: [{ id: "sent-message", parentFolderId: "sent", isDraft: false, sentDateTime: sentAt,
        internetMessageHeaders: [{ name: taskMailHeader.toUpperCase(), value: receiptId }] }] } : { id: "sent" };
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(data)) };
    });
    const prepare = () => f.harness.executeTool("mail-prepare-send", { connectionId, issueId, message }, identity);
    for (const [change, error] of [
      [{ id: agentId }, "task_unavailable"],
      [{ companyId: agentId }, "task_unavailable"],
      [{ status: "done" }, "task_unavailable"],
      [{ status: "cancelled" }, "task_unavailable"],
      [{ projectId: agentId }, "task_project_mismatch"],
      [{ assigneeAgentId: null }, "task_assignee_mismatch"],
    ] as const) {
      getTask.mockResolvedValueOnce({ ...assignedTask, ...change });
      expect(await prepare()).toEqual({ error });
    }
    getTask.mockResolvedValueOnce(assignedTask).mockResolvedValueOnce({ ...assignedTask, assigneeAgentId: null });
    expect(await prepare()).toEqual({ error: "task_assignee_mismatch" });
    expect(f.records.size).toBe(0);
    expect(postCount).toBe(0);
    const rejectedFile = await f.harness.executeTool("mail-prepare-send", { connectionId, issueId, message, issueAttachmentIds: [identity.runId] }, identity);
    expect(rejectedFile.error).toBeDefined();
    expect(download).not.toHaveBeenCalled();
    const prepared = await f.harness.executeTool("mail-prepare-send", { connectionId, issueId, message, issueAttachmentIds: [issueAttachmentId] }, identity);
    const operation = prepared.data as unknown as OperationRecord;
    expect(operation).toMatchObject({ issueId, state: "pending" });
    expect(prepared.data).not.toHaveProperty("payload");
    expect(download).toHaveBeenCalledWith(issueAttachmentId, companyId, { maxBytes: file.length });
    expect(postCount).toBe(0);

    registerTaskMail({ ctx, governance: f.service, runtime: f.runtime, registerAction: ctx.actions.register,
      authorizeHuman: async context => {
        if (context.actor.type !== "user") throw new Error("human_required");
        return { companyId, userId: "approver" };
      }, track: work => work() });
    const human = { companyId, actor: { type: "user" as const, userId: "approver" } };
    const target = { issueId, operationId: operation.id, snapshotHash: operation.snapshotHash };
    await expect(f.harness.performAction("task-mail-attachment-options", target, human)).resolves.toEqual({
      companyId, issueId, files: [{ id: issueAttachmentId, name: "task-file.txt", byteSize: file.length }],
    });
    const updated = await f.harness.performAction<{ snapshotHash: string }>("task-mail-edit-attachments", {
      ...target, files: [{ name: "local.txt", contentType: "text/plain", contentBase64: "YQ==" }], issueAttachmentIds: [issueAttachmentId], remove: [0, 1],
    }, human);
    expect(updated.snapshotHash).not.toBe(target.snapshotHash);
    expect(postCount).toBe(0);
    await expect(f.harness.performAction("task-mail-send", target, human)).rejects.toThrow("snapshot_mismatch");
    await expect(f.harness.performAction("task-mail-send", { ...target, snapshotHash: "a".repeat(64) }, human)).rejects.toThrow("snapshot_mismatch");
    expect(postCount).toBe(0);
    const reviewed = { ...target, snapshotHash: updated.snapshotHash };
    const attempts = await Promise.allSettled([f.harness.performAction("task-mail-send", reviewed, human), f.harness.performAction("task-mail-send", reviewed, human)]);
    expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
    expect(postCount).toBe(1);

    const row = { id: operation.id, company_id: companyId, issue_id: issueId, run_id: identity.runId, agent_id: agentId, project_id: identity.projectId,
      connection_id: connectionId, connection_generation: "1", tenant_id: "tenant", home_account_id: "account", state: "succeeded", reserved_at: sentAt, mail_receipt_status: null };
    const query = vi.spyOn(ctx.db, "query").mockResolvedValue([row]);
    const execute = vi.spyOn(ctx.db, "execute").mockResolvedValue({ rowCount: 1 });
    const wake = vi.spyOn(ctx.issues, "requestWakeup").mockImplementation(async () => {
      expect(execute.mock.calls.some(([, args]) => args?.[3] === "confirmed" && args?.[4] === sentAt)).toBe(true);
      return { queued: true, runId: identity.runId };
    });
    await f.harness.runJob("task-mail-reconcile");
    expect(wake).not.toHaveBeenCalled();
    receiptId = operation.id;
    await f.harness.runJob("task-mail-reconcile");
    expect(wake).toHaveBeenCalledWith(issueId, companyId, expect.objectContaining({ idempotencyKey: `m365-mail-receipt:${operation.id}` }));
    query.mockResolvedValue([]);
    await f.harness.runJob("task-mail-reconcile");
    expect(wake).toHaveBeenCalledOnce();
    expect(postCount).toBe(1);
  });
  it("reads and governs writes without a project while keeping project result boundaries", async () => {
    const f = fixture();
    const hostContext = { ...identity, projectId: "" };
    const projectless = { ...identity, projectId: null };
    const read = await f.harness.executeTool("mail-get-message", { connectionId, folderId: "inbox", messageId: "message" }, hostContext);
    expect(read).toHaveProperty("data");
    const prepared = await f.harness.executeTool("mail-prepare-send", { connectionId, message }, hostContext);
    expect(prepared).toHaveProperty("data");
    const operation = prepared.data as unknown as OperationRecord;
    expect(prepared.content).toContain("Action approvals and account setup → Refresh requests");
    expect(prepared.content).toContain("Execute approved operation now");
    expect(prepared.content).toContain(operation.id);
    expect(prepared.content).toContain(operation.expiresAt);
    expect(f.records.get(operation.id)?.projectId).toBeNull();
    await expect(f.service.status({ identity, operationId: operation.id })).rejects.toThrow("operation_not_found");
    expect(await f.service.status({ identity: projectless, operationId: operation.id })).toMatchObject({ state: "pending" });
    await expect(f.service.execute({ companyId, operationId: operation.id })).rejects.toThrow("operation_state_invalid");
    await f.approve(operation);
    expect(await f.service.execute({ companyId, operationId: operation.id })).toMatchObject({ state: "succeeded" });
  });
  it("reports fixed continuation diagnostics without returning provider URLs or message fields", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:inbox"] });
    f.send.mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ value: [{ subject: "private-canary" }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/foreign/messages?$skip=1" })) });
    const result = await f.harness.executeTool("mail-list-messages", { connectionId, folderId: "inbox", pageSize: 1 }, identity);
    expect(result).toEqual({ error: "continuation_invalid", diagnostic: "next_link_path" });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it("reports a missing folder grant before acquiring a token or calling Graph", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:inbox"] });
    const input = { connectionId, folderId: "custom-folder" };

    await expect(f.harness.executeTool("mail-list-messages", input, identity)).resolves.toEqual({ error: "operation_forbidden" });
    await expect(f.harness.executeTool("mail-get-message", { ...input, messageId: "message" }, identity)).resolves.toEqual({ error: "operation_forbidden" });
    expect(f.token).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it("keeps mailbox search off for folder-only agents and enables it for future agents on a shared mailbox", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.push({ operationType: "mail-list-messages", resources: ["mail-folder:inbox"] });
    const query = { connectionId, fromAddress: "o'neil@example.test", subjectContains: "Tenant's notice", pageSize: 2 };
    await expect(f.harness.executeTool("mail-list-messages", query, identity)).resolves.toEqual({ error: "operation_forbidden" });
    expect(f.send).not.toHaveBeenCalled();

    f.policy.bindings.push(companyMailReadBinding());
    const newAgent = { ...identity, agentId: "66666666-6666-4666-8666-666666666666" };
    const match = { id: "message", parentFolderId: "deleted-folder", changeKey: "version-1", isDraft: false, subject: "Tenant's notice" };
    f.send.mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ value: [match] })) });
    await expect(f.harness.executeTool("mail-list-messages", query, newAgent)).resolves.toMatchObject({ data: { items: [{ id: "message", parentFolderId: "deleted-folder" }], complete: true } });
    const url = new URL(f.send.mock.calls[0]![0].url);
    expect(url.pathname).toBe("/v1.0/me/messages");
    expect(url.searchParams.get("$filter")).toBe("from/emailAddress/address eq 'o''neil@example.test' and contains(subject,'Tenant''s notice')");
    expect(() => authorizePolicy(f.policy, newAgent, "mail-get-message", "mail-folder:deleted-folder")).not.toThrow();
    expect(() => authorizePolicy(f.policy, newAgent, "mail-send", "mailbox:self")).toThrow("operation_forbidden");
    expect(() => authorizePolicy(f.policy, newAgent, "drive-list-children", "drive:item")).toThrow("operation_forbidden");
    expect(() => authorizePolicy(f.policy, { ...newAgent, companyId: "foreign" }, "mail-list-messages", "mailbox:self")).toThrow("connection_unavailable");
    expect(() => validatePolicy([companyMailReadBinding()], ["approver"], false)).toThrow("policy_invalid");
    const invalidDefault = companyMailReadBinding();
    invalidDefault.rules.push({ operationType: "mail-send", resources: ["*"] });
    expect(() => validatePolicy([invalidDefault], ["approver"], true)).toThrow("policy_invalid");
  });
  it.each(["mailbox:self", "mail-folder:drafts"])("resolves Drafts with the %s read grant and an immutable-ID header", async (resource) => {
    const f = fixture();
    f.policy.bindings[0]!.rules.find(rule => rule.operationType === "mail-list-folders")!.resources = [resource];
    const prepared = await f.harness.executeTool("mail-prepare-create-draft", { connectionId, draftsFolderId: "drafts", message }, identity);
    expect(prepared).toHaveProperty("data"); expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![0]).toMatchObject({ method: "GET", headers: { prefer: 'IdType="ImmutableId"' } });
    expect(f.send.mock.calls[0]![0].url).toContain("/me/mailFolders/drafts?");
    f.policy.bindings[0]!.rules = f.policy.bindings[0]!.rules.filter((rule) => rule.operationType !== "mail-list-folders");
    const denied = await f.harness.executeTool("mail-prepare-create-draft", { connectionId, draftsFolderId: "drafts", message }, identity);
    expect(denied).toHaveProperty("error"); expect(f.send).toHaveBeenCalledOnce();
  });
  it.each(["new", "reply"])("creates one verified unsent %s draft for an assigned task without a send grant", async createMode => {
    const f = fixture();
    const rules = f.policy.bindings[0]!.rules;
    rules.splice(rules.findIndex(rule => rule.operationType === "mail-send"), 1);
    rules.find(rule => rule.operationType === "mail-get-message")!.resources.push("mail-folder:drafts");
    rules.push({ operationType: "mail-create-reply-draft", resources: ["mail-folder:drafts"] });
    const issue = { id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_review" } as Issue;
    const getTask = vi.spyOn(f.harness.ctx.issues, "get").mockResolvedValue(issue);
    const original = f.send.getMockImplementation()!;
    f.send.mockImplementation(async request => request.url.includes("/me/messages/created-draft/attachments")
      ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ value: [{ id: "file", name: "synthetic.bin",
        "@odata.type": "#microsoft.graph.fileAttachment", isInline: false, size: 341 }] })) }
      : request.url.includes("/me/messages/created-draft")
      ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: "created-draft", isDraft: true, parentFolderId: "drafts", changeKey: "v1" })) }
      : original(request));
    const input = { issueId, connectionId, folderId: "drafts", createMode, ...(createMode === "new" ? { message } :
      { sourceFolderId: "inbox", messageId: "message", bodyText: "Synthetic answer" }) };
    const call = (params = input) => f.harness.executeTool("mail-save-draft", params, identity);
    expect(await call({ ...input, createMode: "send" })).toEqual({ error: "input_invalid" });
    getTask.mockResolvedValueOnce({ ...issue, assigneeAgentId: null });
    expect(await call()).toEqual({ error: "task_assignee_mismatch" });
    expect(f.send).not.toHaveBeenCalled();
    expect(await call()).toMatchObject({ data: { id: "created-draft", verified: true, isDraft: true, changeKey: "v1" } });
    rules.splice(rules.findIndex(rule => rule.operationType === (createMode === "new" ? "mail-create-draft" : "mail-create-reply-draft")), 1);
    expect(await call()).toEqual({ error: "operation_forbidden" });
    expect(f.send.mock.calls.filter(([r]) => r.method !== "GET").map(([r]) => new URL(r.url).pathname))
      .toEqual([createMode === "new" ? "/v1.0/me/messages" : "/v1.0/me/messages/message/createReply"]);
    expect(f.records.size).toBe(0);
  });

  it("does not prepare a send or recreate a draft when a requested attachment is missing", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.find(rule => rule.operationType === "mail-get-message")!.resources.push("mail-folder:drafts");
    vi.spyOn(f.harness.ctx.issues, "get").mockResolvedValue({ id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_progress" } as Issue);
    const original = f.send.getMockImplementation()!;
    f.send.mockImplementation(async req => req.url.includes("/me/messages/created-draft")
      ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify(req.url.includes("/attachments") ? { value: [] }
        : { id: "created-draft", isDraft: true, parentFolderId: "drafts", changeKey: "v1" })) }
      : original(req));
    const input = { issueId, connectionId, folderId: "drafts", createMode: "new", message };
    expect(await f.harness.executeTool("mail-save-draft", input, identity)).toEqual({ error: "draft_save_unverified" });
    expect(f.send.mock.calls.filter(([r]) => r.method !== "GET")).toHaveLength(1);
    expect(f.records.size).toBe(0);
  });

  it("does not retry or report a verified save if the created message is outside Drafts", async () => {
    const f = fixture();
    f.policy.bindings[0]!.rules.find(rule => rule.operationType === "mail-get-message")!.resources.push("mail-folder:drafts");
    vi.spyOn(f.harness.ctx.issues, "get").mockResolvedValue({ id: issueId, companyId, assigneeAgentId: agentId, projectId: identity.projectId, status: "in_progress" } as Issue);
    const input = { issueId, connectionId, folderId: "drafts", createMode: "new", message };
    expect(await f.harness.executeTool("mail-save-draft", input, identity)).toEqual({ error: "draft_save_unverified" });
    expect(f.send.mock.calls.filter(([r]) => r.method !== "GET")).toHaveLength(1);
    expect(f.records.size).toBe(0);
  });

  it("prepares a reply with mailbox metadata read and a separate Drafts write grant", async () => {
    const f = fixture();
    const rules = f.policy.bindings[0]!.rules;
    rules.find(rule => rule.operationType === "mail-list-folders")!.resources = ["mailbox:self"];
    rules.push({ operationType: "mail-create-reply-draft", resources: ["mail-folder:drafts"] });
    const input = { connectionId, sourceFolderId: "inbox", messageId: "message", draftsFolderId: "drafts", bodyText: "Synthetic reply" };
    await expect(f.harness.executeTool("mail-prepare-reply-draft", input, identity)).resolves.toMatchObject({
      data: { state: "pending", operationType: "mail-create-reply-draft", resource: "mail-folder:drafts" },
    });
    rules.pop();
    await expect(f.harness.executeTool("mail-prepare-reply-draft", input, identity)).resolves.toMatchObject({ error: "operation_forbidden" });
    expect(f.send.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
    expect(f.records.size).toBe(1);
  });
  it("real Graph header validation accepts immutable metadata and combined text-body preference", async () => {
    const f = fixture();
    expect(await f.harness.executeTool("mail-get-message", { connectionId, folderId: "inbox", messageId: "message" }, identity)).toMatchObject({ data: { bodyText: "Synthetic read" } });
    expect(f.send.mock.calls.map(([request]) => request.headers.prefer)).toEqual(['IdType="ImmutableId"', 'IdType="ImmutableId", outlook.body-content-type="text"']);
    expect(f.send.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  });
  it("approved encrypted snapshot sends exact recipients/bytes once and records 202 as accepted", async () => {
    const f = fixture(); const original = structuredClone(message);
    const operation = await f.prepare(); expect(f.send).not.toHaveBeenCalled();
    expect(JSON.stringify(f.records.get(operation.id))).not.toContain(message.bodyText);
    await f.approve(operation);
    const result = await f.service.execute({ companyId, operationId: operation.id });
    expect(result).toMatchObject({ state: "succeeded", result: { code: "accepted" } }); expect(f.send).toHaveBeenCalledOnce();
    const request = f.send.mock.calls[0]![0];
    expect(request.method).toBe("POST"); expect(request.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(JSON.parse(Buffer.from(request.body!).toString())).toEqual({ message: { subject: original.subject, body: { contentType: "Text", content: original.bodyText }, toRecipients: [{ emailAddress: { address: original.to[0] } }], ccRecipients: [{ emailAddress: { address: original.cc[0] } }], bccRecipients: [{ emailAddress: { address: original.bcc[0] } }], attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", name: "synthetic.bin", contentType: "application/octet-stream", contentBytes: "AAEC" }] }, saveToSentItems: true });
    await expect(f.service.execute({ companyId, operationId: operation.id })).rejects.toThrow("operation_state_invalid"); expect(f.send).toHaveBeenCalledOnce();
  });
  it("revocation during token acquisition prevents the approved mutation and stores definite failure", async () => {
    const f = fixture(); const operation = await f.prepare(); await f.approve(operation);
    f.token.mockImplementation(async () => { f.policy.revision++; return "synthetic-token"; });
    expect(await f.service.execute({ companyId, operationId: operation.id })).toMatchObject({ state: "failed" });
    expect(f.send).not.toHaveBeenCalled();
  });
  it("actual HTTP429 crosses GraphSignal into scoped throttling telemetry without mutation replay", async () => {
    const f = fixture(); const operation = await f.prepare(); await f.approve(operation);
    f.send.mockResolvedValue({ status: 429, headers: { "retry-after": "65" }, body: Buffer.from('{"error":{"message":"private-canary"}}') });
    expect(await f.service.execute({ companyId, operationId: operation.id })).toMatchObject({ state: "failed" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.observe).toHaveBeenCalledWith(companyId, expect.objectContaining({ kind: "graph", operationType: "mail-send", statusClass: "4xx", throttled: true, retryAfterSeconds: 65 }));
    expect(JSON.stringify(f.observe.mock.calls)).not.toContain("private-canary");
  });
});
