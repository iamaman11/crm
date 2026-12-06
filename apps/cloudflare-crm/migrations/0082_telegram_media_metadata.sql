-- Provider-observed content type only. No file bytes or download/scan authority.
ALTER TABLE crm_telegram_messages ADD COLUMN media_kind TEXT
  CHECK(media_kind IS NULL OR (media_kind IN ('photo','document','unsupported') AND state<>'tombstoned'));
