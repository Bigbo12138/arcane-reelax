-- 0025: 钓鱼贡献无条件入账——即使税率未开启，玩家/人机钓鱼也按公会经验口径（+1/竿， boosted biome +2）累计贡献。
-- 沿用 week_key 惰性滚动周界，不新增定时任务。
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS total_fishing_contributed bigint NOT NULL DEFAULT 0;
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS weekly_fishing_contributed bigint NOT NULL DEFAULT 0;
