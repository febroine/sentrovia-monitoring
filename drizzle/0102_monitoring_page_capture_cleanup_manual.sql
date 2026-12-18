-- "Save error pages" and "Save success pages" were stored but never read by the worker:
-- failure evidence is always kept and successful responses never are.
ALTER TABLE "monitors"
  DROP COLUMN IF EXISTS "save_error_pages",
  DROP COLUMN IF EXISTS "save_success_pages";

ALTER TABLE "user_settings"
  DROP COLUMN IF EXISTS "monitoring_save_error_pages",
  DROP COLUMN IF EXISTS "monitoring_save_success_pages",
  ADD COLUMN IF NOT EXISTS "monitoring_recovery_threshold" integer DEFAULT 1 NOT NULL;
