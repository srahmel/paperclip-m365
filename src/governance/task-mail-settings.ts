export const DEFAULT_TASK_MAIL_APPROVAL_MINUTES = 7 * 24 * 60;
export const MAX_TASK_MAIL_APPROVAL_MINUTES = 30 * 24 * 60;

export function isTaskMailApprovalMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_TASK_MAIL_APPROVAL_MINUTES;
}

export function taskMailApprovalKey(companyId: string) {
  return { scopeKind: "company" as const, scopeId: companyId, stateKey: "task-mail-approval-minutes" };
}
