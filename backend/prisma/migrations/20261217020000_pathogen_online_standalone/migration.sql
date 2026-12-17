-- @scope: both
-- Standalone pathogen online detection tables (completely decoupled from PathogenDevice / PathogenUploadKey).
DROP INDEX IF EXISTS "PathogenDevice_online_key_hash_key";

ALTER TABLE "PathogenDevice"
  DROP COLUMN IF EXISTS "online_key_hash",
  DROP COLUMN IF EXISTS "online_key_revision";

ALTER TABLE "PathogenOnlineStation"
  DROP COLUMN IF EXISTS "key_revision";

CREATE TABLE "PathogenOnlineKey" (
  "id" TEXT NOT NULL,
  "key_hash" TEXT NOT NULL,
  "key_prefix" TEXT NOT NULL,
  "key_last4" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "disabled_at" TIMESTAMP(3),
  "last_used_at" TIMESTAMP(3),
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "PathogenOnlineKey_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PathogenOnlineKey_key_hash_key" ON "PathogenOnlineKey"("key_hash");
CREATE INDEX "PathogenOnlineKey_status_idx" ON "PathogenOnlineKey"("status");

CREATE TABLE "PathogenOnlineDevice" (
  "id" TEXT NOT NULL,
  "device_no" TEXT NOT NULL,
  "school_code" TEXT NOT NULL,
  "name" TEXT,
  "binding_user_id" TEXT NOT NULL,
  "default_canteen" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active',
  "ip_whitelist" JSONB,
  "disabled_at" TIMESTAMP(3),
  "disabled_reason" TEXT,
  "last_seen_at" TIMESTAMP(3),
  "result_count" INTEGER NOT NULL DEFAULT 0,
  "last_result_at" TIMESTAMP(3),
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "PathogenOnlineDevice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PathogenOnlineDevice_device_no_key" ON "PathogenOnlineDevice"("device_no");
CREATE INDEX "PathogenOnlineDevice_school_code_idx" ON "PathogenOnlineDevice"("school_code");
CREATE INDEX "PathogenOnlineDevice_status_idx" ON "PathogenOnlineDevice"("status");
