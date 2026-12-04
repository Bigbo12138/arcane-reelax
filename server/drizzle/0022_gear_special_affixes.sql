-- 补齐 schema 中早已存在、但上游迁移漏建的 gear_items 列。
-- 缺列会导致 loadPlayerContext 抛 "column special_affixes does not exist"，
-- 进而 /api/me、钓鱼开始/结算、排行榜全部 500，游戏无法进入。
ALTER TABLE "gear_items"
  ADD COLUMN IF NOT EXISTS "special_affixes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  ADD COLUMN IF NOT EXISTS "cultivation_revision" integer DEFAULT 0 NOT NULL;