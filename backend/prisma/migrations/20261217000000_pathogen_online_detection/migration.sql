-- @scope: both
-- The coordinator uses public only. Empty tenant copies keep the existing schema proof aligned.
CREATE TABLE "PathogenOnlineStation" (
  "binding_id" TEXT PRIMARY KEY,
  "last_seen_at" TIMESTAMP(3) NOT NULL,
  "snapshot" JSONB NOT NULL,
  "draft" JSONB,
  "wake_request" TEXT
);

CREATE TABLE "PathogenOnlineRun" (
  "id" TEXT PRIMARY KEY,
  "binding_id" TEXT NOT NULL,
  "school_code" TEXT NOT NULL,
  "device_no" TEXT NOT NULL,
  "requested_by" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "parameters" JSONB NOT NULL,
  "progress" JSONB,
  "audit" JSONB NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "result_digest" TEXT,
  "receipt" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "PathogenOnlineRun_binding_id_created_at_idx" ON "PathogenOnlineRun" ("binding_id", "created_at");
CREATE UNIQUE INDEX "PathogenOnlineRun_active_device_key" ON "PathogenOnlineRun" ("device_no")
  WHERE "status" IN ('queued', 'starting', 'running', 'cancel_requested', 'reset_pending', 'awaiting_result');

ALTER TABLE "School" ADD COLUMN "pathogen_online_enabled" BOOLEAN NOT NULL DEFAULT false;
