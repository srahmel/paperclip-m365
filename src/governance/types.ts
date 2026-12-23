import type { CacheKey, EncryptedCache } from "../auth/connection-manager.js";

export const operationTypes = [
  "mail-list-folders", "mail-list-messages", "mail-get-message", "mail-list-attachments", "mail-download-attachment",
  "mail-create-draft", "mail-update-draft", "mail-create-reply-draft", "mail-send", "mail-delete",
  "calendar-list-calendars", "calendar-list-events", "calendar-get-event",
  "calendar-create-event", "calendar-update-event", "calendar-delete-event",
  "drive-list-children", "drive-get-item", "drive-read-content",
  "drive-create-folder", "drive-create-file", "drive-replace-content", "drive-rename-item", "drive-delete-item",
] as const;
export type OperationType = typeof operationTypes[number];
export const readOperationTypes: ReadonlySet<OperationType> = new Set([
  "mail-list-folders", "mail-list-messages", "mail-get-message", "mail-list-attachments", "calendar-list-calendars",
  "calendar-list-events", "calendar-get-event", "drive-list-children", "drive-get-item", "drive-read-content",
]);
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface PermissionRule { operationType: OperationType; resources: string[] }
export interface AgentBinding { agentId: string; rules: PermissionRule[] }
export const COMPANY_MAIL_READ = "*";
export function companyMailReadBinding(): AgentBinding {
  return { agentId: COMPANY_MAIL_READ, rules: [
    { operationType: "mail-list-folders", resources: ["mailbox:self"] },
    { operationType: "mail-list-messages", resources: ["*"] },
    { operationType: "mail-get-message", resources: ["*"] },
  ] };
}
export interface ConnectionPolicy {
  companyId: string; connectionId: string; revision: number; generation: number;
  status: string; shareable: boolean; bindings: AgentBinding[]; approverUserIds: string[];
  ownerUserId?: string | null; mailDelegateUserIds?: string[];
  accountUsername?: string | null;
  tenantId: string | null; homeAccountId: string | null;
}
export interface AgentIdentity { companyId: string; agentId: string; runId: string; projectId: string | null }
export interface OperationSnapshot extends AgentIdentity {
  schemaVersion: 1; connectionId: string; operationType: OperationType; resource: string;
  payload: Json; policyRevision: number; connectionGeneration: number; expiresAt: string;
  tenantId: string; homeAccountId: string;
  issueId?: string;
}
export type OperationState = "pending" | "approved" | "rejected" | "expired" | "invalidated" | "executing" | "succeeded" | "failed" | "unknown";
export type MailReceiptStatus = "confirmed" | "unconfirmed" | "failed";
export interface AuditEntry { state: OperationState; actorId: string; at: string; correlationId: string; reason?: "withdrawn" | "superseded" }
export const resultCodes = ["completed", "created", "updated", "deleted", "accepted", "failed", "unknown"] as const;
export const resultResourceKinds = ["mail", "calendar", "drive", "none"] as const;
export const resultErrorCodes = ["permission_denied", "not_found", "conflict", "rate_limited", "provider_unavailable", "validation_failed", "unknown"] as const;
export interface PublicResultSummary {
  schemaVersion: 1;
  code: typeof resultCodes[number];
  resourceKind: typeof resultResourceKinds[number];
  errorCode: typeof resultErrorCodes[number] | null;
}
export interface PrivateOperationResult { resourceId?: string; etag?: string; attachment?: { name: string; contentType: string; size: number; sha256: string; contentBase64: string } }
export interface OperationRecord {
  id: string; companyId: string; connectionId: string | null; agentId: string | null; runId: string | null; projectId: string | null;
  operationType: OperationType; resource: string | null; policyRevision: number | null; connectionGeneration: number | null;
  tenantId: string | null; homeAccountId: string | null;
  snapshotHash: string; envelope: EncryptedCache | null; expiresAt: string; createdAt: string;
  state: OperationState; decisionUserId: string | null; decidedAt: string | null;
  executorNonce: string | null; reservedAt: string | null; completedAt: string | null;
  result: PublicResultSummary | null; audit: AuditEntry[];
  privateResultEnvelope: EncryptedCache | null; privateResultExpiresAt: string | null;
  metadataPurgeAfter: string; metadataPurgedAt: string | null;
  issueId?: string;
  mailIntentHash?: string;
  mailReceiptStatus?: MailReceiptStatus;
  mailSentAt?: string;
}
export type FullOperationRecord = OperationRecord & { [K in "connectionId" | "agentId" | "runId" | "resource" | "policyRevision" | "connectionGeneration" | "tenantId" | "homeAccountId"]: NonNullable<OperationRecord[K]> };
export interface GovernanceStore {
  getPolicy(companyId: string, connectionId: string): Promise<ConnectionPolicy | null>;
  setPolicy(input: { companyId: string; connectionId: string; expectedRevision: number; bindings: AgentBinding[]; approverUserIds: string[]; actorId: string }): Promise<boolean>;
  insertOperation(record: OperationRecord): Promise<boolean>;
  taskMailMatches?(companyId: string, issueId: string, hashes: string[], retireExpired: boolean): Promise<string[]>;
  pendingTaskMail?(companyId: string, issueId: string, connectionId: string): Promise<OperationRecord[]>;
  supersedeTaskMail?(input: { companyId: string; issueId: string; operationId: string; agentId: string; replacementId: string }): Promise<boolean>;
  replacePendingTaskMail?(input: { companyId: string; operationId: string; issueId: string; userId: string; expectedHash: string;
    snapshotHash: string; envelope: EncryptedCache; mailIntentHash: string; correlationId: string }): Promise<boolean>;
  findOperation(companyId: string, operationId: string): Promise<OperationRecord | null>;
  listOperations(companyId: string, limit: number): Promise<OperationRecord[]>;
  decide(input: { companyId: string; operationId: string; snapshotHash: string; userId: string; approve: boolean; correlationId: string }): Promise<boolean>;
  reserve(input: { companyId: string; operationId: string; snapshotHash: string; executorNonce: string; correlationId: string;
    taskApproval?: { issueId: string; userId: string } }): Promise<boolean>;
  finish(input: { companyId: string; operationId: string; executorNonce: string; state: "succeeded" | "failed" | "unknown"; result: PublicResultSummary | null; privateResultEnvelope?: EncryptedCache | null; privateResultExpiresAt?: string | null; correlationId: string }): Promise<boolean>;
  invalidate(input: { companyId: string; operationId: string; userId: string; correlationId: string; issueId?: string; snapshotHash?: string }): Promise<boolean>;
  recoverUncertain(companyId: string, olderThan: string): Promise<number>;
  purgeExpired(companyId: string): Promise<number>;
}
export type KeyResolver = (companyId: string) => Promise<CacheKey>;
export class GovernanceError extends Error {
  constructor(readonly code: string) { super(code); this.name = "GovernanceError"; }
}
