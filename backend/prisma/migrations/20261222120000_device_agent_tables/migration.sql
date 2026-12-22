-- @scope: both
-- Device Agent 设备守护与远程管理（V0.2，2026-12-22）
-- public 为权威表；各租户同名空表仅作结构对齐（与 PathogenOnline* 同模式）。
-- 设计依据：docs/PATHOGEN_DEVICE_AGENT_V0.2.md §6；所有表无外键、不依赖 device_no。

CREATE TABLE "DeviceAgent" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "school_code" TEXT NOT NULL,
  "name" TEXT,
  "hostname" TEXT,
  "agent_version" TEXT,
  "os_version" TEXT,
  "os_arch" TEXT,
  "key_hash" TEXT NOT NULL,
  "key_prefix" TEXT NOT NULL,
  "key_last4" TEXT NOT NULL,
  "binding_version" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'active',
  "registered_by" TEXT,
  "disabled_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DeviceAgent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeviceAgent_key_hash_key" ON "DeviceAgent"("key_hash");
CREATE INDEX "DeviceAgent_school_id_idx" ON "DeviceAgent"("school_id");
CREATE INDEX "DeviceAgent_school_code_idx" ON "DeviceAgent"("school_code");
CREATE INDEX "DeviceAgent_status_idx" ON "DeviceAgent"("status");

CREATE TABLE "DeviceAgentBinding" (
  "id" TEXT NOT NULL,
  "agent_id" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "from_school_id" TEXT,
  "from_school_code" TEXT,
  "to_school_id" TEXT NOT NULL,
  "to_school_code" TEXT NOT NULL,
  "binding_version" INTEGER NOT NULL,
  "authorization_code_id" TEXT,
  "operated_by" TEXT,
  "reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DeviceAgentBinding_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeviceAgentBinding_agent_id_binding_version_key" ON "DeviceAgentBinding"("agent_id", "binding_version");
CREATE INDEX "DeviceAgentBinding_agent_id_created_at_idx" ON "DeviceAgentBinding"("agent_id", "created_at");

CREATE TABLE "DeviceAgentRuntime" (
  "agent_id" TEXT NOT NULL,
  "last_heartbeat_at" TIMESTAMP(3),
  "agent_status" TEXT,
  "agent_version" TEXT,
  "hostname" TEXT,
  "uptime_seconds" INTEGER,
  "software_version" TEXT,
  "software_status" TEXT,
  "desired_state" TEXT NOT NULL DEFAULT 'running',
  "maintenance_mode" BOOLEAN NOT NULL DEFAULT false,
  "process_id" INTEGER,
  "api_status" TEXT,
  "task_status" TEXT,
  "restart_count" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  "software_reported_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DeviceAgentRuntime_pkey" PRIMARY KEY ("agent_id")
);

CREATE INDEX "DeviceAgentRuntime_last_heartbeat_at_idx" ON "DeviceAgentRuntime"("last_heartbeat_at");

CREATE TABLE "DeviceAgentCommand" (
  "id" TEXT NOT NULL,
  "agent_id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "binding_version" INTEGER NOT NULL,
  "type" TEXT NOT NULL,
  "payload" JSONB,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "expires_at" TIMESTAMP(3) NOT NULL,
  "delivery_attempts" INTEGER NOT NULL DEFAULT 0,
  "last_delivered_at" TIMESTAMP(3),
  "executed_at" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  "result_code" TEXT,
  "result_message" TEXT,
  "result" JSONB,
  "issued_by" TEXT,
  "idempotency_key" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DeviceAgentCommand_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DeviceAgentCommand_agent_id_status_created_at_idx" ON "DeviceAgentCommand"("agent_id", "status", "created_at");
CREATE INDEX "DeviceAgentCommand_expires_at_idx" ON "DeviceAgentCommand"("expires_at");

CREATE TABLE "DeviceAgentEvent" (
  "id" TEXT NOT NULL,
  "event_id" TEXT NOT NULL,
  "agent_id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "binding_version" INTEGER,
  "event_type" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "occurred_at" TIMESTAMP(3) NOT NULL,
  "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "details" JSONB,
  "notification_level" TEXT,
  "dedupe_key" TEXT,
  "notified_at" TIMESTAMP(3),
  "notification_result" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DeviceAgentEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeviceAgentEvent_event_id_key" ON "DeviceAgentEvent"("event_id");
CREATE INDEX "DeviceAgentEvent_agent_id_occurred_at_idx" ON "DeviceAgentEvent"("agent_id", "occurred_at");
CREATE INDEX "DeviceAgentEvent_school_id_event_type_occurred_at_idx" ON "DeviceAgentEvent"("school_id", "event_type", "occurred_at");
CREATE INDEX "DeviceAgentEvent_dedupe_key_idx" ON "DeviceAgentEvent"("dedupe_key");

CREATE TABLE "DeviceAgentAuthorizationCode" (
  "id" TEXT NOT NULL,
  "code_hash" TEXT NOT NULL,
  "code_prefix" TEXT NOT NULL,
  "code_last4" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "school_code" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "expires_at" TIMESTAMP(3) NOT NULL,
  "used_at" TIMESTAMP(3),
  "used_by_agent_id" TEXT,
  "issued_by" TEXT,
  "note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DeviceAgentAuthorizationCode_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeviceAgentAuthorizationCode_code_hash_key" ON "DeviceAgentAuthorizationCode"("code_hash");
CREATE INDEX "DeviceAgentAuthorizationCode_school_id_status_idx" ON "DeviceAgentAuthorizationCode"("school_id", "status");
CREATE INDEX "DeviceAgentAuthorizationCode_expires_at_idx" ON "DeviceAgentAuthorizationCode"("expires_at");
