ALTER TABLE plugin_m365_8b2a74e8fa.operations
  ADD COLUMN issue_id uuid,
  ADD COLUMN mail_intent_hash text,
  ADD COLUMN mail_receipt_status text CHECK (mail_receipt_status IN ('confirmed', 'unconfirmed', 'failed')),
  ADD COLUMN mail_sent_at timestamptz,
  ADD COLUMN mail_check_after timestamptz,
  ADD COLUMN mail_woken_at timestamptz,
  ADD CONSTRAINT operations_task_mail_only CHECK (
    (issue_id IS NULL AND mail_intent_hash IS NULL) OR
    (issue_id IS NOT NULL AND operation_type = 'mail-send' AND mail_intent_hash ~ '^[0-9a-f]{64}$')
  );

CREATE UNIQUE INDEX task_mail_intent_in_flight ON plugin_m365_8b2a74e8fa.operations (company_id, issue_id, mail_intent_hash)
  WHERE issue_id IS NOT NULL AND state IN ('pending', 'approved', 'executing', 'succeeded', 'unknown');

CREATE INDEX task_mail_by_issue ON plugin_m365_8b2a74e8fa.operations (company_id, issue_id, created_at DESC)
  WHERE issue_id IS NOT NULL;

CREATE INDEX task_mail_due ON plugin_m365_8b2a74e8fa.operations (created_at)
  WHERE issue_id IS NOT NULL AND mail_woken_at IS NULL AND state IN ('succeeded', 'unknown', 'failed', 'rejected', 'expired');
