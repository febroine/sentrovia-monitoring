ALTER TABLE "monitor_checks"
  ADD COLUMN IF NOT EXISTS "dns_ms" integer,
  ADD COLUMN IF NOT EXISTS "connect_ms" integer,
  ADD COLUMN IF NOT EXISTS "tls_ms" integer,
  ADD COLUMN IF NOT EXISTS "first_byte_ms" integer;
