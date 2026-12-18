ALTER TABLE "monitors"
  ADD COLUMN IF NOT EXISTS "recovery_threshold" integer DEFAULT 1 NOT NULL,
  ADD COLUMN IF NOT EXISTS "recovery_success_count" integer DEFAULT 0 NOT NULL;
