import { createHash } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { GovernanceError } from "../../governance/types.js";
import { MAX_MAIL_ATTACHMENTS, MAX_MAIL_ATTACHMENT_BYTES, type MailAttachmentInput } from "./attachment-limits.js";

export async function listTaskAttachments(ctx: PluginContext, companyId: string, issueId: string) {
  return (await ctx.issues.listAttachments(issueId, companyId)).filter(file => file.companyId === companyId && file.issueId === issueId);
}

export async function readTaskAttachments(ctx: PluginContext, companyId: string, issueId: string, selected: unknown): Promise<MailAttachmentInput[]> {
  if (selected === undefined) return [];
  if (!Array.isArray(selected) || selected.length > MAX_MAIL_ATTACHMENTS || new Set(selected).size !== selected.length ||
      selected.some(id => typeof id !== "string")) throw new GovernanceError("input_invalid");
  if (!selected.length) return [];

  const files = await listTaskAttachments(ctx, companyId, issueId);
  let total = 0;
  const result: MailAttachmentInput[] = [];
  for (const id of selected) {
    const file = files.find(item => item.id === id);
    if (!file || !Number.isSafeInteger(file.byteSize) || file.byteSize < 0) throw new GovernanceError("operation_not_found");
    total += file.byteSize;
    if (total > MAX_MAIL_ATTACHMENT_BYTES) throw new GovernanceError("payload_too_large");
    const content = await ctx.issues.getAttachmentContent(id, companyId, { maxBytes: Math.max(1, file.byteSize) });
    if (!content || content.attachmentId !== id || content.byteSize !== file.byteSize || content.sha256 !== file.sha256 ||
        content.originalFilename !== file.originalFilename || content.contentType !== file.contentType) throw new GovernanceError("operation_invalidated");
    const bytes = Buffer.from(content.contentBase64, "base64");
    if (bytes.length !== file.byteSize || bytes.toString("base64") !== content.contentBase64 ||
        createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new GovernanceError("operation_invalidated");
    result.push({ name: file.originalFilename || "attachment", contentType: file.contentType || "application/octet-stream", contentBase64: content.contentBase64 });
  }
  return result;
}
