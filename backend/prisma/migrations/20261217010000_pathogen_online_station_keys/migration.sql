-- @scope: both
ALTER TABLE "PathogenDevice"
  ADD COLUMN "online_key_hash" TEXT,
  ADD COLUMN "online_key_revision" TEXT;
CREATE UNIQUE INDEX "PathogenDevice_online_key_hash_key" ON "PathogenDevice"("online_key_hash");
ALTER TABLE "PathogenOnlineStation" ADD COLUMN "key_revision" TEXT;
