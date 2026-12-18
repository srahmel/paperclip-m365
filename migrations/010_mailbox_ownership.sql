ALTER TABLE plugin_m365_8b2a74e8fa.connections
  ADD COLUMN owner_user_id text,
  ADD COLUMN mail_delegate_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(mail_delegate_user_ids) = 'array' AND jsonb_array_length(mail_delegate_user_ids) <= 100),
  ADD COLUMN deleted_at timestamptz;