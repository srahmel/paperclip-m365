export const MAX_MAIL_ATTACHMENTS = 10;
export const MAX_MAIL_ATTACHMENT_BYTES = 4 * 1024 * 1024;

export interface MailAttachmentInput {
  name: string;
  contentType: string;
  contentBase64: string;
}
